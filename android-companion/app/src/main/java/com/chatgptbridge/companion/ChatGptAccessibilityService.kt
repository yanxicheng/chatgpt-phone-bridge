package com.chatgptbridge.companion

import android.accessibilityservice.AccessibilityService
import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Rect
import android.net.Uri
import android.os.Bundle
import android.os.PowerManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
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
    override fun onServiceConnected() {
        instance = this
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) = Unit
    override fun onInterrupt() = Unit

    override fun onUnbind(intent: Intent?): Boolean {
        if (instance === this) instance = null
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        if (instance === this) instance = null
        super.onDestroy()
    }

    internal fun foregroundPackage(): String = rootInActiveWindow?.packageName?.toString().orEmpty()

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

        val activeRoot = rootInActiveWindow
        val activePackage = activeRoot?.packageName?.toString().orEmpty()
        if (activePackage.isNotEmpty() && !allowed(activePackage)) return null
        val currentWindows = windows
        val roots = if (currentWindows.isEmpty()) listOfNotNull(activeRoot) else
            currentWindows.sortedByDescending { it.layer }.mapNotNull { it.root }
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
        repeat(4) {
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
