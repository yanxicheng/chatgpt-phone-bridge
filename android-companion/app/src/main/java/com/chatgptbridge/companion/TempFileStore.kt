package com.chatgptbridge.companion

import android.content.ContentResolver
import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import java.io.File
import java.io.IOException
import java.io.OutputStream
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

internal data class StoredFile(
    val stagedId: String,
    val displayName: String,
    val mimeType: String,
    val sizeBytes: Long,
    val uri: Uri,
    val stagedAtMillis: Long,
)

internal class TempFileStore(context: Context) {
    private val resolver = context.contentResolver
    private val owner = context.packageName
    private val staged = ConcurrentHashMap<String, StoredFile>()
    private val orphanTimers = ConcurrentHashMap<String, ScheduledFuture<*>>()
    private val trackedUris = ConcurrentHashMap.newKeySet<Uri>()
    private val cleanup = Executors.newSingleThreadScheduledExecutor { work ->
        Thread(work, "bridge-file-cleanup").apply { isDaemon = true }
    }
    private val relativeDirectory = "${Environment.DIRECTORY_DOWNLOADS}/ChatGPTBridgeTemp/"
    val pendingCount: Int get() = trackedUris.size

    fun stageStream(
        rawName: String,
        rawMimeType: String,
        expectedBytes: Long,
        writer: (OutputStream) -> Unit,
    ): StoredFile {
        if (expectedBytes !in 1L..MAX_STAGE_FILE_BYTES) throw BridgeFailure(FailureCode.INVALID_REQUEST)
        val safeName = sanitizeDisplayName(rawName)
        val safeMime = sanitizeMimeType(rawMimeType)
        val stagedId = UUID.randomUUID().toString()
        val stagedAtMillis = System.currentTimeMillis()
        val uri = insertMediaStoreEntry(safeName, safeMime, stagedAtMillis)
        trackedUris.add(uri)
        try {
            resolver.openOutputStream(uri, "w")?.use { output ->
                writer(output)
                output.flush()
            } ?: throw IOException("Downloads stream unavailable")
            if (Build.VERSION.SDK_INT >= 29) {
                val ready = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
                if (resolver.update(uri, ready, null, null) != 1) throw IOException("Downloads publish failed")
            }
            val actualName = queryDisplayName(uri) ?: safeName
            val stored = StoredFile(
                stagedId = stagedId,
                displayName = actualName,
                mimeType = safeMime,
                sizeBytes = expectedBytes,
                uri = uri,
                stagedAtMillis = stagedAtMillis,
            )
            staged[stagedId] = stored
            orphanTimers[stagedId] = cleanup.schedule({
                val expired = staged.remove(stagedId)
                orphanTimers.remove(stagedId)
                if (expired != null) delete(expired.uri)
            }, ORPHAN_TTL_SECONDS, TimeUnit.SECONDS)
            return stored
        } catch (error: Exception) {
            delete(uri)
            throw error
        }
    }

    fun claim(stagedIds: List<String>): List<StoredFile>? {
        if (stagedIds.isEmpty()) return emptyList()
        if (stagedIds.distinct().size != stagedIds.size) return null
        val claimed = mutableListOf<StoredFile>()
        synchronized(this) {
            if (stagedIds.any { !staged.containsKey(it) }) return null
            for (id in stagedIds) {
                orphanTimers.remove(id)?.cancel(false)
                val entry = staged.remove(id) ?: return null
                claimed.add(entry)
            }
        }
        return claimed
    }

    fun cancel(stagedIds: List<String>) {
        for (id in stagedIds) {
            orphanTimers.remove(id)?.cancel(false)
            val entry = staged.remove(id)
            if (entry != null) delete(entry.uri)
        }
    }

    fun release(files: List<StoredFile>) {
        if (files.isEmpty()) return
        val maxBytes = files.maxOf(StoredFile::sizeBytes)
        val delaySeconds = computeReleaseDelaySeconds(maxBytes)
        cleanup.schedule({
            val retry = files.filterNot { delete(it.uri) }
            if (retry.isNotEmpty()) cleanup.schedule({ retry.forEach { delete(it.uri) } }, 10, TimeUnit.SECONDS)
        }, delaySeconds, TimeUnit.SECONDS)
    }

    @Suppress("DEPRECATION")
    fun sweep() {
        runCatching {
            if (Build.VERSION.SDK_INT >= 29) {
                val collection = MediaStore.Downloads.EXTERNAL_CONTENT_URI
                val selection = "${MediaStore.Downloads.RELATIVE_PATH} = ? AND ${MediaStore.Downloads.OWNER_PACKAGE_NAME} = ?"
                val selectionArgs = arrayOf(relativeDirectory, owner)
                val columns = arrayOf(MediaStore.Downloads._ID)
                val cursor = if (Build.VERSION.SDK_INT >= 30) {
                    resolver.query(collection, columns, Bundle().apply {
                        putString(ContentResolver.QUERY_ARG_SQL_SELECTION, selection)
                        putStringArray(ContentResolver.QUERY_ARG_SQL_SELECTION_ARGS, selectionArgs)
                        putInt(MediaStore.QUERY_ARG_MATCH_PENDING, MediaStore.MATCH_INCLUDE)
                    }, null)
                } else {
                    resolver.query(MediaStore.setIncludePending(collection), columns, selection, selectionArgs, null)
                }
                cursor?.use { rows ->
                    while (rows.moveToNext()) {
                        val uri = Uri.withAppendedPath(collection, rows.getLong(0).toString())
                        if (uri !in trackedUris) delete(uri)
                    }
                }
            } else {
                val dir = File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "ChatGPTBridgeTemp")
                dir.listFiles()?.forEach { file ->
                    val uri = Uri.fromFile(file)
                    if (uri !in trackedUris) runCatching { file.delete() }
                }
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun insertMediaStoreEntry(displayName: String, mimeType: String, stagedAtMillis: Long): Uri {
        if (Build.VERSION.SDK_INT >= 29) {
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, displayName)
                put(MediaStore.Downloads.MIME_TYPE, mimeType)
                put(MediaStore.Downloads.DATE_ADDED, stagedAtMillis / 1000L)
                put(MediaStore.Downloads.DATE_MODIFIED, stagedAtMillis / 1000L)
                put(MediaStore.Downloads.RELATIVE_PATH, relativeDirectory)
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            return resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: throw IOException("Downloads MediaStore entry unavailable")
        }
        val directory = File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "ChatGPTBridgeTemp")
        if (!directory.isDirectory && !directory.mkdirs()) throw IOException("Downloads directory unavailable")
        val target = File(directory, displayName)
        return Uri.fromFile(target)
    }

    private fun queryDisplayName(uri: Uri): String? = runCatching {
        if (uri.scheme == "file") return@runCatching uri.lastPathSegment
        resolver.query(uri, arrayOf(MediaStore.Downloads.DISPLAY_NAME), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) cursor.getString(0)?.takeIf(String::isNotBlank) else null
        }
    }.getOrNull()

    private fun delete(uri: Uri): Boolean {
        val success = runCatching {
            if (uri.scheme == "file") {
                val file = uri.path?.let(::File)
                file == null || !file.exists() || file.delete()
            } else {
                resolver.delete(uri, null, null)
                true
            }
        }.getOrDefault(false)
        if (success) trackedUris.remove(uri)
        return success
    }

    companion object {
        private const val ORPHAN_TTL_SECONDS = 15L * 60L
        private val forbiddenChars = Regex("""[/\\:*?"<>|\u0000-\u001F\u007F]""")
        private val mimePattern = Regex("""^[A-Za-z0-9!#$&^_.+-]+/[A-Za-z0-9!#$&^_.+-]+$""")

        internal fun sanitizeDisplayName(raw: String): String {
            val base = raw.trim().substringAfterLast('/').substringAfterLast('\\')
            val cleaned = forbiddenChars.replace(base, "_").trimStart('.').trim()
            if (cleaned.isEmpty()) return "upload.bin"
            if (cleaned.length <= 120) return cleaned
            val dot = cleaned.lastIndexOf('.')
            return if (dot in 1 until cleaned.length - 1 && cleaned.length - dot <= 16) {
                val ext = cleaned.substring(dot)
                cleaned.substring(0, 120 - ext.length).trimEnd() + ext
            } else {
                cleaned.take(120)
            }
        }

        internal fun sanitizeMimeType(raw: String): String {
            val value = raw.substringBefore(';').trim().lowercase()
            return if (mimePattern.matches(value) && value.length <= 128) value else "application/octet-stream"
        }

        internal fun computeReleaseDelaySeconds(maxBytes: Long): Long {
            val tenMb = 10L * 1024L * 1024L
            if (maxBytes <= tenMb) return 45L
            val mb = (maxBytes + 1024L * 1024L - 1L) / (1024L * 1024L)
            return (mb * 3L).coerceIn(60L, 900L)
        }
    }
}
