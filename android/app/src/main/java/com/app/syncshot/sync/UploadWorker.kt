package com.app.syncshot.sync

import android.content.Context
import android.net.Uri
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import com.app.syncshot.data.ImageFiles
import com.app.syncshot.data.FirebaseRepo
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException

/** Offline-safe screenshot publish: reads the captured image bytes and hands them
 *  to FirebaseRepo (sha256 dedupe -> thumb -> full). Retries on failure. */
class UploadWorker(ctx: Context, params: WorkerParameters) : CoroutineWorker(ctx, params) {
    override suspend fun doWork(): Result {
        val uriStr = inputData.getString("uri") ?: return Result.failure()
        val owner = inputData.getString("uid") ?: return Result.failure()
        if (FirebaseRepo.uid != owner) return Result.failure()
        return try {
            val bytes = ImageFiles.readUpload(applicationContext, Uri.parse(uriStr))
            FirebaseRepo.publishScreenshot(applicationContext, bytes, owner = owner)
            Result.success()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: IllegalArgumentException) {
            Result.failure()
        } catch (_: java.io.FileNotFoundException) {
            Result.failure()
        } catch (_: SecurityException) {
            Result.failure()
        } catch (e: Exception) {
            Result.retry()
        }
    }

    companion object {
        fun enqueue(ctx: Context, uri: Uri) {
            val owner = FirebaseRepo.uid ?: return
            val req = OneTimeWorkRequestBuilder<UploadWorker>()
                .setInputData(workDataOf("uri" to uri.toString(), "uid" to owner))
                .setConstraints(
                    Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()
                )
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 10, TimeUnit.SECONDS)
                .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
                .build()
            val key = uri.lastPathSegment ?: uri.toString().hashCode().toString()
            WorkManager.getInstance(ctx).enqueueUniqueWork(
                "syncshot-upload-$owner-$key",
                ExistingWorkPolicy.KEEP,
                req,
            )
        }
    }
}
