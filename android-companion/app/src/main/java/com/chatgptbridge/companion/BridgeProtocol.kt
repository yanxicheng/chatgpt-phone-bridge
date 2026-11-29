package com.chatgptbridge.companion

import com.google.gson.GsonBuilder
import com.google.gson.JsonArray
import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.Strictness
import java.net.URI
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.util.Base64

internal const val CHATGPT_PACKAGE = "com.openai.chatgpt"
internal const val BRIDGE_NAME = "chatgpt-phone-bridge"
internal const val HTTP_PORT = 19765
internal const val BEACON_PORT = 19767
internal const val MAX_BODY_BYTES = 25 * 1024 * 1024
internal const val MAX_STAGE_FILE_BYTES = 512L * 1024L * 1024L
internal const val MAX_ATTACHMENTS = 4

internal val bridgeJson = GsonBuilder().setStrictness(Strictness.STRICT).disableHtmlEscaping().create()

internal fun parseBridgeObject(body: ByteArray): JsonObject {
    try {
        val utf8 = Charsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(body)).toString()
        return bridgeJson.fromJson(utf8, JsonObject::class.java) ?: throw BridgeFailure(FailureCode.INVALID_REQUEST)
    } catch (_: CharacterCodingException) {
        throw BridgeFailure(FailureCode.INVALID_REQUEST)
    } catch (_: com.google.gson.JsonParseException) {
        throw BridgeFailure(FailureCode.INVALID_REQUEST)
    }
}

internal enum class FailureCode(val status: Int, val message: String) {
    UNAUTHORIZED(401, "Invalid or missing Bearer token."),
    INVALID_REQUEST(400, "Malformed or unsupported request."),
    PHONE_DISCONNECTED(503, "Phone bridge is unavailable."),
    PHONE_LOCKED(409, "Unlock the phone and keep its screen on."),
    ACCESSIBILITY_DISABLED(409, "Enable the companion AccessibilityService."),
    CHATGPT_NOT_INSTALLED(409, "The official ChatGPT Android app is unavailable."),
    SESSION_ALIGN_FAILED(409, "The target ChatGPT conversation could not be confirmed."),
    CHATGPT_BUSY(409, "ChatGPT is busy."),
    UI_NODE_NOT_FOUND(500, "A required ChatGPT UI element could not be located."),
    IMAGE_ATTACH_FAILED(500, "The requested images could not be confirmed in the ChatGPT composer."),
    FILE_ATTACH_FAILED(500, "The requested files could not be attached in the ChatGPT composer."),
    TIMEOUT(504, "The operation exceeded its timeout."),
}

internal class BridgeFailure(val code: FailureCode) : RuntimeException(code.message)

internal data class ConversationLink(val id: String, val canonicalUrl: String) {
    companion object {
        private val path = Regex("/c/([A-Za-z0-9_-]{1,128})")

        fun parse(input: String?): ConversationLink? {
            if (input == null || input.length > 160) return null
            val uri = runCatching { URI(input) }.getOrNull() ?: return null
            if (uri.scheme != "https" || uri.rawAuthority != "chatgpt.com" ||
                uri.rawQuery != null || uri.rawFragment != null
            ) return null
            val id = path.matchEntire(uri.rawPath ?: return null)?.groupValues?.get(1) ?: return null
            return ConversationLink(id, "https://chatgpt.com/c/$id")
        }
    }
}

internal data class UploadedImage(val name: String, val mimeType: String, val bytes: ByteArray)

internal data class SendRequest(
    val requestId: String,
    val text: String,
    val images: List<UploadedImage>,
    val stagedFiles: List<String> = emptyList(),
    val conversation: ConversationLink?,
    val alignSession: Boolean,
    val preserveExistingAttachments: Boolean,
    val queueIfBusy: Boolean,
    val timeoutMs: Long,
) {
    companion object {
        private val mimeTypes = setOf("image/png", "image/jpeg", "image/webp", "image/gif", "image/bmp", "image/heic", "image/heif", "image/avif")

        fun parse(body: ByteArray): SendRequest {
            val input = parseBridgeObject(body)
            val requestId = input.string("requestId").takeIf { it.isNotBlank() && it.length <= 200 } ?: invalid()
            val text = input.optionalString("text") ?: ""
            val imagesValue = input.get("images")
            val images = if (imagesValue == null) JsonArray() else imagesValue.takeIf(JsonElement::isJsonArray)?.asJsonArray ?: invalid()
            val stagedValue = input.get("stagedFiles")
            val stagedArray = if (stagedValue == null) JsonArray() else stagedValue.takeIf(JsonElement::isJsonArray)?.asJsonArray ?: invalid()
            val stagedFiles = stagedArray.map { entry ->
                if (!entry.isJsonPrimitive || !entry.asJsonPrimitive.isString) invalid()
                entry.asString.trim().takeIf { it.isNotEmpty() && it.length <= 128 } ?: invalid()
            }
            if (stagedFiles.distinct().size != stagedFiles.size) invalid()
            if (images.size() + stagedFiles.size > MAX_ATTACHMENTS || (text.isBlank() && images.isEmpty() && stagedFiles.isEmpty())) invalid()
            val uploads = images.map { entry ->
                val image = entry.takeIf(JsonElement::isJsonObject)?.asJsonObject ?: invalid()
                val name = image.string("name").takeIf { it.isNotBlank() && it.length <= 255 } ?: invalid()
                val mimeType = image.string("mimeType").takeIf(mimeTypes::contains) ?: invalid()
                val bytes = try {
                    Base64.getDecoder().decode(image.string("dataBase64"))
                } catch (_: IllegalArgumentException) {
                    invalid()
                }
                if (bytes.isEmpty()) invalid()
                UploadedImage(name, mimeType, bytes)
            }
            val align = input.bool("alignSession", false)
            val preserveExistingAttachments = input.bool("preserveExistingAttachments", false)
            val conversation = ConversationLink.parse(input.optionalString("conversationUrl"))
            if (align && !preserveExistingAttachments && conversation == null) {
                throw BridgeFailure(FailureCode.SESSION_ALIGN_FAILED)
            }
            val defaultTimeout = if (stagedFiles.isNotEmpty()) 180_000L else 60_000L
            val timeout = input.get("timeoutMs")?.let {
                val value = it.takeIf(JsonElement::isJsonPrimitive)?.asJsonPrimitive ?: invalid()
                if (!value.isNumber) invalid()
                value.asString.toLongOrNull()?.takeIf { ms -> ms > 0 } ?: invalid()
            } ?: defaultTimeout
            return SendRequest(
                requestId = requestId,
                text = text,
                images = uploads,
                stagedFiles = stagedFiles,
                conversation = conversation,
                alignSession = align,
                preserveExistingAttachments = preserveExistingAttachments,
                queueIfBusy = input.bool("queueIfBusy", false),
                timeoutMs = timeout,
            )
        }

        private fun JsonObject.optionalString(name: String): String? {
            val element = get(name) ?: return null
            if (element.isJsonNull) return null
            if (!element.isJsonPrimitive || !element.asJsonPrimitive.isString) invalid()
            return element.asString
        }

        private fun JsonObject.string(name: String): String = optionalString(name) ?: invalid()

        private fun JsonObject.bool(name: String, default: Boolean): Boolean {
            val element = get(name) ?: return default
            if (!element.isJsonPrimitive || !element.asJsonPrimitive.isBoolean) invalid()
            return element.asBoolean
        }

        private fun invalid(): Nothing = throw BridgeFailure(FailureCode.INVALID_REQUEST)
    }
}
