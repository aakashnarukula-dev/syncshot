package com.app.syncshot.update

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.work.*
import com.app.syncshot.BuildConfig
import com.app.syncshot.SsxApp
import com.app.syncshot.MainActivity
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.io.File
import java.util.concurrent.TimeUnit

internal sealed interface UpdateState {
    data object Idle : UpdateState
    data object Checking : UpdateState
    data object Current : UpdateState
    data class Downloading(val name: String, val percent: Int) : UpdateState
    data class Ready(val release: UpdateRelease) : UpdateState
    data class Installing(val release: UpdateRelease) : UpdateState
    data class Error(val message: String) : UpdateState
}

internal class AppUpdates(private val app: Context) {
    private val prefs = app.getSharedPreferences("app-updates", Context.MODE_PRIVATE)
    private val directory = File(app.cacheDir, "app-updates")
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val lock = Mutex()
    private val ui = MutableStateFlow<UpdateState>(UpdateState.Idle)
    val state = ui.asStateFlow()
    private val installer get() = app.packageManager.packageInstaller
    private var foregroundChecks: Job? = null
    private var waitingForPermission = false
    private var lastCheck = 0L
    private var restored = false

    private fun savedRelease() = prefs.getString("manifest", null)?.let {
        runCatching { UpdateRelease.parse(it) }.getOrNull()?.takeIf { release -> release.code > BuildConfig.VERSION_CODE }
    }

    private fun restore() {
        if (restored) return
        restored = true
        val release = savedRelease()
        // A fresh process cannot display the original confirmation Intent. Let the user retry.
        val id = prefs.getInt("session", -1)
        if (id >= 0) runCatching { installer.abandonSession(id) }
        prefs.edit().remove("session").apply()
        directory.listFiles()?.filter { release == null || it.name != "${release.sha256}.apk" }?.forEach { it.delete() }
        if (release != null && File(directory, "${release.sha256}.apk").isFile) ui.value = UpdateState.Ready(release)
    }

    private var activityRef = java.lang.ref.WeakReference<Activity>(null)
    private var pendingConfirmation: Intent? = null

    fun pause(activity: Activity) {
        if (activityRef.get() === activity) {
            activityRef.clear()
            foregroundChecks?.cancel()
        }
    }

    fun resume(activity: Activity) {
        activityRef = java.lang.ref.WeakReference(activity)
        foregroundChecks?.cancel()
        foregroundChecks = scope.launch {
            while (isActive) {
                delay(5 * 60_000L)
                refresh()
            }
        }
        pendingConfirmation?.let {
            pendingConfirmation = null
            activity.startActivity(it)
            return
        }
        if (waitingForPermission) {
            waitingForPermission = false
            if (app.packageManager.canRequestPackageInstalls()) { install(activity); return }
        }
        scope.launch { refresh() }
    }

    fun check() { scope.launch { refresh(manual = true) } }

    suspend fun refresh(manual: Boolean = false): Boolean = lock.withLock {
        withContext(Dispatchers.IO) {
            restore()
            if (ui.value is UpdateState.Installing) return@withContext true
            val now = android.os.SystemClock.elapsedRealtime()
            if (!manual && lastCheck != 0L && now - lastCheck < 60_000) return@withContext true
            lastCheck = now
            val previous = ui.value
            if (manual && previous !is UpdateState.Ready) ui.value = UpdateState.Checking
            var newer: UpdateRelease? = null
            try {
                val json = readReleaseAsset(FEED) { input, _ -> readManifestText(input) }
                val release = UpdateRelease.parse(json)
                if (release.code <= BuildConfig.VERSION_CODE) {
                    ui.value = if (manual) UpdateState.Current else UpdateState.Idle
                } else {
                    // Keep a ready Install button stable while polling the same release.
                    if (previous is UpdateState.Ready && previous.release == release &&
                        File(directory, "${release.sha256}.apk").isFile) return@withContext true
                    newer = release
                    ui.value = UpdateState.Downloading(release.name, -1)
                    downloadRelease(release, directory) { ui.value = UpdateState.Downloading(release.name, it) }
                    prefs.edit().putString("manifest", json).apply()
                    ui.value = UpdateState.Ready(release)
                    withContext(Dispatchers.Main.immediate) { notifyIfBackground(release) }
                }
                true
            } catch (cancelled: CancellationException) {
                ui.value = previous
                throw cancelled
            } catch (_: Exception) {
                ui.value = when {
                    previous is UpdateState.Ready -> previous
                    newer != null -> UpdateState.Error("Update download failed. Check connection or storage and retry.")
                    manual -> UpdateState.Error("Couldn’t check for updates. Try again.")
                    else -> previous
                }
                false
            }
        }
    }

    @Suppress("MissingPermission")
    private fun notifyIfBackground(release: UpdateRelease) {
        if (activityRef.get() != null || prefs.getLong("notified", 0) == release.code) return
        val manager = NotificationManagerCompat.from(app)
        if (!manager.areNotificationsEnabled()) return
        val channel = "app-updates"
        manager.createNotificationChannel(NotificationChannel(channel, "App updates", NotificationManager.IMPORTANCE_DEFAULT))
        val open = PendingIntent.getActivity(app, 0, Intent(app, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE)
        val notice = NotificationCompat.Builder(app, channel)
            .setSmallIcon(android.R.drawable.stat_sys_download_done)
            .setContentTitle("SyncShot ${release.name} is ready")
            .setContentText("Open SyncShot to install the update.").setAutoCancel(true).setContentIntent(open).build()
        manager.notify(32014, notice)
        prefs.edit().putLong("notified", release.code).apply()
    }

    fun install(activity: Activity) {
        val ready = ui.value as? UpdateState.Ready ?: return
        if (!app.packageManager.canRequestPackageInstalls()) {
            waitingForPermission = true
            try {
                activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${app.packageName}")))
            } catch (_: android.content.ActivityNotFoundException) {
                waitingForPermission = false
                ui.value = UpdateState.Error("Enable Install unknown apps for SyncShot in Android Settings, then retry.")
            }
            return
        }
        scope.launch {
            lock.withLock {
                if (ui.value != ready) return@withLock
                ui.value = UpdateState.Installing(ready.release)
                try {
                    withContext(Dispatchers.IO) {
                        val file = File(directory, "${ready.release.sha256}.apk")
                        verifyArchive(app, file, ready.release)
                        commit(file)
                    }
                } catch (cancelled: CancellationException) { throw cancelled }
                catch (_: Exception) { ui.value = UpdateState.Error("Couldn’t verify or install this update. Retry to check the release again.") }
            }
        }
    }

    private fun commit(file: File) {
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
        params.setAppPackageName(app.packageName)
        params.setSize(file.length())
        if (Build.VERSION.SDK_INT >= 31) params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
        val id = installer.createSession(params)
        try {
            installer.openSession(id).use { session ->
                session.openWrite("base.apk", 0, file.length()).use { out ->
                    file.inputStream().use { it.copyTo(out) }
                    session.fsync(out)
                }
                val mutable = if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0
                val status = PendingIntent.getBroadcast(app, id, Intent(app, UpdateStatusReceiver::class.java),
                    PendingIntent.FLAG_UPDATE_CURRENT or mutable)
                check(prefs.edit().putInt("session", id).commit())
                session.commit(status.intentSender)
            }
        } catch (e: Exception) {
            runCatching { installer.abandonSession(id) }
            prefs.edit().remove("session").apply()
            throw e
        }
    }

    fun status(intent: Intent) {
        if (intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -2) != prefs.getInt("session", -1)) return
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            @Suppress("DEPRECATION")
            val confirm = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)
            if (confirm != null) {
                val activity = activityRef.get()
                if (activity == null) { pendingConfirmation = confirm; return }
                if (runCatching { activity.startActivity(confirm) }.isSuccess) return
            }
        }
        prefs.edit().remove("session").apply()
        ui.value = when (status) {
            PackageInstaller.STATUS_SUCCESS -> UpdateState.Idle
            PackageInstaller.STATUS_FAILURE_ABORTED -> savedRelease()?.let(UpdateState::Ready) ?: UpdateState.Idle
            PackageInstaller.STATUS_FAILURE_STORAGE -> UpdateState.Error("Free some storage, then retry the update.")
            else -> UpdateState.Error("Android couldn’t complete the install. Retry to install again.")
        }
    }

    fun schedule() {
        val request = PeriodicWorkRequestBuilder<UpdateWorker>(1, TimeUnit.HOURS)
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()).build()
        WorkManager.getInstance(app).enqueueUniquePeriodicWork("syncshot-app-updates", ExistingPeriodicWorkPolicy.KEEP, request)
    }
}

class UpdateStatusReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) { (context.applicationContext as SsxApp).updates.status(intent) }
}

class UpdateWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork() = if ((applicationContext as SsxApp).updates.refresh()) Result.success() else Result.retry()
}
