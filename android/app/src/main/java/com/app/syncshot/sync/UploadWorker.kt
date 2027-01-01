package com.app.syncshot.sync

import android.content.Context
import android.net.Uri
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import androidx.work.await
import com.app.syncshot.data.ImageFiles
import com.app.syncshot.data.ImageAccess
import com.app.syncshot.data.IncompleteScreenshotException
import com.app.syncshot.data.FirebaseRepo
import com.app.syncshot.data.Prefs
import com.app.syncshot.data.ScreenshotDoc
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** Offline-safe screenshot publish: stages the captured image on disk and hands it
 *  to FirebaseRepo (sha256 dedupe -> thumb -> full). Retries on failure. */
class UploadWorker(ctx: Context, params: WorkerParameters) : CoroutineWorker(ctx, params) {
    override suspend fun doWork(): Result {
        val owner = inputData.getString("uid") ?: return Result.failure()
        if (FirebaseRepo.uid != owner) return Result.failure()
        val recoveryId = inputData.getString("recoveryId")
        if (recoveryId == null && !ImageAccess.full(applicationContext)) return Result.failure()
        return try {
            withContext(Dispatchers.IO) {
                if (recoveryId != null) {
                    val item = FirebaseRepo.getScreenshot(owner, recoveryId)
                    if (item != null && canRecover(applicationContext, item)) {
                        val file = ImageFiles.findReceivedFile(applicationContext, item.sha256, item.mime)
                        if (file != null) {
                            FirebaseRepo.publishScreenshot(applicationContext, file, owner = owner, recovery = item)
                        }
                    }
                    return@withContext
                }
                val uriStr = inputData.getString("uri") ?: throw IllegalArgumentException("Missing screenshot URI")
                val file = ImageFiles.stageUpload(applicationContext, Uri.parse(uriStr))
                try {
                    FirebaseRepo.publishScreenshot(applicationContext, file, owner = owner)
                } finally {
                    file.delete()
                }
            }
            Result.success()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: IllegalArgumentException) {
            Result.failure()
        } catch (_: IncompleteScreenshotException) {
            if (runAttemptCount < 3) Result.retry() else Result.failure()
        } catch (_: java.io.FileNotFoundException) {
            if (runAttemptCount < 3) Result.retry() else Result.failure()
        } catch (_: SecurityException) {
            Result.failure()
        } catch (e: Exception) {
            Result.retry()
        }
    }

    companion object {
        private val contentHash = Regex("[a-f0-9]{64}")

        private fun canRecover(ctx: Context, item: ScreenshotDoc): Boolean =
            item.status == "thumb" && item.deviceId == Prefs(ctx).deviceId &&
                contentHash.matches(item.sha256)

        suspend fun enqueueRecovery(ctx: Context, owner: String, item: ScreenshotDoc) {
            if (item.deviceUid != owner || !canRecover(ctx, item) ||
                ImageFiles.findReceivedFile(ctx, item.sha256, item.mime) == null) return
            val request = OneTimeWorkRequestBuilder<UploadWorker>()
                .addTag("media:$owner")
                .setInputData(workDataOf("recoveryId" to item.id, "uid" to owner))
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 10, TimeUnit.SECONDS)
                .build()
            WorkManager.getInstance(ctx)
                .enqueueUniqueWork("syncshot-upload-recovery-$owner-${item.id}", ExistingWorkPolicy.KEEP, request)
                .await()
        }

        fun enqueue(ctx: Context, uri: Uri, owner: String, immediate: Boolean = false): androidx.work.Operation {
            val req = OneTimeWorkRequestBuilder<UploadWorker>()
                .addTag("media:$owner")
                .setInputData(workDataOf("uri" to uri.toString(), "uid" to owner))
                .setConstraints(
                    Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()
                )
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 10, TimeUnit.SECONDS)
                .setInitialDelay(if (immediate) 0 else 3, TimeUnit.SECONDS)
                .build()
            return WorkManager.getInstance(ctx).enqueueUniqueWork(
                name(owner, uri),
                ExistingWorkPolicy.KEEP,
                req,
            )
        }

        fun complete(ctx: Context, uri: Uri, owner: String) {
            WorkManager.getInstance(ctx).cancelUniqueWork(name(owner, uri))
        }

        private fun name(owner: String, uri: Uri): String = "syncshot-upload-$owner-$uri"
    }
}
