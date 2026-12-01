package com.app.syncshot.sync

import android.content.Context
import com.app.syncshot.data.ImageFiles
import com.app.syncshot.data.FirebaseRepo
import com.app.syncshot.data.ScreenshotDoc
import kotlinx.coroutines.CancellationException

/** Prefetches originals for the gallery and image actions. */
object Receiver {
    suspend fun receive(ctx: Context, doc: ScreenshotDoc, owner: String): Boolean {
        if (FirebaseRepo.uid != owner) return false
        val path = doc.fullPath ?: return false
        if (ImageFiles.findReceivedFile(ctx, doc.sha256, doc.mime) != null) return true
        return try {
            val bytes = FirebaseRepo.downloadFull(path)
            if (FirebaseRepo.uid != owner) return false
            if (bytes.isEmpty()) return false
            ImageFiles.cacheReceived(ctx, doc.sha256, doc.mime, bytes)
            true
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            false
        }
    }
}
