package com.chatgptbridge.companion

import java.util.Locale

internal const val NO_PARENT = -1

internal data class UiNode(
    val id: String = "",
    val className: String = "",
    val description: String = "",
    val text: String = "",
    val hint: String = "",
    val clickable: Boolean = false,
    val editable: Boolean = false,
    val enabled: Boolean = true,
    val visible: Boolean = true,
    val checked: Boolean = false,
    val parent: Int = NO_PARENT,
    val window: Int = 0,
    val packageName: String = CHATGPT_PACKAGE,
    val verticalBounds: IntRange? = null,
)

internal object ChatGptUiSelectors {
    private val messageIds = setOf("composer_input", "message_input", "prompt_input", "chat_input", "prompt_edit_text")
    private val sendIds = setOf("send_button", "send_message", "send_message_button", "composer_send_button")
    private val stopIds = setOf("stop_button", "stop_generating_button", "stop_generation", "composer_stop_button")
    private val newChatIds = setOf("new_chat", "new_chat_button", "start_new_chat")
    private val menuIds = setOf("navigation_menu", "sidebar_button", "menu_button")
    private val attachIds = setOf("attach_button", "add_attachment", "attachment_button", "composer_attach_button")
    private val photosIds = setOf("photos_button", "photo_library", "photo_picker", "pick_image")
    private val filesIds = setOf("files_button", "file_picker", "upload_file", "add_files", "pick_file")
    private val confirmIds = setOf("button_add", "button_select", "button_done", "action_done", "action_select",
        "option_menu_select", "menu_select", "confirm_button", "btn_ok", "ok")
    private val previewIds = setOf("attachment_preview", "image_attachment_preview", "image_attachment", "composer_attachment")
    private val removeAttachmentIds = setOf("remove_attachment", "remove_attachment_button", "remove_image", "remove_image_button")
    private val conversationIds = setOf("conversation_id", "current_conversation_id", "conversation_url", "current_conversation_url")
    private val editHints = setOf("message chatgpt", "ask anything", "ask chatgpt", "给 chatgpt 发消息", "询问任何问题", "问我任何问题", "问点什么")
    private val sendLabels = setOf("send", "send message", "发送", "发送消息")
    private val stopLabels = setOf("stop generating", "stop generation", "stop response", "停止", "停止生成", "停止回答", "停止响应", "停止回复")
    private val newChatLabels = setOf("new chat", "start new chat", "新聊天", "新对话", "新建聊天", "新建对话", "开启新对话")
    private val menuLabels = setOf("open sidebar", "open navigation menu", "open menu", "toggle sidebar", "打开侧边栏", "打开导航菜单", "导航菜单", "打开菜单")
    private val attachLabels = setOf("add attachment", "attach files", "add photos and files", "add photos or files", "attachments", "add", "附件", "添加附件", "添加照片和文件", "附加文件", "添加")
    private val photoLabels = setOf("photos", "photo library", "choose photos", "select photos", "gallery", "照片", "相册", "选择照片", "图片")
    private val fileLabels = setOf("files", "file", "upload file", "upload files", "add files", "choose files", "文件", "上传文件", "添加文件", "选择文件", "文档")
    private val confirmLabels = setOf("add", "add (1)", "add 1", "select", "open", "done", "choose", "ok",
        "添加", "添加 (1)", "添加（1）", "选择", "打开", "完成", "确定", "确认")
    private val confirmCountPattern = Regex("""^(?:添加|选择|确定|确认|完成|打开|add|select|open|done)\s*[(（]?\s*\d+\s*[)）]?$""")
    private val removeAttachmentLabels = setOf("remove attachment", "remove image", "删除附件", "移除附件", "删除图片", "移除图片", "移除")
    private val loadErrors = setOf("找不到对话", "无法加载对话", "unable to load conversation", "conversation not found")
    private val documentsPackages = setOf("com.android.documentsui", "com.google.android.documentsui")
    private val filePickerPackages = documentsPackages + setOf("com.android.fileexplorer", "com.mi.android.globalFileexplorer")
    private val pickerPackages = filePickerPackages + setOf(
        "com.android.providers.media.module", "com.google.android.providers.media.module",
        "com.android.photopicker", "com.google.android.photopicker", "com.miui.gallery",
    )

    fun isPicker(packageName: String): Boolean = packageName in pickerPackages

    fun isDocumentsPicker(packageName: String): Boolean = packageName in documentsPackages

    fun isFilePicker(packageName: String): Boolean = packageName in filePickerPackages

    fun composer(nodes: List<UiNode>): Int? {
        val editable = nodes.indices.filter {
            val node = nodes[it]
            node.packageName == CHATGPT_PACKAGE && node.visible && node.enabled && node.editable
        }
        return editable.singleOrNull { nodes[it].hasId(messageIds) || nodes[it].labels().any(editHints::contains) }
            ?: editable.singleOrNull { nodes[it].className == "android.widget.EditText" &&
                nodes[it].id.isEmpty() && nodes[it].hint.isEmpty() }
    }

    fun send(nodes: List<UiNode>): Int? = button(nodes, sendIds, sendLabels)
    fun stop(nodes: List<UiNode>): Int? = button(nodes, stopIds, stopLabels)
    fun newChat(nodes: List<UiNode>): Int? = button(nodes, newChatIds, newChatLabels)
    fun menu(nodes: List<UiNode>): Int? = button(nodes, menuIds, menuLabels)
    fun attachment(nodes: List<UiNode>): Int? {
        val candidates = buttonCandidates(nodes, attachIds, attachLabels, CHATGPT_PACKAGE) {
            it.className != "android.widget.ImageView"
        }
        if (candidates.size <= 1) return candidates.singleOrNull()
        val composer = composer(nodes)?.let(nodes::get) ?: return null
        val editor = composer.verticalBounds ?: return null
        val distances = candidates.mapNotNull { index ->
            val node = nodes[index]
            val bounds = node.verticalBounds?.takeIf { node.window == composer.window } ?: return@mapNotNull null
            val center = (bounds.first + bounds.last) / 2
            index to when {
                center < editor.first -> (editor.first - center) * 2 + 1
                center > editor.last -> (center - editor.last) * 2
                else -> 0
            }
        }
        val nearest = distances.minOfOrNull { it.second }
        return distances.singleOrNull { it.second == nearest }?.first
    }
    fun photos(nodes: List<UiNode>, popupOnly: Boolean = false): Int? {
        val composerWindow = if (popupOnly) composer(nodes)?.let { nodes[it].window } else null
        val popupWindows = if (popupOnly) nodes.filter {
            it.visible && it.packageName == CHATGPT_PACKAGE && it.labels().any { label ->
                label == "拍照" || label == "文件"
            }
        }.map(UiNode::window).toSet() else emptySet()
        return buttonCandidates(nodes, photosIds, photoLabels, CHATGPT_PACKAGE) {
            !popupOnly || it.window in popupWindows || (composerWindow != null && it.window < composerWindow)
        }.singleOrNull()
    }
    fun files(nodes: List<UiNode>, popupOnly: Boolean = false): Int? {
        val composerWindow = if (popupOnly) composer(nodes)?.let { nodes[it].window } else null
        val popupWindows = if (popupOnly) nodes.filter {
            it.visible && it.packageName == CHATGPT_PACKAGE && it.labels().any { label ->
                label == "拍照" || label == "照片" || label == "文件"
            }
        }.map(UiNode::window).toSet() else emptySet()
        return buttonCandidates(nodes, filesIds, fileLabels, CHATGPT_PACKAGE) {
            !popupOnly || it.window in popupWindows || (composerWindow != null && it.window < composerWindow)
        }.singleOrNull()
    }
    fun confirmPhoto(nodes: List<UiNode>, picker: String): Int? =
        buttonCandidates(nodes, confirmIds, confirmLabels, picker).singleOrNull()

    fun confirmFile(nodes: List<UiNode>, picker: String): Int? {
        confirmPhoto(nodes, picker)?.let { return it }
        val available = nodes.indices.filter {
            val node = nodes[it]
            node.packageName == picker && node.visible && node.enabled && !node.editable && node.clickable
        }.toSet()
        val matched = available.filter { index ->
            nodes[index].labels().any { confirmCountPattern.matches(it) } ||
                nodes.indices.any { child ->
                    val childNode = nodes[child]
                    childNode.visible && !childNode.clickable && !childNode.editable &&
                        childNode.labels().any { confirmCountPattern.matches(it) } &&
                        nearestClickableAncestor(nodes, child) == index
                }
        }
        val firstWindow = matched.minOfOrNull { nodes[it].window }
        return matched.filter { nodes[it].window == firstWindow }.singleOrNull()
    }

    fun attachmentPreviews(nodes: List<UiNode>): Int {
        val visible = nodes.filter { it.visible && it.packageName == CHATGPT_PACKAGE }
        return maxOf(
            visible.count { it.hasId(previewIds) },
            visible.count { it.className == "android.widget.ImageView" && normalize(it.description) == "附件" },
            visible.count { it.hasId(removeAttachmentIds) || normalize(it.description) in removeAttachmentLabels },
        )
    }

    fun namedPhoto(nodes: List<UiNode>, exactName: String): Int? =
        nodes.indices.singleOrNull { index ->
            val node = nodes[index]
            node.enabled && node.visible && isDocumentsPicker(node.packageName) &&
                (node.text == exactName || node.description == exactName)
        }

    fun namedFile(nodes: List<UiNode>, displayName: String, picker: String): Int? {
        val visible = nodes.indices.filter { index ->
            val node = nodes[index]
            node.enabled && node.visible && node.packageName == picker && !node.editable
        }
        val exact = visible.filter { index ->
            val node = nodes[index]
            node.text == displayName || node.description == displayName
        }
        if (exact.isNotEmpty()) {
            return exact.minByOrNull { nodes[it].verticalBounds?.first ?: Int.MAX_VALUE }
        }
        val stem = fileStem(displayName)
        val fuzzy = visible.filter { index ->
            val node = nodes[index]
            listOf(node.text, node.description).any { raw ->
                val trimmed = raw.trim()
                if (trimmed.isEmpty()) return@any false
                if (stem.length >= 2 && trimmed.equals(stem, ignoreCase = true)) return@any true
                val ellipsized = stripEllipsis(trimmed)
                ellipsized != null && ellipsized.length >= minOf(8, displayName.length) &&
                    displayName.startsWith(ellipsized, ignoreCase = true)
            }
        }
        return fuzzy.minByOrNull { nodes[it].verticalBounds?.first ?: Int.MAX_VALUE }
    }

    fun attachedFilePresent(nodes: List<UiNode>, displayName: String): Boolean {
        val composerWindow = composer(nodes)?.let { nodes[it].window }
        val targetLower = displayName.lowercase(Locale.ROOT)
        val stemLower = fileStem(displayName).lowercase(Locale.ROOT)
        return nodes.any { node ->
            node.visible && node.packageName == CHATGPT_PACKAGE && !node.editable &&
                (composerWindow == null || node.window == composerWindow) &&
                listOf(node.text, node.description).any { raw ->
                    val value = raw.trim().lowercase(Locale.ROOT)
                    if (value.isEmpty()) return@any false
                    if (value == targetLower || value.contains(targetLower)) return@any true
                    if (stemLower.isNotEmpty() && (value == stemLower || (stemLower.length >= 2 && value.contains(stemLower)))) return@any true
                    val ellipsized = stripEllipsis(value)
                    ellipsized != null && ellipsized.length >= minOf(6, targetLower.length) &&
                        targetLower.startsWith(ellipsized)
                }
        }
    }

    private fun fileStem(displayName: String): String {
        val dot = displayName.lastIndexOf('.')
        return if (dot in 1 until displayName.length - 1) displayName.substring(0, dot) else displayName
    }

    private fun stripEllipsis(value: String): String? = when {
        value.endsWith("...") -> value.dropLast(3).trimEnd()
        value.endsWith("…") -> value.dropLast(1).trimEnd()
        else -> null
    }

    private fun nearestClickableAncestor(nodes: List<UiNode>, index: Int): Int? {
        val window = nodes[index].window
        var parent = nodes[index].parent
        while (parent in 0 until index && nodes[parent].window == window) {
            if (nodes[parent].clickable) return parent
            parent = nodes[parent].parent
        }
        return null
    }

    // Call after the official App Link was launched and the foreground composer settled.
    fun alignmentAllowed(nodes: List<UiNode>, target: ConversationLink): Boolean {
        val chat = nodes.filter { it.packageName == CHATGPT_PACKAGE && !it.editable }
        if (chat.any { node ->
                node.visible && node.labels().any { label -> label == "临时聊天选项" || label == "temporary chat options" ||
                    loadErrors.any(label::contains) }
            }) return false
        return chat.filter { isConversationMetadata(it.id) }.all { node ->
            val values = listOf(node.text.trim(), node.description.trim()).filter(String::isNotEmpty)
            values.isNotEmpty() && values.all { it == target.id || it == target.canonicalUrl }
        }
    }

    private fun isConversationMetadata(viewId: String): Boolean =
        viewId.startsWith("$CHATGPT_PACKAGE:id/") && viewId.substringAfterLast('/') in conversationIds

    private fun button(nodes: List<UiNode>, ids: Set<String>, labels: Set<String>): Int? =
        buttonCandidates(nodes, ids, labels, CHATGPT_PACKAGE).singleOrNull()

    private fun buttonCandidates(
        nodes: List<UiNode>,
        ids: Set<String>,
        labels: Set<String>,
        packageName: String,
        include: (UiNode) -> Boolean = { true },
    ): List<Int> {
        val available = nodes.indices.filter {
            val node = nodes[it]
            node.packageName == packageName && node.visible && node.enabled && !node.editable &&
                node.clickable && include(node)
        }.toSet()
        val matchingDescendants = mutableSetOf<Int>()
        for (index in nodes.indices) {
            val node = nodes[index]
            if (!node.visible || node.clickable || node.editable || node.labels().none(labels::contains)) continue
            var parent = node.parent
            while (parent in 0 until index && nodes[parent].window == node.window) {
                val ancestor = nodes[parent]
                if (ancestor.clickable) {
                    if (parent in available) matchingDescendants.add(parent)
                    break
                }
                parent = ancestor.parent
            }
        }
        val matched = available.filter {
            nodes[it].hasId(ids) || it in matchingDescendants || nodes[it].labels().any(labels::contains)
        }
        val firstWindow = matched.minOfOrNull { nodes[it].window }
        val bestWindow = matched.filter { nodes[it].window == firstWindow }
        return bestWindow.filter { nodes[it].hasId(ids) }.ifEmpty { bestWindow }
    }

    private fun UiNode.hasId(ids: Set<String>): Boolean = id.substringAfterLast('/') in ids
    private fun UiNode.labels(): List<String> = listOf(normalize(description), normalize(text), normalize(hint))
    private fun normalize(text: String): String = text.trim().lowercase(Locale.ROOT)
}
