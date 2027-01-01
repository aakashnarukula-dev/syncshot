package com.app.syncshot.data

import kotlinx.coroutines.async
import kotlinx.coroutines.supervisorScope
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** All publish entry points share this coordinator. A retry must keep the same
 * identity even if the process dies before the first Firestore write succeeds. */
class ScreenshotUploads {
    data class Existing(val id: String, val complete: Boolean)
    private val locks = Array(32) { Mutex() }

    suspend fun publish(
        uid: String,
        sha: String,
        lookup: suspend () -> List<Existing>?,
        isDeleted: () -> Boolean = { false },
        upload: suspend (String) -> Unit,
    ): String? = withImage(uid, sha) {
        if (isDeleted()) return@withImage null
        // Recovery can decline when the server row was deleted or edited.
        val existing = (lookup() ?: return@withImage null).sortedWith(
            compareByDescending<Existing> { it.complete }.thenBy { it.id },
        ).firstOrNull()
        val id = existing?.id ?: "sha256-$sha"
        // A thumbnail-only document is unfinished work, not a successful upload.
        if (existing?.complete != true) upload(id)
        id
    }
    /** Announce a readable preview while the durable upload is still running.
     * If a transfer fails, keep the same document for its queued retry. */
    internal suspend fun publishStages(
        inlinePreview: Boolean,
        announcePreview: (suspend () -> Unit)?,
        uploadThumbnail: suspend () -> Unit,
        uploadOriginal: suspend () -> Unit,
        finish: suspend () -> Unit,
    ) = supervisorScope {
        val thumbnail = async { uploadThumbnail() }
        val original = async { uploadOriginal() }
        try {
            if (announcePreview != null) {
                if (!inlinePreview) thumbnail.await()
                announcePreview()
            }
            original.await()
            thumbnail.await()
            finish()
        } finally {
            original.cancel()
            thumbnail.cancel()
        }
    }

    suspend fun <T> withImage(uid: String, sha: String, operation: suspend () -> T): T =
        locks[("$uid/$sha".hashCode() and Int.MAX_VALUE) % locks.size].withLock { operation() }
}
