package com.app.syncshot.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import androidx.core.content.FileProvider
import com.app.syncshot.data.FirebaseRepo
import com.app.syncshot.data.ImageFiles
import com.app.syncshot.data.db.ScreenshotEntity
import java.io.File

/** Image side-effects shared by the viewer and notifications. Blocking download;
 *  call ensureFile off the main thread. */
object ImageActions {
    fun copy(ctx: Context, file: File) {
        check(file.isFile && file.length() > 0L) { "Screenshot file is unavailable" }
        val uri = FileProvider.getUriForFile(ctx, "${ctx.packageName}.fileprovider", file)
        ctx.getSystemService(ClipboardManager::class.java)
            .setPrimaryClip(ClipData.newUri(ctx.contentResolver, "Screenshot", uri))
    }

    /** A real on-disk file for the image: the received copy if present, else the
     *  full-resolution Storage object cached with its true extension. */
    suspend fun ensureFile(ctx: Context, sha: String, fullPath: String?, mime: String): File {
        ImageFiles.findReceivedFile(ctx, sha, mime)?.let {
            return ImageFiles.canonicalize(it, ImageFiles.receivedFile(ctx, sha, mime))
        }
        ImageFiles.findSharedFile(ctx, sha, mime)?.let {
            return ImageFiles.canonicalize(it, ImageFiles.sharedFile(ctx, sha, mime))
        }
        val out = ImageFiles.sharedFile(ctx, sha, mime)
        if (!out.exists() || out.length() == 0L) {
            require(!fullPath.isNullOrBlank()) { "Original is still uploading. Try again shortly." }
            val tmp = File.createTempFile("syncshot-", ".download", out.parentFile)
            try {
                tmp.writeBytes(FirebaseRepo.downloadFull(fullPath))
                android.system.Os.rename(tmp.absolutePath, out.absolutePath)
            } finally {
                tmp.delete()
            }
        }
        return out
    }

    fun share(ctx: Context, file: File) {
        val uri = FileProvider.getUriForFile(ctx, "${ctx.packageName}.fileprovider", file)
        val send = Intent(Intent.ACTION_SEND).apply {
            type = ImageFiles.mimeForFile(file)
            putExtra(Intent.EXTRA_STREAM, uri)
            clipData = ClipData.newUri(ctx.contentResolver, file.name, uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        ctx.startActivity(
            Intent.createChooser(send, "Share screenshot").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        )
    }

    /** Delete a screenshot from everywhere: cloud doc + Storage blobs, the local
     *  Room row (so the grid drops it immediately), and any received/cached file
     *  copies. Cloud delete runs first so a failure leaves the local mirror intact
     *  (the tile stays, the caller can report failure). Once the doc is gone the
     *  Firestore listener won't re-add it on the next snapshot. Call off the main
     *  thread. */
    suspend fun deleteEverywhere(ctx: Context, item: ScreenshotEntity) {
        FirebaseRepo.deleteScreenshot(ctx, item)
    }

    fun saveToGallery(ctx: Context, file: File): Boolean {
        val mime = ImageFiles.mimeForFile(file)
        val fname = file.name.ifBlank { "screenshot.${ImageFiles.extensionForMime(mime)}" }
        val resolver = ctx.contentResolver
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val values = ContentValues().apply {
                put(MediaStore.Images.Media.DISPLAY_NAME, fname)
                put(MediaStore.Images.Media.MIME_TYPE, mime)
                put(MediaStore.Images.Media.RELATIVE_PATH, "Pictures/SyncShot")
                put(MediaStore.Images.Media.IS_PENDING, 1)
            }
            val uri = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values)
                ?: return false
            var published = false
            try {
                resolver.openOutputStream(uri)?.use { output -> file.inputStream().use { it.copyTo(output) } } ?: return false
                values.clear()
                values.put(MediaStore.Images.Media.IS_PENDING, 0)
                published = resolver.update(uri, values, null, null) > 0
                published
            } finally {
                if (!published) resolver.delete(uri, null, null)
            }
        } else {
            @Suppress("DEPRECATION")
            val pics = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_PICTURES)
            val dir = File(pics, "SyncShot").apply { mkdirs() }
            val dest = File(dir, fname)
            file.copyTo(dest, overwrite = true)
            android.media.MediaScannerConnection.scanFile(ctx, arrayOf(dest.path), arrayOf(mime), null)
            true
        }
    }
}
