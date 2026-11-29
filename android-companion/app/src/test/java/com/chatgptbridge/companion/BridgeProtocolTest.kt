package com.chatgptbridge.companion

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class BridgeProtocolTest {
    @Test
    fun acceptsOnlyExactOfficialConversationUrls() {
        val url = "https://chatgpt.com/c/673a-example"
        assertEquals(ConversationLink("673a-example", url), ConversationLink.parse(url))
        for (invalid in listOf(
            "http://chatgpt.com/c/abc", "https://chatgpt.com:443/c/abc", "https://chatgpt.com.evil.test/c/abc",
            "https://other@chatgpt.com/c/abc", "https://chatgpt.com@evil.test/c/abc", "https://chatgpt.com/c/a%2Fb",
            "https://chatgpt.com/c/abc/", "https://chatgpt.com/c/abc?x=1", "https://chatgpt.com/c/abc#x",
            "https://chatgpt.com/g/abc", "https://chatgpt.com/c/", "https://chatgpt.com/c/../abc",
        )) assertNull(invalid, ConversationLink.parse(invalid))
    }

    @Test
    fun preservesChineseTextAndDecodesMultipleImages() {
        val payload = """{"requestId":"example","text":"请分析","images":[{"name":"1.png","mimeType":"image/png","dataBase64":"AQID"},{"name":"2.jpeg","mimeType":"image/jpeg","dataBase64":"BAUG"}],"conversationUrl":"https://chatgpt.com/c/abc","alignSession":true,"queueIfBusy":true,"timeoutMs":180000}"""
        val request = SendRequest.parse(payload.toByteArray())
        assertEquals("请分析", request.text)
        assertEquals("abc", request.conversation?.id)
        assertEquals(180_000L, request.timeoutMs)
        assertTrue(request.alignSession)
        assertTrue(request.queueIfBusy)
        assertArrayEquals(byteArrayOf(1, 2, 3), request.images[0].bytes)
        assertArrayEquals(byteArrayOf(4, 5, 6), request.images[1].bytes)
    }

    @Test
    fun textOnlyUsesProtocolDefaults() {
        val request = SendRequest.parse("""{"requestId":"example","text":"text"}""".toByteArray())
        assertEquals(60_000L, request.timeoutMs)
        assertTrue(request.images.isEmpty())
        assertFalse(request.alignSession)
        assertFalse(request.preserveExistingAttachments)
    }

    @Test
    fun preserveExistingAttachmentsParsesAndSkipsUrlRequirement() {
        val request = SendRequest.parse(
            """{"requestId":"merge-1","text":"请解释我手机里选的这张图","alignSession":true,"preserveExistingAttachments":true}""".toByteArray(),
        )
        assertTrue(request.preserveExistingAttachments)
        assertEquals("请解释我手机里选的这张图", request.text)
        assertFailure(
            FailureCode.INVALID_REQUEST,
            """{"requestId":"merge-bad","text":"ok","preserveExistingAttachments":"true"}""".toByteArray(),
        )
    }

    @Test
    fun unverifiedAlignmentFailsWithDedicatedCode() {
        val request = """{"requestId":"example","text":"text","alignSession":true,"conversationUrl":"https://evil.test/c/abc"}"""
        assertFailure(FailureCode.SESSION_ALIGN_FAILED, request.toByteArray())
    }

    @Test
    fun acceptsStagedFilesAloneOrCombinedWithImagesUpToFourTotal() {
        val fileOnly = SendRequest.parse("""{"requestId":"file-1","stagedFiles":["id-a"]}""".toByteArray())
        assertEquals(listOf("id-a"), fileOnly.stagedFiles)
        assertEquals(180_000L, fileOnly.timeoutMs)
        assertEquals("", fileOnly.text)

        val mixed = SendRequest.parse(
            """{"requestId":"mix-1","text":"请总结","images":[{"name":"1.png","mimeType":"image/png","dataBase64":"AQID"}],"stagedFiles":["id-a","id-b","id-c"]}""".toByteArray(),
        )
        assertEquals(1, mixed.images.size)
        assertEquals(3, mixed.stagedFiles.size)

        assertFailure(
            FailureCode.INVALID_REQUEST,
            """{"requestId":"too-many","images":[{"name":"1.png","mimeType":"image/png","dataBase64":"AQID"}],"stagedFiles":["a","b","c","d"]}""".toByteArray(),
        )
        assertFailure(
            FailureCode.INVALID_REQUEST,
            """{"requestId":"dup","stagedFiles":["a","a"]}""".toByteArray(),
        )
        assertEquals("深入理解计算机系统.pdf", TempFileStore.sanitizeDisplayName("../深入理解计算机系统.pdf"))
        assertEquals("application/octet-stream", TempFileStore.sanitizeMimeType("bad mime; charset=utf-8"))
        assertEquals(45L, TempFileStore.computeReleaseDelaySeconds(5L * 1024 * 1024))
        assertEquals(750L, TempFileStore.computeReleaseDelaySeconds(250L * 1024 * 1024))
        assertEquals(900L, TempFileStore.computeReleaseDelaySeconds(500L * 1024 * 1024))
    }

    @Test
    fun rejectsInvalidUtf8AndPayloads() {
        assertFailure(FailureCode.INVALID_REQUEST, byteArrayOf(0xff.toByte()))
        for (invalid in listOf(
            "{'requestId':'bad','text':'bad'}",
            """{"requestId":"x","text":"  ","images":[]}""",
            """{"requestId":"x","text":"ok","alignSession":"true"}""",
            """{"requestId":"x","text":"ok","timeoutMs":0}""",
            """{"requestId":"x","text":"ok","timeoutMs":1.5}""",
            """{"requestId":"x","images":[{"name":"a","mimeType":"image/png","dataBase64":"!!"}]}""",
            """{"requestId":"x","images":[{"name":"a","mimeType":"text/plain","dataBase64":"AA=="}]}""",
            """{"requestId":"x","text":"ok","images":[{},{},{},{},{}]}""",
            """{"requestId":"x","text":"ok"}{}""",
        )) assertFailure(FailureCode.INVALID_REQUEST, invalid.toByteArray())
    }

    private fun assertFailure(expected: FailureCode, body: ByteArray) {
        assertEquals(expected, assertThrows(BridgeFailure::class.java) { SendRequest.parse(body) }.code)
    }
}
