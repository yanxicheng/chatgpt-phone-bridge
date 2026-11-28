package com.chatgptbridge.companion

import android.content.Context
import java.security.MessageDigest
import java.security.SecureRandom

internal class AuthManager(
    private val read: () -> String?,
    private val write: (String) -> Unit,
    private val random: SecureRandom = SecureRandom(),
) {
    constructor(context: Context) : this(
        read = { context.getSharedPreferences("auth", Context.MODE_PRIVATE).getString("token", null) },
        write = {
            check(context.getSharedPreferences("auth", Context.MODE_PRIVATE).edit().putString("token", it).commit())
        },
    )

    @Volatile
    var token: String = read()?.takeIf(tokenFormat::matches) ?: createToken().also(write)
        private set

    @Synchronized
    fun regenerate(): String {
        return createToken().also {
            write(it)
            token = it
        }
    }

    fun accepts(authorization: String?): Boolean {
        val presented = authorization?.takeIf { it.startsWith("Bearer ") }?.substring(7) ?: return false
        if (!tokenFormat.matches(presented)) return false
        return MessageDigest.isEqual(token.toByteArray(Charsets.US_ASCII), presented.toByteArray(Charsets.US_ASCII))
    }

    private fun createToken(): String {
        val bytes = ByteArray(16).also(random::nextBytes)
        return buildString(32) {
            for (byte in bytes) {
                append(hex[(byte.toInt() ushr 4) and 15])
                append(hex[byte.toInt() and 15])
            }
        }
    }

    companion object {
        private const val hex = "0123456789abcdef"
        private val tokenFormat = Regex("[0-9a-f]{32}")
    }
}
