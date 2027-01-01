package com.app.syncshot.sync

import android.content.Context
import android.net.Uri
import android.provider.MediaStore
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import androidx.work.*
import com.app.syncshot.data.FirebaseRepo
import com.app.syncshot.data.ImageAccess
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** Android can wake this one-shot job on a MediaStore change even when the
 * service process has gone away. A periodic scan covers lost OS notifications. */
class MediaChangeWorker(ctx: Context, params: WorkerParameters) : CoroutineWorker(ctx, params) {
    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        val ctx = applicationContext
        val owner = inputData.getString("owner") ?: return@withContext Result.failure()
        if (owner != FirebaseRepo.uid || !ImageAccess.full(ctx)) return@withContext Result.success()
        try {
            ensureArmed(ctx, owner)
            MediaInbox.scan(ctx, owner) { uri ->
                if (!SyncService.deliverWhileRunning(uri, owner)) {
                    UploadWorker.enqueue(ctx, uri, owner, immediate = true).await()
                }
            }
            Result.success()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            Result.retry()
        }
    }

    companion object {
        private val armLock = Mutex()

        internal fun imageCollections(ctx: Context): Set<Uri> = buildSet {
            add(MediaStore.Images.Media.EXTERNAL_CONTENT_URI)
            if (android.os.Build.VERSION.SDK_INT >= 30) {
                for (volume in MediaStore.getExternalVolumeNames(ctx)) {
                    add(MediaStore.Images.Media.getContentUri(volume))
                }
            }
        }

        // A triggered job is RUNNING and cannot watch the next write. Two
        // alternating KEEP jobs can both be running and suppress each other's
        // replacements. Serialize the check through the enqueue DB commit.
        internal suspend fun ensureArmed(ctx: Context, owner: String) = armLock.withLock {
            val wm = WorkManager.getInstance(ctx)
            val tag = "media-trigger:$owner"
            if (wm.getWorkInfosByTagFlow(tag).first().any { it.state == WorkInfo.State.ENQUEUED }) {
                return@withLock
            }
            val constraints = Constraints.Builder()
                .apply { imageCollections(ctx).forEach { addContentUriTrigger(it, true) } }
                .setTriggerContentUpdateDelay(250, TimeUnit.MILLISECONDS)
                .setTriggerContentMaxDelay(1000, TimeUnit.MILLISECONDS)
                .build()
            val request = OneTimeWorkRequestBuilder<MediaChangeWorker>()
                .setConstraints(constraints)
                .setInputData(workDataOf("owner" to owner))
                .addTag("media:$owner").addTag(tag).build()
            wm.enqueue(request).await()
        }

        fun watch(ctx: Context, owner: String) {
            // A repair job can run even when Android denies foreground startup.
            val wm = WorkManager.getInstance(ctx)
            val initial = OneTimeWorkRequestBuilder<MediaChangeWorker>()
                .setInputData(workDataOf("owner" to owner)).addTag("media:$owner").build()
            wm.enqueueUniqueWork("media:$owner:start", ExistingWorkPolicy.KEEP, initial)
            val periodic = PeriodicWorkRequestBuilder<MediaChangeWorker>(15, TimeUnit.MINUTES)
                .setInputData(workDataOf("owner" to owner)).addTag("media:$owner").build()
            wm.enqueueUniquePeriodicWork("media:$owner:repair", ExistingPeriodicWorkPolicy.KEEP, periodic)
        }

        fun stop(ctx: Context, owner: String) {
            WorkManager.getInstance(ctx).cancelAllWorkByTag("media:$owner")
        }
    }
}
