package com.app.syncshot.sync

import android.content.Context
import android.provider.MediaStore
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
            val slot = inputData.getInt("slot", -1)
            // Arm the next trigger before scanning so changes during the scan
            // aren't lost. Alternate names to avoid replacing our running job.
            if (slot >= 0) arm(ctx, owner, 1 - slot).await()
            else arm(ctx, owner, 0).await()
            MediaInbox.scan(ctx, owner) { uri ->
                UploadWorker.enqueue(ctx, uri, owner, immediate = true).await()
            }
            Result.success()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            Result.retry()
        }
    }

    companion object {
        private fun arm(ctx: Context, owner: String, slot: Int): Operation {
            val constraints = Constraints.Builder()
                .addContentUriTrigger(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, true)
                .apply {
                    if (android.os.Build.VERSION.SDK_INT >= 30) {
                        for (volume in MediaStore.getExternalVolumeNames(ctx)) {
                            addContentUriTrigger(MediaStore.Images.Media.getContentUri(volume), true)
                        }
                    }
                }
                .setTriggerContentUpdateDelay(250, TimeUnit.MILLISECONDS)
                .setTriggerContentMaxDelay(1000, TimeUnit.MILLISECONDS)
                .build()
            val request = OneTimeWorkRequestBuilder<MediaChangeWorker>()
                .setConstraints(constraints)
                .setInputData(workDataOf("owner" to owner, "slot" to slot))
                .addTag("media:$owner").build()
            return WorkManager.getInstance(ctx).enqueueUniqueWork("media:$owner:$slot", ExistingWorkPolicy.KEEP, request)
        }

        fun watch(ctx: Context, owner: String) {
            arm(ctx, owner, 0)
            val periodic = PeriodicWorkRequestBuilder<MediaChangeWorker>(15, TimeUnit.MINUTES)
                .setInputData(workDataOf("owner" to owner)).addTag("media:$owner").build()
            WorkManager.getInstance(ctx).enqueueUniquePeriodicWork("media:$owner:repair", ExistingPeriodicWorkPolicy.KEEP, periodic)
        }

        fun stop(ctx: Context, owner: String) {
            WorkManager.getInstance(ctx).cancelAllWorkByTag("media:$owner")
        }
    }
}
