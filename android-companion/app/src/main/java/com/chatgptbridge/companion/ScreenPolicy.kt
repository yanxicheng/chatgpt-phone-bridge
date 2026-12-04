package com.chatgptbridge.companion

internal data class WindowLayerCandidate(
    val isApplication: Boolean,
    val layer: Int,
    val packageName: String?,
)

internal fun selectForegroundAppPackage(
    windows: List<WindowLayerCandidate>,
    fallbackActivePackage: String?,
): String? {
    if (windows.isEmpty()) return fallbackActivePackage
    val topApp = windows.asSequence().filter { it.isApplication }.maxByOrNull { it.layer }
    // A present application window with an unavailable root is not evidence about the foreground.
    return topApp?.packageName
}

internal fun shouldKeepScreenOn(
    running: Boolean,
    enabled: Boolean,
    unlocked: Boolean,
    foregroundPackage: String?,
    companionPackage: String,
    pickerActive: Boolean,
): Boolean = running && enabled && unlocked && foregroundPackage != null && (
    foregroundPackage == companionPackage || foregroundPackage == CHATGPT_PACKAGE ||
        (pickerActive && ChatGptUiSelectors.isPicker(foregroundPackage))
    )

internal fun shouldBroadcastLan(running: Boolean, interactive: Boolean, keyguardLocked: Boolean): Boolean =
    running && interactive && !keyguardLocked
