package com.chatgptbridge.companion

import com.google.gson.JsonObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.net.URLDecoder
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.SynchronousQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

internal interface PhoneApi {
    fun health(): JsonObject
    fun status(): JsonObject
    fun send(request: SendRequest): JsonObject
    fun newChat(): JsonObject
    fun stop(): JsonObject
    fun probe(): JsonObject
    fun stageFile(name: String, mimeType: String, contentLength: Long, writer: (OutputStream) -> Unit): JsonObject =
        throw BridgeFailure(FailureCode.INVALID_REQUEST)
    fun cancelStagedFiles(stagedIds: List<String>): JsonObject =
        JsonObject().apply { addProperty("ok", true) }
}

internal data class HttpHead(val method: String, val path: String, val headers: Map<String, String>)

internal class HttpReader(private val input: InputStream, private val checkDeadline: () -> Unit = {}) {
    fun readHead(): HttpHead {
        val parts = readLine().split(' ')
        if (parts.size != 3 || !methodPattern.matches(parts[0]) || !pathPattern.matches(parts[1]) ||
            parts[2] !in setOf("HTTP/1.0", "HTTP/1.1")
        ) invalid()

        val headers = linkedMapOf<String, String>()
        var headerBytes = 0
        while (true) {
            val line = readLine()
            headerBytes += line.length + 2
            if (headerBytes > 16_384 || headers.size > 64) invalid()
            if (line.isEmpty()) break
            val colon = line.indexOf(':')
            if (colon <= 0) invalid()
            val name = line.substring(0, colon)
            if (!headerPattern.matches(name)) invalid()
            if (headers.put(name.lowercase(Locale.ROOT), line.substring(colon + 1).trim()) != null) invalid()
        }
        return HttpHead(parts[0], parts[1], headers)
    }

    fun readBody(head: HttpHead): ByteArray {
        val length = readContentLength(head, MAX_BODY_BYTES.toLong(), allowZero = true).toInt()
        if (length == 0) return ByteArray(0)
        val bytes = ByteArray(length)
        var offset = 0
        while (offset < length) {
            checkDeadline()
            val count = input.read(bytes, offset, minOf(8192, length - offset))
            if (count < 0) invalid()
            offset += count
        }
        return bytes
    }

    fun readContentLength(head: HttpHead, maxBytes: Long, allowZero: Boolean = false): Long {
        if (head.headers.containsKey("transfer-encoding") || head.headers.containsKey("content-encoding")) invalid()
        val rawLength = head.headers["content-length"] ?: return if (allowZero) 0L else invalid()
        if (!lengthPattern.matches(rawLength)) invalid()
        val length = rawLength.toLongOrNull()?.takeIf { it in (if (allowZero) 0L else 1L)..maxBytes } ?: invalid()
        return length
    }

    fun streamBody(length: Long, output: OutputStream, deadlineCheck: () -> Unit = checkDeadline) {
        val buffer = ByteArray(65_536)
        var remaining = length
        while (remaining > 0L) {
            deadlineCheck()
            val toRead = minOf(buffer.size.toLong(), remaining).toInt()
            val count = input.read(buffer, 0, toRead)
            if (count < 0) invalid()
            output.write(buffer, 0, count)
            remaining -= count.toLong()
        }
    }

    private fun readLine(): String {
        val buffer = ByteArrayOutputStream()
        while (buffer.size() < 8192) {
            checkDeadline()
            val value = input.read()
            if (value == 13 && input.read() == 10) return buffer.toString("US-ASCII")
            if (value !in 32..126 && value != 9) invalid()
            buffer.write(value)
        }
        invalid()
    }

    private fun invalid(): Nothing = throw BridgeFailure(FailureCode.INVALID_REQUEST)

    companion object {
        private val methodPattern = Regex("[A-Z]{1,16}")
        private val pathPattern = Regex("/[A-Za-z0-9/_-]*")
        private val headerPattern = Regex("[A-Za-z0-9!#%&'*+.^_`|~-]+")
        private val lengthPattern = Regex("[0-9]{1,10}")
    }
}

internal data class HttpReply(val status: Int, val body: JsonObject)

internal class HttpRouter(private val auth: AuthManager, private val api: PhoneApi) {
    fun route(reader: HttpReader, extendStreamDeadline: (Long) -> (() -> Unit) = { {} }): HttpReply {
        return try {
            val head = reader.readHead()
            if (!(head.method == "GET" && head.path == "/api/health") &&
                !auth.accepts(head.headers["authorization"])
            ) {
                return failure(FailureCode.UNAUTHORIZED)
            }

            val body = when (head.method to head.path) {
                "GET" to "/api/health" -> api.health()
                "GET" to "/api/status" -> api.status()
                "POST" to "/api/send" -> api.send(SendRequest.parse(reader.readBody(head)))
                "POST" to "/api/stage-file" -> {
                    val length = reader.readContentLength(head, MAX_STAGE_FILE_BYTES, allowZero = false)
                    val rawHeaderName = head.headers["x-file-name"].orEmpty()
                    val decodedName = runCatching { URLDecoder.decode(rawHeaderName, "UTF-8") }.getOrDefault(rawHeaderName)
                    val mimeType = head.headers["x-file-mime"].orEmpty()
                    val checkStreamDeadline = extendStreamDeadline(length)
                    api.stageFile(decodedName, mimeType, length) { output ->
                        reader.streamBody(length, output, checkStreamDeadline)
                    }
                }
                "POST" to "/api/stage-file/cancel" -> {
                    val raw = reader.readBody(head)
                    val payload = parseBridgeObject(raw)
                    val array = payload.get("stagedIds")?.takeIf { it.isJsonArray }?.asJsonArray
                        ?: throw BridgeFailure(FailureCode.INVALID_REQUEST)
                    val ids = array.map { item ->
                        if (!item.isJsonPrimitive || !item.asJsonPrimitive.isString) throw BridgeFailure(FailureCode.INVALID_REQUEST)
                        item.asString.trim().takeIf { it.isNotEmpty() && it.length <= 128 }
                            ?: throw BridgeFailure(FailureCode.INVALID_REQUEST)
                    }
                    api.cancelStagedFiles(ids)
                }
                "POST" to "/api/action/new-chat" -> {
                    reader.readBody(head).takeIf { it.isNotEmpty() }?.let(::parseBridgeObject)
                    api.newChat()
                }
                "POST" to "/api/action/stop" -> {
                    reader.readBody(head).takeIf { it.isNotEmpty() }?.let(::parseBridgeObject)
                    api.stop()
                }
                "GET" to "/api/probe/ui" -> api.probe()
                else -> return failure(FailureCode.INVALID_REQUEST)
            }
            HttpReply(200, body)
        } catch (failure: BridgeFailure) {
            failure(failure.code)
        } catch (_: SocketTimeoutException) {
            failure(FailureCode.TIMEOUT)
        }
    }

    companion object {
        fun failure(code: FailureCode): HttpReply = HttpReply(code.status, JsonObject().apply {
            addProperty("ok", false)
            addProperty("code", code.name)
            addProperty("message", code.message)
        })
    }
}

internal class EmbeddedHttpServer(private val router: HttpRouter, private val port: Int = HTTP_PORT) : AutoCloseable {
    private val sockets = ConcurrentHashMap.newKeySet<Socket>()
    private val workers = ThreadPoolExecutor(
        0, 8, 30, TimeUnit.SECONDS, SynchronousQueue(),
        { work -> Thread(work, "bridge-http-worker").apply { isDaemon = true } },
    )
    private val server = ServerSocket()
    val boundPort: Int get() = server.localPort

    fun start() {
        server.reuseAddress = true
        server.bind(InetSocketAddress("0.0.0.0", port), 16)
        thread(name = "bridge-http-accept", isDaemon = true) {
            while (!server.isClosed) {
                val socket = runCatching { server.accept() }.getOrNull() ?: break
                if (server.isClosed) {
                    socket.close()
                    break
                }
                sockets.add(socket)
                try {
                    workers.execute { serve(socket) }
                } catch (_: RejectedExecutionException) {
                    sockets.remove(socket)
                    socket.close()
                }
            }
        }
    }

    private fun serve(socket: Socket) {
        try {
            socket.use {
                it.soTimeout = 5_000
                val readDeadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20)
                val reader = HttpReader(BufferedInputStream(it.getInputStream())) {
                    if (System.nanoTime() >= readDeadline) throw SocketTimeoutException()
                }
                val reply = try {
                    router.route(reader) { contentLength ->
                        it.soTimeout = 15_000
                        val seconds = (30L + (contentLength / (512L * 1024L))).coerceIn(120L, 600L)
                        val streamDeadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(seconds)
                        val check: () -> Unit = { if (System.nanoTime() >= streamDeadline) throw SocketTimeoutException() }
                        check
                    }
                } catch (_: RuntimeException) {
                    HttpRouter.failure(FailureCode.UI_NODE_NOT_FOUND)
                }
                val content = bridgeJson.toJson(reply.body).toByteArray(Charsets.UTF_8)
                val phrase = when (reply.status) {
                    200 -> "OK"
                    400 -> "Bad Request"
                    401 -> "Unauthorized"
                    409 -> "Conflict"
                    503 -> "Service Unavailable"
                    504 -> "Gateway Timeout"
                    else -> "Internal Server Error"
                }
                val header = "HTTP/1.1 ${reply.status} $phrase\r\nContent-Type: application/json; charset=utf-8\r\n" +
                    "Content-Length: ${content.size}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
                it.getOutputStream().apply {
                    write(header.toByteArray(Charsets.US_ASCII))
                    write(content)
                    flush()
                }
            }
        } catch (_: java.io.IOException) {
            // The peer disconnected or the service stopped.
        } finally {
            sockets.remove(socket)
        }
    }

    override fun close() {
        runCatching { server.close() }
        sockets.forEach { runCatching { it.close() } }
        workers.shutdownNow()
    }
}
