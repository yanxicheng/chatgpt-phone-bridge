package com.chatgptbridge.companion

import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import com.google.gson.JsonArray
import com.google.gson.JsonObject
import java.io.OutputStream
import java.util.concurrent.ExecutionException
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.locks.ReentrantLock

internal class BridgePhoneApi(private val context: Context, private val state: PhoneState) : PhoneApi {
    private val uiHandler = Handler(Looper.getMainLooper())
    private val writer = ReentrantLock()
    private val completed = object : LinkedHashMap<String, JsonObject>() {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, JsonObject>?): Boolean = size > 128
    }
    @Volatile private var running = true
    @Volatile private var pickerProbeUntil = 0L

    override fun health(): JsonObject = onMain(deadlineAfter(2_000)) {
        success().apply {
            addProperty("service", BRIDGE_NAME)
            addProperty("version", 1)
            addProperty("deviceModel", Build.MODEL)
            addProperty("accessibilityEnabled", ChatGptAccessibilityService.instance != null)
            addProperty("screenUnlocked", context.screenUnlocked())
            addProperty("foregroundPackage", ChatGptAccessibilityService.instance?.foregroundPackage().orEmpty())
        }
    }

    override fun status(): JsonObject = onMain(deadlineAfter(2_000)) {
        val service = ChatGptAccessibilityService.instance
        val snapshot = service?.snapshot()
        success().apply {
            addProperty("deviceModel", Build.MODEL)
            addProperty("accessibilityEnabled", service != null)
            addProperty("screenUnlocked", context.screenUnlocked())
            addProperty("chatgptInstalled", context.chatGptInstalled())
            addProperty("chatgptForeground", service?.foregroundPackage() == CHATGPT_PACKAGE)
            addProperty("chatgptBusy", snapshot?.let { ChatGptUiSelectors.stop(it.data) != null } ?: false)
            addProperty("keepScreenOn", state.keepScreenOn)
            addProperty("pendingTempImages", state.images.pendingCount)
            addProperty("pendingTempFiles", state.files.pendingCount)
            addProperty("existingAttachments", snapshot?.let { ChatGptUiSelectors.attachmentPreviews(it.data) } ?: 0)
        }
    }

    override fun stageFile(
        name: String,
        mimeType: String,
        contentLength: Long,
        writer: (OutputStream) -> Unit,
    ): JsonObject = record("暂存文件") {
        val stored = try {
            state.files.stageStream(name, mimeType, contentLength, writer)
        } catch (failure: BridgeFailure) {
            throw failure
        } catch (_: Exception) {
            throw BridgeFailure(FailureCode.FILE_ATTACH_FAILED)
        }
        success().apply {
            addProperty("stagedId", stored.stagedId)
            addProperty("displayName", stored.displayName)
            addProperty("mimeType", stored.mimeType)
            addProperty("sizeBytes", stored.sizeBytes)
        }
    }

    override fun cancelStagedFiles(stagedIds: List<String>): JsonObject {
        state.files.cancel(stagedIds)
        return success()
    }

    override fun probe(): JsonObject = onMain(deadlineAfter(3_000)) {
        val snapshot = ready().snapshot(diagnostics = true, allowPicker = now() <= pickerProbeUntil)
        snapshot?.probe(state.auth.token) ?: success().apply {
            addProperty("foregroundPackage", "")
            add("nodes", JsonArray())
        }
    }

    override fun send(request: SendRequest): JsonObject = record("发送") {
        exclusive {
            completed[request.requestId]?.let { return@exclusive it }
            val started = now()
            val deadline = deadlineAfter(request.timeoutMs)
            val target = request.conversation.takeIf { request.alignSession && !request.preserveExistingAttachments }
            waitUntilIdle(deadline, request.queueIfBusy)
            focus(deadline, target)
            waitUntilIdle(deadline, request.queueIfBusy)

            val existingAttachments = waitFor(deadline, FailureCode.UI_NODE_NOT_FOUND) {
                val snapshot = ready().snapshot() ?: return@waitFor null
                requireAlignment(snapshot, target)
                val composer = ChatGptUiSelectors.composer(snapshot.data) ?: return@waitFor null
                if (snapshot.data[composer].text.isNotBlank()) {
                    throw BridgeFailure(FailureCode.UI_NODE_NOT_FOUND)
                }
                val existing = ChatGptUiSelectors.attachmentPreviews(snapshot.data)
                if (!request.preserveExistingAttachments && existing != 0) {
                    throw BridgeFailure(FailureCode.UI_NODE_NOT_FOUND)
                }
                existing
            }

            val stagedImages = mutableListOf<StoredImage>()
            val stagedFiles = state.files.claim(request.stagedFiles)
                ?: throw BridgeFailure(FailureCode.FILE_ATTACH_FAILED)
            try {
                val stageStartMillis = System.currentTimeMillis()
                for (upload in request.images) {
                    if (now() >= deadline) throw BridgeFailure(FailureCode.TIMEOUT)
                    val image = try {
                        state.images.stage(upload)
                    } catch (_: Exception) {
                        throw BridgeFailure(FailureCode.IMAGE_ATTACH_FAILED)
                    }
                    stagedImages.add(image)
                }
                if (stagedImages.isNotEmpty()) {
                    attach(stagedImages, existingAttachments, stageStartMillis, deadline, target)
                }
                if (stagedFiles.isNotEmpty()) {
                    attachFiles(stagedFiles, deadline, target)
                }
                val inputs = if (request.text.isNotEmpty()) {
                    waitFor(deadline, FailureCode.UI_NODE_NOT_FOUND) {
                        val snapshot = ready().snapshot() ?: return@waitFor null
                        requireAlignment(snapshot, target)
                        val composer = ChatGptUiSelectors.composer(snapshot.data) ?: return@waitFor null
                        if (snapshot.data[composer].text.isNotBlank()) throw BridgeFailure(FailureCode.UI_NODE_NOT_FOUND)
                        if (now() >= deadline) throw BridgeFailure(FailureCode.TIMEOUT)
                        if (!snapshot.setText(composer, request.text)) throw BridgeFailure(FailureCode.UI_NODE_NOT_FOUND)
                        true
                    }
                    request.text
                } else ""

                val expectedImageAttachments = existingAttachments + stagedImages.size
                waitFor(deadline, FailureCode.UI_NODE_NOT_FOUND) {
                    val snapshot = ready().snapshot() ?: return@waitFor null
                    requireAlignment(snapshot, target)
                    val composer = ChatGptUiSelectors.composer(snapshot.data) ?: return@waitFor null
                    if (ChatGptUiSelectors.stop(snapshot.data) != null) throw BridgeFailure(FailureCode.CHATGPT_BUSY)
                    if (snapshot.data[composer].text != inputs) return@waitFor null
                    val currentPreviews = ChatGptUiSelectors.attachmentPreviews(snapshot.data)
                    if (stagedFiles.isEmpty()) {
                        if (currentPreviews != expectedImageAttachments) {
                            throw BridgeFailure(FailureCode.IMAGE_ATTACH_FAILED)
                        }
                    } else if (currentPreviews < expectedImageAttachments) {
                        throw BridgeFailure(FailureCode.IMAGE_ATTACH_FAILED)
                    }
                    val sendButton = ChatGptUiSelectors.send(snapshot.data) ?: return@waitFor null
                    if (now() >= deadline) throw BridgeFailure(FailureCode.TIMEOUT)
                    if (!snapshot.click(sendButton)) throw BridgeFailure(FailureCode.UI_NODE_NOT_FOUND)
                    true
                }
                success().apply {
                    addProperty("requestId", request.requestId)
                    addProperty("aligned", target != null)
                    addProperty("imageCount", expectedImageAttachments)
                    addProperty("fileCount", stagedFiles.size)
                    addProperty("existingImageCount", existingAttachments)
                    addProperty("elapsedMs", now() - started)
                    completed[request.requestId] = this
                }
            } finally {
                state.images.release(stagedImages)
                state.files.release(stagedFiles)
            }
        }
    }

    override fun newChat(): JsonObject = record("新建聊天") {
        exclusive {
            val started = now()
            val deadline = deadlineAfter(12_000)
            focus(deadline, null)
            var menuOpened = false
            waitFor(deadline, FailureCode.UI_NODE_NOT_FOUND) {
                val snapshot = ready().snapshot() ?: return@waitFor null
                val action = ChatGptUiSelectors.newChat(snapshot.data)
                if (action != null) {
                    if (!snapshot.click(action)) throw BridgeFailure(FailureCode.UI_NODE_NOT_FOUND)
                    return@waitFor true
                }
                if (!menuOpened) menuOpened = snapshot.click(ChatGptUiSelectors.menu(snapshot.data))
                null
            }
            success().apply { addProperty("elapsedMs", now() - started) }
        }
    }

    override fun stop(): JsonObject = record("停止生成") {
        val started = now()
        val stopped = onMain(deadlineAfter(3_000)) {
            val snapshot = ready().snapshot() ?: return@onMain false
            val action = ChatGptUiSelectors.stop(snapshot.data) ?: return@onMain false
            if (!snapshot.click(action)) throw BridgeFailure(FailureCode.UI_NODE_NOT_FOUND)
            true
        }
        success().apply {
            addProperty("stopped", stopped)
            addProperty("elapsedMs", now() - started)
        }
    }

    fun close() {
        running = false
    }

    private fun focus(deadline: Long, target: ConversationLink?) {
        onMain(deadline) {
            val service = ready()
            if (target != null || service.foregroundPackage() != CHATGPT_PACKAGE) service.launchChatGpt(target)
        }
        val failure = if (target == null) FailureCode.UI_NODE_NOT_FOUND else FailureCode.SESSION_ALIGN_FAILED
        var composerReadyAt: Long? = null
        waitFor(minOf(deadline, deadlineAfter(8_000)), failure) {
            val service = ready()
            val snapshot = service.snapshot()
            if (service.foregroundPackage() != CHATGPT_PACKAGE || snapshot == null) {
                composerReadyAt = null
                return@waitFor null
            }
            if (target == null) return@waitFor true
            if (ChatGptUiSelectors.composer(snapshot.data) == null) {
                composerReadyAt = null
                return@waitFor null
            }
            val observedAt = now()
            val since = composerReadyAt ?: observedAt.also { composerReadyAt = it }
            if (observedAt - since < 900L) return@waitFor null
            requireAlignment(snapshot, target)
            true
        }
    }

    private fun waitUntilIdle(deadline: Long, queue: Boolean) {
        waitFor(deadline, FailureCode.CHATGPT_BUSY) {
            val service = ready()
            val snapshot = service.snapshot()
            val busy = snapshot != null && ChatGptUiSelectors.stop(snapshot.data) != null
            if (!busy) true else if (!queue) throw BridgeFailure(FailureCode.CHATGPT_BUSY) else null
        }
    }

    private fun requireAlignment(snapshot: WindowSnapshot, target: ConversationLink?) {
        if (target != null && (snapshot.packageName != CHATGPT_PACKAGE ||
                !ChatGptUiSelectors.alignmentAllowed(snapshot.data, target))) {
            throw BridgeFailure(FailureCode.SESSION_ALIGN_FAILED)
        }
    }

    private fun attach(
        images: List<StoredImage>,
        existingAttachments: Int,
        stageStartMillis: Long,
        deadline: Long,
        target: ConversationLink?,
    ) {
        val latest = minOf(deadline, deadlineAfter(12_000))
        var opened = false
        var picker: String? = null
        try {
            waitFor(latest, FailureCode.IMAGE_ATTACH_FAILED) {
                val snapshot = ready().snapshot() ?: return@waitFor null
                requireAlignment(snapshot, target)
                val trigger = ChatGptUiSelectors.attachment(snapshot.data) ?: return@waitFor null
                if (!snapshot.click(trigger)) throw BridgeFailure(FailureCode.IMAGE_ATTACH_FAILED)
                opened = true
                pickerProbeUntil = deadlineAfter(60_000)
                state.setAttachmentPickerActive(true)
                true
            }
            waitFor(latest, FailureCode.IMAGE_ATTACH_FAILED) {
                val snapshot = ready().snapshot() ?: return@waitFor null
                requireAlignment(snapshot, target)
                val photos = ChatGptUiSelectors.photos(snapshot.data, popupOnly = true) ?: return@waitFor null
                if (!snapshot.click(photos)) throw BridgeFailure(FailureCode.IMAGE_ATTACH_FAILED)
                true
            }
            val activePicker = waitFor(latest, FailureCode.IMAGE_ATTACH_FAILED) {
                val snapshot = ready().snapshot(allowPicker = true) ?: return@waitFor null
                snapshot.packageName.takeIf(ChatGptUiSelectors::isPicker)?.also { picker = it }
            }
            when {
                activePicker == HyperOsPhotoPicker.PACKAGE -> selectHyperOsPhotos(images, stageStartMillis, latest)
                ChatGptUiSelectors.isDocumentsPicker(activePicker) -> selectNamedPhoto(images, activePicker, latest)
                else -> throw BridgeFailure(FailureCode.IMAGE_ATTACH_FAILED)
            }

            waitFor(latest, FailureCode.IMAGE_ATTACH_FAILED) {
                val snapshot = ready().snapshot() ?: return@waitFor null
                requireAlignment(snapshot, target)
                true.takeIf { snapshot.packageName == CHATGPT_PACKAGE &&
                    ChatGptUiSelectors.attachmentPreviews(snapshot.data) == existingAttachments + images.size }
            }
        } catch (failure: BridgeFailure) {
            if (opened) dismissAttachmentUi(picker)
            throw failure
        } finally {
            pickerProbeUntil = 0
            state.setAttachmentPickerActive(false)
        }
    }

    private fun attachFiles(files: List<StoredFile>, deadline: Long, target: ConversationLink?) {
        for (file in files) {
            val stepDeadline = minOf(deadline, deadlineAfter(25_000))
            var opened = false
            var picker: String? = null
            var previewsBefore = 0
            try {
                waitFor(stepDeadline, FailureCode.FILE_ATTACH_FAILED) {
                    val snapshot = ready().snapshot() ?: return@waitFor null
                    requireAlignment(snapshot, target)
                    previewsBefore = ChatGptUiSelectors.attachmentPreviews(snapshot.data)
                    val trigger = ChatGptUiSelectors.attachment(snapshot.data) ?: return@waitFor null
                    if (!snapshot.click(trigger)) throw BridgeFailure(FailureCode.FILE_ATTACH_FAILED)
                    opened = true
                    pickerProbeUntil = deadlineAfter(60_000)
                    state.setAttachmentPickerActive(true)
                    true
                }
                waitFor(stepDeadline, FailureCode.FILE_ATTACH_FAILED) {
                    val snapshot = ready().snapshot() ?: return@waitFor null
                    requireAlignment(snapshot, target)
                    val filesItem = ChatGptUiSelectors.files(snapshot.data, popupOnly = true) ?: return@waitFor null
                    if (!snapshot.click(filesItem)) throw BridgeFailure(FailureCode.FILE_ATTACH_FAILED)
                    true
                }
                val activePicker = waitFor(stepDeadline, FailureCode.FILE_ATTACH_FAILED) {
                    val snapshot = ready().snapshot(allowPicker = true) ?: return@waitFor null
                    snapshot.packageName.takeIf(ChatGptUiSelectors::isFilePicker)?.also { picker = it }
                }
                selectNamedFile(file, activePicker, stepDeadline)

                waitFor(minOf(deadline, deadlineAfter(15_000)), FailureCode.FILE_ATTACH_FAILED) {
                    val snapshot = ready().snapshot() ?: return@waitFor null
                    requireAlignment(snapshot, target)
                    if (snapshot.packageName != CHATGPT_PACKAGE) return@waitFor null
                    true.takeIf {
                        ChatGptUiSelectors.attachedFilePresent(snapshot.data, file.displayName) ||
                            ChatGptUiSelectors.attachmentPreviews(snapshot.data) > previewsBefore
                    }
                }
            } catch (failure: BridgeFailure) {
                if (opened) dismissAttachmentUi(picker)
                throw failure
            } finally {
                pickerProbeUntil = 0
                state.setAttachmentPickerActive(false)
            }
        }
    }

    private fun selectNamedFile(file: StoredFile, picker: String, deadline: Long) {
        waitFor(minOf(deadline, deadlineAfter(10_000)), FailureCode.FILE_ATTACH_FAILED) {
            val snapshot = ready().snapshot(allowPicker = true) ?: return@waitFor null
            if (snapshot.packageName != picker) throw BridgeFailure(FailureCode.FILE_ATTACH_FAILED)
            val row = ChatGptUiSelectors.namedFile(snapshot.data, file.displayName, picker) ?: return@waitFor null
            if (!snapshot.clickPickerRow(row)) throw BridgeFailure(FailureCode.FILE_ATTACH_FAILED)
            true
        }
        var lastConfirmAt = 0L
        waitFor(deadline, FailureCode.FILE_ATTACH_FAILED) {
            val snapshot = ready().snapshot(allowPicker = true) ?: return@waitFor null
            if (snapshot.packageName == CHATGPT_PACKAGE) return@waitFor true
            if (snapshot.packageName != picker) throw BridgeFailure(FailureCode.FILE_ATTACH_FAILED)
            val current = now()
            if (current - lastConfirmAt >= 600L) {
                val confirm = ChatGptUiSelectors.confirmFile(snapshot.data, picker)
                if (confirm != null && snapshot.click(confirm)) {
                    lastConfirmAt = current
                }
            }
            null
        }
    }

    private fun selectHyperOsPhotos(images: List<StoredImage>, stageStartMillis: Long, deadline: Long) {
        val stagedMillis = images.map(StoredImage::stagedAtMillis)
        waitFor(minOf(deadline, deadlineAfter(5_000)), FailureCode.IMAGE_ATTACH_FAILED) {
            val snapshot = ready().snapshot(allowPicker = true) ?: return@waitFor null
            if (snapshot.packageName != HyperOsPhotoPicker.PACKAGE) throw BridgeFailure(FailureCode.IMAGE_ATTACH_FAILED)
            val batch = HyperOsPhotoPicker.batchCheckboxes(snapshot.data, stageStartMillis, stagedMillis)
                ?: return@waitFor null
            for (checkbox in batch) {
                if (!snapshot.click(checkbox)) throw BridgeFailure(FailureCode.IMAGE_ATTACH_FAILED)
            }
            true
        }
        waitFor(deadline, FailureCode.IMAGE_ATTACH_FAILED) {
            val snapshot = ready().snapshot(allowPicker = true) ?: return@waitFor null
            if (snapshot.packageName != HyperOsPhotoPicker.PACKAGE) throw BridgeFailure(FailureCode.IMAGE_ATTACH_FAILED)
            HyperOsPhotoPicker.batchCheckboxes(snapshot.data, stageStartMillis, stagedMillis, selected = true)
                ?: return@waitFor null
            val confirm = HyperOsPhotoPicker.confirm(snapshot.data) ?: return@waitFor null
            if (!snapshot.click(confirm)) throw BridgeFailure(FailureCode.IMAGE_ATTACH_FAILED)
            true
        }
    }

    private fun selectNamedPhoto(images: List<StoredImage>, picker: String, deadline: Long) {
        val image = images.singleOrNull() ?: throw BridgeFailure(FailureCode.IMAGE_ATTACH_FAILED)
        waitFor(deadline, FailureCode.IMAGE_ATTACH_FAILED) {
            val snapshot = ready().snapshot(allowPicker = true) ?: return@waitFor null
            if (snapshot.packageName != picker) throw BridgeFailure(FailureCode.IMAGE_ATTACH_FAILED)
            val row = ChatGptUiSelectors.namedPhoto(snapshot.data, image.displayName) ?: return@waitFor null
            if (!snapshot.clickPickerRow(row)) throw BridgeFailure(FailureCode.IMAGE_ATTACH_FAILED)
            true
        }
        var confirmed = false
        waitFor(deadline, FailureCode.IMAGE_ATTACH_FAILED) {
            val snapshot = ready().snapshot(allowPicker = true) ?: return@waitFor null
            if (snapshot.packageName == CHATGPT_PACKAGE) return@waitFor true
            if (snapshot.packageName != picker) throw BridgeFailure(FailureCode.IMAGE_ATTACH_FAILED)
            if (!confirmed) {
                val confirm = ChatGptUiSelectors.confirmPhoto(snapshot.data, picker)
                confirmed = snapshot.click(confirm)
            }
            null
        }
    }

    private fun dismissAttachmentUi(picker: String?) {
        runCatching {
            onMain<Unit>(deadlineAfter(1_000)) {
                val service = ready()
                val snapshot = service.snapshot(allowPicker = true) ?: return@onMain
                val inPicker = if (picker == null) ChatGptUiSelectors.isPicker(snapshot.packageName)
                    else snapshot.packageName == picker
                val inPopup = snapshot.packageName == CHATGPT_PACKAGE &&
                    (ChatGptUiSelectors.photos(snapshot.data, popupOnly = true) != null ||
                        ChatGptUiSelectors.files(snapshot.data, popupOnly = true) != null)
                if (inPicker || inPopup) service.back()
            }
        }
    }

    private fun ready(): ChatGptAccessibilityService {
        if (!context.screenUnlocked()) throw BridgeFailure(FailureCode.PHONE_LOCKED)
        val accessibility = ChatGptAccessibilityService.instance ?: throw BridgeFailure(FailureCode.ACCESSIBILITY_DISABLED)
        if (!context.chatGptInstalled()) throw BridgeFailure(FailureCode.CHATGPT_NOT_INSTALLED)
        return accessibility
    }

    private fun <T : Any> waitFor(deadline: Long, expired: FailureCode, action: () -> T?): T {
        while (now() < deadline) {
            onMain(deadline, expired, action)?.let { return it }
            val left = deadline - now()
            if (left > 0) Thread.sleep(minOf(200L, left))
        }
        throw BridgeFailure(expired)
    }

    private fun <T> onMain(deadline: Long, expired: FailureCode = FailureCode.TIMEOUT, action: () -> T): T {
        val left = deadline - now()
        if (left <= 0) throw BridgeFailure(expired)
        val future = FutureTask {
            if (!running) throw BridgeFailure(FailureCode.PHONE_DISCONNECTED)
            if (now() >= deadline) throw BridgeFailure(expired)
            action()
        }
        if (!uiHandler.post(future)) throw BridgeFailure(FailureCode.PHONE_DISCONNECTED)
        return try {
            future.get(left, TimeUnit.MILLISECONDS)
        } catch (_: TimeoutException) {
            throw BridgeFailure(expired)
        } catch (failure: ExecutionException) {
            throw failure.cause ?: failure
        } finally {
            future.cancel(false)
        }
    }

    private fun <T> exclusive(action: () -> T): T {
        if (!writer.tryLock()) throw BridgeFailure(FailureCode.CHATGPT_BUSY)
        return try {
            action()
        } finally {
            writer.unlock()
        }
    }

    private fun record(operation: String, action: () -> JsonObject): JsonObject = try {
        action().also { state.lastResult = "$operation：已处理" }
    } catch (failure: BridgeFailure) {
        state.lastResult = "$operation：${failure.code}"
        throw failure
    }

    private fun success() = JsonObject().apply { addProperty("ok", true) }
    private fun now() = SystemClock.elapsedRealtime()
    private fun deadlineAfter(ms: Long) = now().let { it + minOf(ms, Long.MAX_VALUE - it) }
}
