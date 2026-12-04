package com.chatgptbridge.companion

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ScreenPolicyTest {
    private val companion = "com.chatgptbridge.companion"

    @Test
    fun keepScreenOnAllowsCompanionAndChatGptOnlyWhileRunningEnabledAndUnlocked() {
        assertTrue(shouldKeepScreenOn(true, true, true, companion, companion, false))
        assertTrue(shouldKeepScreenOn(true, true, true, CHATGPT_PACKAGE, companion, false))
        assertFalse(shouldKeepScreenOn(false, true, true, CHATGPT_PACKAGE, companion, false))
        assertFalse(shouldKeepScreenOn(true, false, true, CHATGPT_PACKAGE, companion, false))
        assertFalse(shouldKeepScreenOn(true, true, false, CHATGPT_PACKAGE, companion, false))
        assertFalse(shouldKeepScreenOn(true, true, true, null, companion, false))
        assertFalse(shouldKeepScreenOn(true, true, true, "com.tencent.mm", companion, false))
        assertFalse(shouldKeepScreenOn(true, true, true, "com.miui.home", companion, false))
    }

    @Test
    fun keepScreenOnAllowsAttachmentPickerOnlyDuringActiveAttachFlow() {
        assertFalse(shouldKeepScreenOn(true, true, true, HyperOsPhotoPicker.PACKAGE, companion, false))
        assertTrue(shouldKeepScreenOn(true, true, true, HyperOsPhotoPicker.PACKAGE, companion, true))
        assertTrue(shouldKeepScreenOn(true, true, true, "com.android.documentsui", companion, true))
        assertFalse(shouldKeepScreenOn(true, true, true, "com.tencent.mm", companion, true))
    }

    @Test
    fun foregroundSelectionIgnoresImeAndSystemOverlaysWithoutPeekingUnderOpaqueTopApps() {
        val withImeAndOverlay = listOf(
            WindowLayerCandidate(isApplication = true, layer = 1, packageName = CHATGPT_PACKAGE),
            WindowLayerCandidate(isApplication = false, layer = 5, packageName = "com.sohu.inputmethod.sogou.xiaomi"),
            WindowLayerCandidate(isApplication = false, layer = 8, packageName = companion),
            WindowLayerCandidate(isApplication = false, layer = 10, packageName = "com.android.systemui"),
        )
        assertEquals(CHATGPT_PACKAGE, selectForegroundAppPackage(withImeAndOverlay, "com.android.systemui"))

        val switchedToWeChat = listOf(
            WindowLayerCandidate(isApplication = true, layer = 1, packageName = CHATGPT_PACKAGE),
            WindowLayerCandidate(isApplication = true, layer = 3, packageName = "com.tencent.mm"),
            WindowLayerCandidate(isApplication = false, layer = 9, packageName = "com.android.systemui"),
        )
        assertEquals("com.tencent.mm", selectForegroundAppPackage(switchedToWeChat, CHATGPT_PACKAGE))

        val opaqueTopApp = listOf(
            WindowLayerCandidate(isApplication = true, layer = 1, packageName = CHATGPT_PACKAGE),
            WindowLayerCandidate(isApplication = true, layer = 4, packageName = null),
        )
        assertNull(selectForegroundAppPackage(opaqueTopApp, CHATGPT_PACKAGE))

        assertNull(selectForegroundAppPackage(listOf(WindowLayerCandidate(false, 5, "com.android.systemui")), CHATGPT_PACKAGE))
        assertEquals(CHATGPT_PACKAGE, selectForegroundAppPackage(emptyList(), CHATGPT_PACKAGE))
    }

    @Test
    fun lanBroadcastRunsOnlyWhenServiceIsActiveAndScreenIsUnlocked() {
        assertTrue(shouldBroadcastLan(running = true, interactive = true, keyguardLocked = false))
        assertFalse(shouldBroadcastLan(running = false, interactive = true, keyguardLocked = false))
        assertFalse(shouldBroadcastLan(running = true, interactive = false, keyguardLocked = false))
        assertFalse(shouldBroadcastLan(running = true, interactive = true, keyguardLocked = true))
        assertFalse(shouldBroadcastLan(running = true, interactive = false, keyguardLocked = true))
    }
}
