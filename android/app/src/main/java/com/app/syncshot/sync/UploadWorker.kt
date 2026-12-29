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
import com.app.syncshot.data.ImageFiles
import com.app.syncshot.data.ImageAccess
import com.app.syncshot.data.IncompleteScreenshotException
import com.app.syncshot.data.FirebaseRepo
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** Offline-safe screenshot publish: stages the captured image on disk and hands it
 *  to FirebaseRepo (sha256 dedupe -> thumb -> full). Retries on failure. */
class UploadWorker(ctx: Context, params: WorkerParameters) : CoroutineWorker(ctx, params) {
    override suspend fun doWork(): Result {
        val uriStr = inputData.getString("uri") ?: return Result.failure()
        val owner = inputData.getString("uid") ?: return Result.failure()
        if (FirebaseRepo.uid != owner || !ImageAccess.full(applicationContext)) return Result.failure()
        return try {
            withContext(Dispatchers.IO) {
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
