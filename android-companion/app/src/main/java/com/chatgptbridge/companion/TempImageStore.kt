package com.chatgptbridge.companion

import android.content.ContentValues
import android.content.ContentResolver
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import java.io.File
import java.io.IOException
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

internal data class StoredImage(val displayName: String, val uri: Uri, val stagedAtMillis: Long)

internal class TempImageStore(context: Context) {
    private val resolver = context.contentResolver
    private val owner = context.packageName
    private val tracked = ConcurrentHashMap.newKeySet<Uri>()
    private val cleanup = Executors.newSingleThreadScheduledExecutor { work ->
        Thread(work, "bridge-image-cleanup").apply { isDaemon = true }
    }
    private val collection = MediaStore.Images.Media.EXTERNAL_CONTENT_URI
    private val relativeDirectory = "${Environment.DIRECTORY_PICTURES}/ChatGPTBridgeTemp/"
    val pendingCount: Int get() = tracked.size

    fun stage(image: UploadedImage): StoredImage {
        val ext = when (image.mimeType) {
            "image/jpeg" -> "jpg"
            else -> image.mimeType.substringAfter('/')
        }
        val name = "cgb_${UUID.randomUUID()}.$ext"
        val stagedAtMillis = System.currentTimeMillis()
        val values = ContentValues().apply {
            put(MediaStore.Images.Media.DISPLAY_NAME, name)
            put(MediaStore.Images.Media.MIME_TYPE, image.mimeType)
            put(MediaStore.Images.Media.DATE_ADDED, stagedAtMillis / 1000L)
            put(MediaStore.Images.Media.DATE_MODIFIED, stagedAtMillis / 1000L)
            put(MediaStore.Images.Media.DATE_TAKEN, stagedAtMillis)
            if (Build.VERSION.SDK_INT >= 29) {
                put(MediaStore.Images.Media.RELATIVE_PATH, relativeDirectory)
                put(MediaStore.Images.Media.IS_PENDING, 1)
            } else {
                val directory = File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_PICTURES), "ChatGPTBridgeTemp")
                if (!directory.isDirectory && !directory.mkdirs()) throw IOException("MediaStore directory unavailable")
                put(MediaStore.Images.Media.DATA, File(directory, name).absolutePath)
            }
        }
        val uri = resolver.insert(collection, values) ?: throw IOException("MediaStore entry unavailable")
        tracked.add(uri)
        try {
            resolver.openOutputStream(uri, "w")?.use { it.write(image.bytes) }
                ?: throw IOException("MediaStore stream unavailable")
            if (Build.VERSION.SDK_INT >= 29) {
                val ready = ContentValues().apply { put(MediaStore.Images.Media.IS_PENDING, 0) }
                if (resolver.update(uri, ready, null, null) != 1) throw IOException("MediaStore publish failed")
            }
            return StoredImage(name, uri, stagedAtMillis)
        } catch (error: Exception) {
            delete(uri)
            throw error
        }
    }

    fun release(images: List<StoredImage>) {
        if (images.isNotEmpty()) cleanup.schedule({
            val retry = images.filterNot { delete(it.uri) }
            if (retry.isNotEmpty()) cleanup.schedule({ retry.forEach { delete(it.uri) } }, 5, TimeUnit.SECONDS)
        }, 25, TimeUnit.SECONDS)
    }

    @Suppress("DEPRECATION")
    fun sweep() {
        val pathColumn = if (Build.VERSION.SDK_INT >= 29) MediaStore.Images.Media.RELATIVE_PATH else MediaStore.Images.Media.DATA
        val pathValue = if (Build.VERSION.SDK_INT >= 29) relativeDirectory else
            File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_PICTURES), "ChatGPTBridgeTemp").absolutePath + "/%"
        val operator = if (Build.VERSION.SDK_INT >= 29) "=" else "LIKE"
        val idColumn = MediaStore.Images.Media._ID
        val nameColumn = MediaStore.Images.Media.DISPLAY_NAME
        val baseSelection = "$pathColumn $operator ? AND $nameColumn LIKE ?"
        val columns = arrayOf(idColumn, nameColumn)
        val args = arrayOf(pathValue, "cgb_%")
        runCatching {
            val selection = if (Build.VERSION.SDK_INT >= 29) "$baseSelection AND ${MediaStore.Images.Media.OWNER_PACKAGE_NAME} = ?" else baseSelection
            val selectionArgs = if (Build.VERSION.SDK_INT >= 29) args + owner else args
            val cursor = when {
                Build.VERSION.SDK_INT >= 30 -> resolver.query(collection, columns, Bundle().apply {
                    putString(ContentResolver.QUERY_ARG_SQL_SELECTION, selection)
                    putStringArray(ContentResolver.QUERY_ARG_SQL_SELECTION_ARGS, selectionArgs)
                    putInt(MediaStore.QUERY_ARG_MATCH_PENDING, MediaStore.MATCH_INCLUDE)
                }, null)
                Build.VERSION.SDK_INT == 29 -> resolver.query(MediaStore.setIncludePending(collection), columns, selection, selectionArgs, null)
                else -> resolver.query(collection, columns, selection, selectionArgs, null)
            }
            cursor?.use { rows ->
                while (rows.moveToNext()) {
                    if (!ownedName.matches(rows.getString(1).orEmpty())) continue
                    val uri = Uri.withAppendedPath(collection, rows.getLong(0).toString())
                    if (uri !in tracked) delete(uri)
                }
            }
        }
    }

    private fun delete(uri: Uri): Boolean {
        val success = runCatching { resolver.delete(uri, null, null) }.isSuccess
        if (success) tracked.remove(uri)
        return success
    }

    companion object {
        private val ownedName = Regex("cgb_[0-9a-f-]{36}\\.[a-z]+")
    }
}
