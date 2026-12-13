package com.app.syncshot.sync

import android.content.Context
import android.os.Build
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkManager
import androidx.work.workDataOf
import com.app.syncshot.BuildConfig
import com.app.syncshot.data.FirebaseRepo
import com.app.syncshot.update.UPDATE_TOPIC
import com.app.syncshot.update.UpdateWorker
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

/** App release pushes refresh the updater. Capture wake messages refresh sync. */
class FcmService : FirebaseMessagingService() {
    override fun onMessageReceived(message: RemoteMessage) {
        if (message.data["type"] == "app_update") {
            val version = announcedUpdateVersion(message.data, BuildConfig.VERSION_CODE) ?: return
            val work = OneTimeWorkRequestBuilder<UpdateWorker>()
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .setInputData(workDataOf("announcedVersion" to version))
            if (Build.VERSION.SDK_INT >= 31 && message.priority == RemoteMessage.PRIORITY_HIGH) {
                work.setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
            }
            WorkManager.getInstance(this).enqueueUniqueWork("syncshot-app-update-$version", ExistingWorkPolicy.KEEP, work.build())
            return
        }
        if (FirebaseRepo.signedIn) SyncService.start(this)
    }

    override fun onNewToken(token: String) {
        if (!FirebaseRepo.signedIn) return
        CoroutineScope(Dispatchers.IO).launch {
            runCatching { FirebaseRepo.updateDevice(applicationContext, mapOf("fcmToken" to token)) }
        }
    }
}

internal fun announcedUpdateVersion(data: Map<String, String>, installedVersion: Int): Long? {
    if (data["type"] != "app_update") return null
    return data["versionCode"]?.toLongOrNull()?.takeIf { it in (installedVersion.toLong() + 1)..Int.MAX_VALUE.toLong() }
}

object Fcm {
    fun subscribeToUpdates() {
        if (!BuildConfig.DEBUG) FirebaseMessaging.getInstance().subscribeToTopic(UPDATE_TOPIC)
    }

    /** Fetch the current token and store it on the member doc (best-effort). */
    fun registerToken(ctx: Context) {
        FirebaseMessaging.getInstance().token.addOnSuccessListener { token ->
            if (token.isNullOrBlank()) return@addOnSuccessListener
            CoroutineScope(Dispatchers.IO).launch {
                runCatching { FirebaseRepo.updateDevice(ctx.applicationContext, mapOf("fcmToken" to token)) }
            }
        }
    }
}
