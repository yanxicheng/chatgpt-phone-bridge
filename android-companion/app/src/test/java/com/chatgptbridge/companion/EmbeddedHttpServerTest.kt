package com.chatgptbridge.companion

import com.google.gson.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.net.InetAddress
import java.net.Socket
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class EmbeddedHttpServerTest {
    private val auth = AuthManager({ "a".repeat(32) }, { error("Unexpected token update") })
    private val authorization = "Authorization: Bearer ${auth.token}\r\n"
    private val api = StubApi()
    private val router = HttpRouter(auth, api)

    @Test
    fun onlyGetHealthIsUnauthenticated() {
        assertEquals("health", route("GET /api/health HTTP/1.1\r\n\r\n").body.get("route").asString)
        for (route in listOf("GET /api/status", "GET /api/probe/ui", "POST /api/send",
            "POST /api/action/new-chat", "POST /api/action/stop", "POST /api/health",
        )) {
            val reply = route("$route HTTP/1.1\r\n\r\n")
            assertEquals(route, 401, reply.status)
            assertEquals("UNAUTHORIZED", reply.body.get("code").asString)
        }
    }

    @Test
    fun dispatchesAuthenticatedRoutesAndUtf8SendBody() {
        assertEquals("status", route(request("GET /api/status")).body.get("route").asString)
        assertEquals("probe", route(request("GET /api/probe/ui")).body.get("route").asString)
        assertEquals("stop", route(request("POST /api/action/stop", "{}")).body.get("route").asString)
        assertEquals("new-chat", route(request("POST /api/action/new-chat")).body.get("route").asString)
        assertEquals("发送", route(request("POST /api/send", """{"requestId":"req","text":"发送"}""")).body.get("text").asString)
        assertEquals(400, route(request("POST /api/action/stop", "{bad:4}")).status)
        assertEquals(400, route(request("GET /api/unknown")).status)
    }

    @Test
    fun rejectsOversizedAmbiguousAndTruncatedBodyBeforeDispatch() {
        for (headers in listOf(
            "Content-Length: ${MAX_BODY_BYTES + 1}\r\n",
            "Content-Length: 0\r\nContent-Length: 0\r\n",
            "Content-Length: 8\r\n",
            "Transfer-Encoding: chunked\r\n",
            "Content-Length: +1\r\n",
        )) {
            assertEquals(headers, 400, route("POST /api/send HTTP/1.1\r\n$authorization$headers\r\n").status)
        }
        assertEquals(401, route("POST /api/send HTTP/1.1\r\nContent-Length: ${MAX_BODY_BYTES + 1}\r\n\r\n").status)
    }

    @Test
    fun socketWorkersKeepStopAvailableDuringAnInFlightSend() {
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val blocking = object : PhoneApi by api {
            override fun send(request: SendRequest): JsonObject {
                entered.countDown()
                check(release.await(3, TimeUnit.SECONDS))
                return api.send(request)
            }

            override fun stop(): JsonObject {
                release.countDown()
                return api.stop()
            }
        }
        EmbeddedHttpServer(HttpRouter(auth, blocking), port = 0).use { server ->
            server.start()
            val worker = Executors.newSingleThreadExecutor()
            try {
                val sent = worker.submit<String> {
                    viaSocket(server.boundPort, request("POST /api/send", """{"requestId":"x","text":"ok"}"""))
                }
                assertTrue(entered.await(2, TimeUnit.SECONDS))
                val stopped = viaSocket(server.boundPort, request("POST /api/action/stop"))
                assertTrue(stopped.startsWith("HTTP/1.1 200 OK"))
                assertTrue(stopped.contains("\"route\":\"stop\""))
                assertTrue(sent.get(2, TimeUnit.SECONDS).contains("\"route\":\"send\""))
            } finally {
                release.countDown()
                worker.shutdownNow()
            }
        }
    }

    private fun viaSocket(port: Int, wire: String): String =
        Socket(InetAddress.getByName("127.0.0.1"), port).use {
            it.soTimeout = 2_000
            it.getOutputStream().write(wire.toByteArray(Charsets.UTF_8))
            it.getInputStream().bufferedReader(Charsets.UTF_8).readText()
        }

    private fun request(route: String, body: String = ""): String =
        "$route HTTP/1.1\r\n${authorization}Content-Length: ${body.toByteArray(Charsets.UTF_8).size}\r\n\r\n$body"

    private fun route(wire: String): HttpReply =
        router.route(HttpReader(ByteArrayInputStream(wire.toByteArray(Charsets.UTF_8))))

    private class StubApi : PhoneApi {
        private fun body(route: String) = JsonObject().apply {
            addProperty("ok", true)
            addProperty("route", route)
        }
        override fun health() = body("health")
        override fun status() = body("status")
        override fun send(request: SendRequest) = body("send").apply { addProperty("text", request.text) }
        override fun newChat() = body("new-chat")
        override fun stop() = body("stop")
        override fun probe() = body("probe")
    }
}
