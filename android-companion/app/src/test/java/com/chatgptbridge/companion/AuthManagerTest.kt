package com.chatgptbridge.companion

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class AuthManagerTest {
    @Test
    fun generatesAndPersistsLowercaseHex() {
        var saved: String? = null
        val first = AuthManager({ saved }, { saved = it })
        assertTrue(first.token.matches(Regex("[0-9a-f]{32}")))
        assertEquals(first.token, saved)
        assertEquals(saved, AuthManager({ saved }, { error("Should reuse token") }).token)
    }

    @Test
    fun invalidStoredTokenIsReplaced() {
        var saved = "invalid"
        val auth = AuthManager({ saved }, { saved = it })
        assertTrue(saved.matches(Regex("[0-9a-f]{32}")))
        assertEquals(saved, auth.token)
    }

    @Test
    fun authenticatesStrictBearerAndRevokesOldTokenAfterRotation() {
        var saved = "a0123456789abcdef0123456789abcde"
        val auth = AuthManager({ saved }, { saved = it })
        val old = auth.token
        assertTrue(auth.accepts("Bearer $old"))
        assertFalse(auth.accepts("bearer $old"))
        assertFalse(auth.accepts("Bearer  $old"))
        assertFalse(auth.accepts("Bearer ${old.uppercase()}"))
        assertFalse(auth.accepts(null))
        val fresh = auth.regenerate()
        assertNotEquals(old, fresh)
        assertEquals(fresh, saved)
        assertFalse(auth.accepts("Bearer $old"))
        assertTrue(auth.accepts("Bearer $fresh"))
    }
}
