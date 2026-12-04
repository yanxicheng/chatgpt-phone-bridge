package com.chatgptbridge.companion

import android.accessibilityservice.AccessibilityService
import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.PixelFormat
import android.graphics.Rect
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import com.google.gson.JsonArray
import com.google.gson.JsonObject

internal fun Context.screenUnlocked(): Boolean =
    getSystemService(PowerManager::class.java).isInteractive &&
        !getSystemService(KeyguardManager::class.java).isKeyguardLocked

internal fun Context.chatGptInstalled(): Boolean = try {
    packageManager.getApplicationInfo(CHATGPT_PACKAGE, 0).enabled
} catch (_: PackageManager.NameNotFoundException) {
    false
}

class ChatGptAccessibilityService : AccessibilityService() {
    private val mainHandler = Handler(Looper.getMainLooper())
    private val state by lazy { PhoneState.get(this) }
    private val refreshScreen = Runnable { refreshKeepScreenOn() }
    private var screenOverlay: View? = null
    private var screenLock: PowerManager.WakeLock? = null
    private var overlayUnavailable = false

    override fun onServiceConnected() {
        instance = this
        refreshKeepScreenOn()
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (!state.running || !state.keepScreenOn) return
        // Coalesce transient window events. Package lookup only reads the application root metadata.
        mainHandler.removeCallbacks(refreshScreen)
        mainHandler.post(refreshScreen)
    }

    override fun onInterrupt() = Unit

    override fun onUnbind(intent: Intent?): Boolean {
        disconnect()
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        disconnect()
        super.onDestroy()
    }

    private fun disconnect() {
        if (instance === this) instance = null
        mainHandler.removeCallbacks(refreshScreen)
        releaseScreenHold()
    }

    private fun applicationRoot(currentWindows: List<AccessibilityWindowInfo>): AccessibilityNodeInfo? {
        val topApp = currentWindows.asSequence().filter { it.type == AccessibilityWindowInfo.TYPE_APPLICATION }
            .maxByOrNull { it.layer }
        // A present application window with an unavailable root is not evidence about the foreground.
        return if (topApp != null) topApp.root else if (currentWindows.isEmpty()) rootInActiveWindow else null
    }

    internal fun foregroundPackage(): String {
        val currentWindows = windows
        val candidates = currentWindows.map { window ->
            WindowLayerCandidate(
                isApplication = window.type == AccessibilityWindowInfo.TYPE_APPLICATION,
                layer = window.layer,
                packageName = if (window.type == AccessibilityWindowInfo.TYPE_APPLICATION) {
                    window.root?.packageName?.toString()
                } else {
                    null
                },
            )
        }
        val fallback = if (currentWindows.isEmpty()) rootInActiveWindow?.packageName?.toString() else null
        return selectForegroundAppPackage(candidates, fallback).orEmpty()
    }

    internal fun refreshKeepScreenOn() {
        if (instance !== this || !state.running || !state.keepScreenOn ||
            !state.screenAvailable || !screenUnlocked()) {
            releaseScreenHold()
            return
        }
        if (shouldKeepScreenOn(
                state.running, state.keepScreenOn, state.screenAvailable, foregroundPackage(),
                packageName, state.attachmentPickerActive,
            )) {
            holdScreen()
        } else {
            releaseScreenHold()
        }
    }

    @Suppress("DEPRECATION")
    private fun holdScreen() {
        if (screenOverlay != null || screenLock?.isHeld == true) return
        if (!overlayUnavailable) {
            val wm = getSystemService(WindowManager::class.java)
            val view = View(this).apply { importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS }
            val params = WindowManager.LayoutParams(
                1, 1, WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
                WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or
                    WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
                PixelFormat.TRANSLUCENT,
            ).apply {
                gravity = Gravity.TOP or Gravity.START
                x = 0
                y = 0
                screenBrightness = WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
            }
            try {
                wm.addView(view, params)
                screenOverlay = view
                return
            } catch (_: RuntimeException) {
                overlayUnavailable = true
            }
        }
        // No wake-on-acquire flag. Screen off and all other state changes release this lock.
        screenLock = runCatching {
            getSystemService(PowerManager::class.java)
                .newWakeLock(PowerManager.SCREEN_DIM_WAKE_LOCK, "$packageName:bridge-keep-screen")
                .apply { setReferenceCounted(false); acquire() }
        }.getOrNull()
    }

    private fun releaseScreenHold() {
        screenOverlay?.let { view ->
            runCatching { getSystemService(WindowManager::class.java).removeViewImmediate(view) }
        }
        screenOverlay = null
        screenLock?.let { if (it.isHeld) it.release() }
        screenLock = null
        overlayUnavailable = false
    }

    internal fun back(): Boolean = screenUnlocked() && performGlobalAction(GLOBAL_ACTION_BACK)

    internal fun launchChatGpt(target: ConversationLink?) {
        if (!screenUnlocked()) throw BridgeFailure(FailureCode.PHONE_LOCKED)
        if (!chatGptInstalled()) throw BridgeFailure(FailureCode.CHATGPT_NOT_INSTALLED)
        val intent = if (target == null) {
            packageManager.getLaunchIntentForPackage(CHATGPT_PACKAGE)
                ?: throw BridgeFailure(FailureCode.CHATGPT_NOT_INSTALLED)
        } else {
            if (ConversationLink.parse(target.canonicalUrl) != target) {
                throw BridgeFailure(FailureCode.SESSION_ALIGN_FAILED)
            }
            Intent(Intent.ACTION_VIEW, Uri.parse(target.canonicalUrl))
                .setPackage(CHATGPT_PACKAGE)
                .addCategory(Intent.CATEGORY_BROWSABLE)
                .also {
                    val handler = packageManager.resolveActivity(it, PackageManager.MATCH_DEFAULT_ONLY)
                    if (handler?.activityInfo?.packageName != CHATGPT_PACKAGE) {
                        throw BridgeFailure(FailureCode.SESSION_ALIGN_FAILED)
                    }
                }
        }
        try {
            startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: android.content.ActivityNotFoundException) {
            throw BridgeFailure(if (target == null) FailureCode.CHATGPT_NOT_INSTALLED else FailureCode.SESSION_ALIGN_FAILED)
        } catch (_: SecurityException) {
            throw BridgeFailure(if (target == null) FailureCode.UI_NODE_NOT_FOUND else FailureCode.SESSION_ALIGN_FAILED)
        }
    }

    internal fun snapshot(diagnostics: Boolean = false, allowPicker: Boolean = false): WindowSnapshot? {
        if (!screenUnlocked()) return null
        fun allowed(packageName: String) =
            packageName == CHATGPT_PACKAGE || (allowPicker && ChatGptUiSelectors.isPicker(packageName))

        val currentWindows = windows
        val activeRoot = applicationRoot(currentWindows) ?: return null
        if (!allowed(activeRoot.packageName?.toString().orEmpty())) return null
        val roots = if (currentWindows.isEmpty()) listOf(activeRoot) else currentWindows.asSequence()
            .filter { it.type != AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY }
            .sortedByDescending { it.layer }.mapNotNull { it.root }.toList()
        val matched = roots.filter { allowed(it.packageName?.toString().orEmpty()) }
        val packageName = matched.firstOrNull()?.packageName?.toString() ?: return null
        val nodes = mutableListOf<NativeNode>()
        matched.forEachIndexed { window, root ->
            appendWindow(nodes, root, window, diagnostics)
        }
        return WindowSnapshot(packageName, nodes)
    }

    private fun appendWindow(nodes: MutableList<NativeNode>, root: AccessibilityNodeInfo, window: Int, diagnostics: Boolean) {
        val packageName = root.packageName?.toString().orEmpty()
        val limit = nodes.size + MAX_WINDOW_NODES
        val queue = ArrayDeque<Pair<AccessibilityNodeInfo, Int>>().apply { add(root to NO_PARENT) }
        while (queue.isNotEmpty() && nodes.size < limit) {
            val (node, parent) = queue.removeFirst()
            if (node.packageName?.toString() != packageName) continue
            val bounds = Rect().also(node::getBoundsInScreen)
            val text = if (node.isPassword || (node.isEditable && node.isShowingHintText)) "" else
                node.text?.toString().orEmpty()
            val data = UiNode(
                id = node.viewIdResourceName.orEmpty(),
                className = node.className?.toString().orEmpty(),
                description = if (node.isPassword) "" else node.contentDescription?.toString()?.take(120).orEmpty(),
                text = if (node.isEditable) text else text.take(120),
                hint = if (node.isEditable && !node.isPassword) node.hintText?.toString()?.take(120).orEmpty() else "",
                clickable = node.isClickable,
                editable = node.isEditable,
                enabled = node.isEnabled && (diagnostics || node.isVisibleToUser),
                visible = node.isVisibleToUser,
                checked = node.isChecked,
                parent = parent,
                window = window,
                packageName = packageName,
                verticalBounds = bounds.top..bounds.bottom,
            )
            val index = nodes.size
            nodes.add(NativeNode(node, data, bounds))
            for (child in 0 until minOf(node.childCount, limit - nodes.size - queue.size)) {
                node.getChild(child)?.let { queue.add(it to index) }
            }
        }
    }

    companion object {
        @Volatile
        internal var instance: ChatGptAccessibilityService? = null
            private set

        private const val MAX_WINDOW_NODES = 700
    }
}

internal data class NativeNode(val node: AccessibilityNodeInfo, val data: UiNode, val bounds: Rect)

internal class WindowSnapshot(val packageName: String, private val nodes: List<NativeNode>) {
    val data = nodes.map(NativeNode::data)

    fun click(index: Int?): Boolean =
        index?.let { nodes[it].node.performAction(AccessibilityNodeInfo.ACTION_CLICK) } ?: false

    fun clickPickerRow(index: Int): Boolean {
        var current = index
        repeat(6) {
            if (current < 0) return false
            val node = nodes[current]
            if (node.data.clickable && node.data.enabled) return click(current)
            current = node.data.parent
        }
        return false
    }

    fun setText(index: Int, text: String): Boolean {
        val editor = nodes[index].node
        if (!editor.isFocused &&
            !editor.performAction(AccessibilityNodeInfo.ACTION_FOCUS) &&
            !editor.performAction(AccessibilityNodeInfo.ACTION_CLICK)
        ) return false
        return editor.performAction(
            AccessibilityNodeInfo.ACTION_SET_TEXT,
            Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text) },
        )
    }

    fun probe(token: String): JsonObject = JsonObject().apply {
        addProperty("ok", true)
        addProperty("foregroundPackage", packageName)
        add("nodes", JsonArray().also { result ->
            for (item in nodes) {
                result.add(JsonObject().apply {
                    addProperty("parent", item.data.parent)
                    addProperty("viewIdResourceName", sanitize(item.data.id, token, 200))
                    addProperty("className", sanitize(item.data.className, token, 120))
                    addProperty("contentDescription", if (item.node.isPassword) "" else sanitize(item.data.description, token, 120))
                    addProperty("text", if (item.node.isPassword) "" else sanitize(item.data.text, token, 120))
                    addProperty("clickable", item.data.clickable)
                    addProperty("editable", item.data.editable)
                    addProperty("enabled", item.data.enabled)
                    add("bounds", JsonObject().apply {
                        addProperty("left", item.bounds.left)
                        addProperty("top", item.bounds.top)
                        addProperty("right", item.bounds.right)
                        addProperty("bottom", item.bounds.bottom)
                    })
                })
            }
        })
    }

    private fun sanitize(value: String, token: String, maximum: Int): String =
        value.replace(token, "[redacted]").filterNot(Char::isISOControl).take(maximum)
}
