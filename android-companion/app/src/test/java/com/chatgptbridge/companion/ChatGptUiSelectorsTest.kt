package com.chatgptbridge.companion

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatGptUiSelectorsTest {
    @Test
    fun composerUsesExplicitIdAndRecognizesChineseHint() {
        assertEquals(1, ChatGptUiSelectors.composer(listOf(
            UiNode(id = "search", editable = true),
            UiNode(id = "$CHATGPT_PACKAGE:id/message_input", editable = true),
        )))
        assertEquals(0, ChatGptUiSelectors.composer(listOf(UiNode(hint = "询问任何问题", editable = true))))
        assertNull(ChatGptUiSelectors.composer(List(2) { UiNode(className = "android.widget.EditText", editable = true) }))
    }

    @Test
    fun recognizesEnabledEnglishAndChineseControlsWithoutSubstringMatches() {
        val controls = listOf(
            UiNode(description = "send this later", clickable = true),
            UiNode(description = "发送消息", clickable = true, enabled = false),
            UiNode(description = " Send ", clickable = true),
            UiNode(description = "停止生成", clickable = true),
            UiNode(description = "新建对话", clickable = true),
            UiNode(description = "添加照片和文件", clickable = true),
            UiNode(description = "相册", clickable = true),
        )
        assertEquals(2, ChatGptUiSelectors.send(controls))
        assertEquals(3, ChatGptUiSelectors.stop(controls))
        assertEquals(4, ChatGptUiSelectors.newChat(controls))
        assertEquals(5, ChatGptUiSelectors.attachment(controls))
        assertEquals(6, ChatGptUiSelectors.photos(controls))
        assertNull(ChatGptUiSelectors.send(listOf(controls[2], controls[2])))
    }

    @Test
    fun alignmentAfterVerifiedAppLinkAcceptsMissingMetadataAndRejectsMismatches() {
        val target = ConversationLink.parse("https://chatgpt.com/c/abc")!!
        val legitimate = UiNode(id = "$CHATGPT_PACKAGE:id/current_conversation_url", text = target.canonicalUrl)
        val composer = UiNode(className = "android.widget.EditText", editable = true)
        assertTrue(ChatGptUiSelectors.alignmentAllowed(listOf(composer), target))
        assertTrue(ChatGptUiSelectors.alignmentAllowed(listOf(composer, legitimate), target))
        assertFalse(ChatGptUiSelectors.alignmentAllowed(listOf(composer, legitimate.copy(text = "")), target))
        assertFalse(ChatGptUiSelectors.alignmentAllowed(listOf(composer, legitimate.copy(text = "different")), target))
        assertFalse(ChatGptUiSelectors.alignmentAllowed(listOf(composer, legitimate.copy(text = "different", visible = false)), target))
    }

    @Test
    fun alignmentRejectsVisibleTemporaryChatOptionsAndConversationLoadErrors() {
        val target = ConversationLink.parse("https://chatgpt.com/c/abc")!!
        val labels = listOf("临时聊天选项", "找不到对话", "无法加载对话", "Unable to load conversation", "Conversation not found.")
        for (label in labels) {
            assertFalse(ChatGptUiSelectors.alignmentAllowed(listOf(UiNode(description = label)), target))
            assertFalse(ChatGptUiSelectors.alignmentAllowed(listOf(UiNode(text = label)), target))
            assertTrue(ChatGptUiSelectors.alignmentAllowed(listOf(UiNode(description = label, visible = false)), target))
        }
        assertTrue(ChatGptUiSelectors.alignmentAllowed(listOf(UiNode(description = "临时聊天")), target))
    }

    @Test
    fun composeDescendantsMatchTheNearestClickableInTheirOwnWindow() {
        val nodes = listOf(
            UiNode(), // Popup root.
            UiNode(parent = 0, className = "android.view.View", clickable = true),
            UiNode(parent = 1, className = "android.widget.TextView", text = "照片"),
            UiNode(window = 1, clickable = true), // Main root, e.g. a clickable container.
            UiNode(window = 1, parent = 3, clickable = true, className = "android.view.View"),
            UiNode(window = 1, parent = 4),
            UiNode(window = 1, parent = 5, description = "导航菜单"),
            UiNode(window = 1, parent = 3, clickable = true, className = "android.view.View"),
            UiNode(window = 1, parent = 7, description = "附件"),
            UiNode(window = 1, parent = 3, clickable = true, className = "android.view.View"),
            UiNode(window = 1, parent = 9, description = "发送消息"),
            UiNode(window = 1, parent = 3, clickable = true, className = "android.view.View"),
            UiNode(window = 1, parent = 11, description = "停止"),
            UiNode(window = 1, parent = 3, clickable = true, className = "android.widget.Button", description = "新聊天"),
            UiNode(window = 1, parent = 3, className = "android.widget.EditText", editable = true),
        )
        assertEquals(1, ChatGptUiSelectors.photos(nodes, popupOnly = true))
        assertEquals(4, ChatGptUiSelectors.menu(nodes))
        assertEquals(7, ChatGptUiSelectors.attachment(nodes))
        assertEquals(9, ChatGptUiSelectors.send(nodes))
        assertEquals(11, ChatGptUiSelectors.stop(nodes))
        assertEquals(13, ChatGptUiSelectors.newChat(nodes))
        assertNull(ChatGptUiSelectors.send(nodes.mapIndexed { i, node -> if (i == 9) node.copy(enabled = false) else node }))
    }

    @Test
    fun distinguishesAttachFromThumbnailAndCountsBothIndicatorsOncePerImage() {
        val thumbnail = UiNode(className = "android.widget.ImageView", description = "附件", clickable = true)
        val remove = UiNode(description = "移除")
        val input = UiNode(className = "android.widget.EditText", editable = true, verticalBounds = 2000..2100)
        val button = UiNode(className = "android.view.View", clickable = true, verticalBounds = 2105..2145)
        val extra = button.copy(verticalBounds = 100..160)
        val nodes = listOf(thumbnail, remove, input, button, UiNode(description = "附件", parent = 3),
            extra, UiNode(description = "附件", parent = 5))
        assertEquals(3, ChatGptUiSelectors.attachment(nodes))
        assertNull(ChatGptUiSelectors.attachment(listOf(thumbnail)))
        assertEquals(1, ChatGptUiSelectors.attachmentPreviews(nodes))
        assertEquals(2, ChatGptUiSelectors.attachmentPreviews(listOf(thumbnail, thumbnail)))
        assertEquals(2, ChatGptUiSelectors.attachmentPreviews(listOf(remove, remove)))
    }

    @Test
    fun pickerRequiresExactUniqueFileDisplayName() {
        val name = "cgb_12.png"
        val docs = "com.google.android.documentsui"
        val nodes = listOf(UiNode(text = "recent $name", packageName = docs), UiNode(text = name, packageName = docs),
            UiNode(text = "other.png", packageName = docs), UiNode(text = name, packageName = HyperOsPhotoPicker.PACKAGE))
        assertEquals(1, ChatGptUiSelectors.namedPhoto(nodes, name))
        assertNull(ChatGptUiSelectors.namedPhoto(nodes + nodes[1], name))
        assertTrue(ChatGptUiSelectors.isPicker("com.google.android.documentsui"))
        assertFalse(ChatGptUiSelectors.isPicker("other.gallery"))
    }

    @Test
    fun selectsFilesPopupNamedFileConfirmButtonAndChipWithoutRemoveIcon() {
        val popupNodes = listOf(
            UiNode(),
            UiNode(parent = 0, className = "android.view.View", clickable = true),
            UiNode(parent = 1, className = "android.widget.TextView", text = "照片"),
            UiNode(parent = 0, className = "android.view.View", clickable = true),
            UiNode(parent = 3, className = "android.widget.TextView", text = "文件"),
            UiNode(window = 1, className = "android.widget.EditText", editable = true),
        )
        assertEquals(3, ChatGptUiSelectors.files(popupNodes, popupOnly = true))

        val docs = "com.google.android.documentsui"
        val pickerNodes = listOf(
            UiNode(text = "算法导论.pdf", packageName = docs, verticalBounds = 600..680),
            UiNode(text = "算法导论.pdf", packageName = docs, verticalBounds = 200..280),
            UiNode(text = "添加 (1)", packageName = docs, clickable = true),
        )
        assertEquals(1, ChatGptUiSelectors.namedFile(pickerNodes, "算法导论.pdf", docs))
        assertEquals(2, ChatGptUiSelectors.confirmFile(pickerNodes, docs))

        val ellipsizedPicker = listOf(
            UiNode(text = "深入理解计算机系统（原书第…", packageName = docs, verticalBounds = 220..280),
            UiNode(text = "添加", packageName = docs, clickable = true),
        )
        assertEquals(0, ChatGptUiSelectors.namedFile(ellipsizedPicker, "深入理解计算机系统（原书第3版）.pdf", docs))
        assertEquals(1, ChatGptUiSelectors.confirmFile(ellipsizedPicker, docs))

        val composerWithFileChip = listOf(
            UiNode(className = "android.widget.EditText", editable = true),
            UiNode(text = "深入理解计算机系统（原书…"),
        )
        assertTrue(ChatGptUiSelectors.attachedFilePresent(composerWithFileChip, "深入理解计算机系统（原书第3版）.pdf"))
        assertFalse(ChatGptUiSelectors.attachedFilePresent(composerWithFileChip, "other.pdf"))
        assertTrue(ChatGptUiSelectors.isFilePicker("com.android.fileexplorer"))
    }
}
