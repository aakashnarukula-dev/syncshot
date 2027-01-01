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
import com.app.syncshot.R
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
    data class Available(val release: UpdateRelease) : UpdateState
    data class Downloading(val release: UpdateRelease, val percent: Int) : UpdateState
    data class Installing(val release: UpdateRelease) : UpdateState
    data class Confirming(val release: UpdateRelease) : UpdateState
    data class Error(val message: String, val release: UpdateRelease? = null) : UpdateState
}

internal fun installResult(release: UpdateRelease, status: Int): UpdateState = when (status) {
    PackageInstaller.STATUS_SUCCESS -> UpdateState.Idle
    PackageInstaller.STATUS_FAILURE_ABORTED -> UpdateState.Error("Installation cancelled.", release)
    PackageInstaller.STATUS_FAILURE_STORAGE -> UpdateState.Error("Free some storage, then retry the update.", release)
    else -> UpdateState.Error("Android couldn’t complete the update.", release)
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
    private var permissionRelease: UpdateRelease? = null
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
        if (release != null) ui.value = UpdateState.Available(release)
    }

    private var activityRef = java.lang.ref.WeakReference<Activity>(null)
    private var pendingConfirmation: Intent? = null
    private var confirmationPresented = false
    private var tappedVersion = 0L

    fun acceptTap(intent: Intent?) {
        if (intent?.action != "com.app.syncshot.OPEN_UPDATE") return
        val ticket = intent.getStringExtra("updateTicket") ?: return
        if (ticket != prefs.getString("tap", null)) return
        val code = prefs.getLong("notified", 0)
        if (code > BuildConfig.VERSION_CODE) tappedVersion = code
        if (activityRef.get() != null) startTappedUpdate()
    }

    private fun startTappedUpdate(): Boolean {
        val code = tappedVersion
        if (code == 0L) return false
        tappedVersion = 0
        prefs.edit().remove("tap").apply()
        scope.launch {
            if (refresh(manual = true, announcedVersion = code)
                && (ui.value as? UpdateState.Available)?.release?.code == code) {
                val foreground = activityRef.get()
                if (foreground != null) install(foreground) else tappedVersion = code
            }
        }
        return true
    }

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
        if (pendingConfirmation != null && !confirmationPresented) { confirmInstall(activity); return }
        permissionRelease?.let { release ->
            permissionRelease = null
            if (savedRelease() == release && app.packageManager.canRequestPackageInstalls()) {
                install(activity)
                return
            }
        }
        if (!startTappedUpdate()) scope.launch { refresh() }
    }

    fun check() { scope.launch { refresh(manual = true) } }

    suspend fun refresh(manual: Boolean = false, announcedVersion: Long = 0): Boolean = lock.withLock {
        withContext(Dispatchers.IO) {
            restore()
            if (ui.value is UpdateState.Installing || ui.value is UpdateState.Confirming) return@withContext true
            val now = android.os.SystemClock.elapsedRealtime()
            if (!manual && announcedVersion == 0L && lastCheck != 0L && now - lastCheck < 60_000) return@withContext true
            lastCheck = now
            val previous = ui.value
            if (manual && previous !is UpdateState.Available) ui.value = UpdateState.Checking
            try {
                val json = readReleaseAsset(FEED) { input, _ -> readManifestText(input) }
                val release = UpdateRelease.parse(json)
                // A push only wakes the checker. Wait for the matching live feed before showing an offer.
                if (release.code < announcedVersion) return@withContext false
                if (release.code <= BuildConfig.VERSION_CODE) {
                    prefs.edit().remove("manifest").apply()
                    ui.value = if (manual) UpdateState.Current else UpdateState.Idle
                } else {
                    prefs.edit().putString("manifest", json).apply()
                    ui.value = if (!manual && previous is UpdateState.Error && previous.release == release) {
                        previous
                    } else UpdateState.Available(release)
                    withContext(Dispatchers.Main.immediate) { notifyIfBackground(release) }
                }
                true
            } catch (cancelled: CancellationException) {
                ui.value = previous
                throw cancelled
            } catch (_: Exception) {
                lastCheck = 0L
                ui.value = when {
                    previous is UpdateState.Available || previous is UpdateState.Error -> previous
                    manual -> UpdateState.Error("Couldn’t check for updates. Try again.")
                    else -> previous
                }
                false
            }
        }
    }

    @Suppress("MissingPermission")
    private fun notifyIfBackground(release: UpdateRelease) {
        if (prefs.getLong("notified", 0) >= release.code) return
        val manager = NotificationManagerCompat.from(app)
        if (!manager.areNotificationsEnabled()) return
        val channel = "app-updates"
        manager.createNotificationChannel(NotificationChannel(channel, "App updates", NotificationManager.IMPORTANCE_DEFAULT))
        if (app.getSystemService(NotificationManager::class.java).getNotificationChannel(channel)
                ?.importance == NotificationManager.IMPORTANCE_NONE) return
        val ticket = java.util.UUID.randomUUID().toString()
        val open = PendingIntent.getActivity(app, 32014, Intent(app, MainActivity::class.java)
            .setAction("com.app.syncshot.OPEN_UPDATE")
            .putExtra("updateTicket", ticket)
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val notice = NotificationCompat.Builder(app, channel)
            .setSmallIcon(R.drawable.ic_stat_frame)
            .setContentTitle("SyncShot ${release.name} is available")
            .setContentText(release.notes.ifBlank { "Tap to download the update." })
            .setAutoCancel(true).setContentIntent(open)
        if (release.notes.isNotBlank()) notice.setStyle(NotificationCompat.BigTextStyle().bigText(release.notes))
        manager.notify(32014, notice.build())
        prefs.edit().putLong("notified", release.code).putString("tap", ticket).apply()
    }

    fun install(activity: Activity) {
        val offered = ui.value
        val release = when (offered) {
            is UpdateState.Available -> offered.release
            is UpdateState.Error -> offered.release ?: return
            else -> return
        }
        if (permissionRelease != null) return
        if (!app.packageManager.canRequestPackageInstalls()) {
            permissionRelease = release
            try {
                activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${app.packageName}")))
            } catch (_: Exception) {
                permissionRelease = null
                ui.value = UpdateState.Error("Allow SyncShot to install updates in Android Settings, then retry.", release)
            }
            return
        }
        scope.launch {
            lock.withLock {
                if (ui.value != offered) return@withLock
                ui.value = UpdateState.Downloading(release, -1)
                val file = try {
                    withContext(Dispatchers.IO) {
                        downloadRelease(release, directory) { ui.value = UpdateState.Downloading(release, it) }
                    }
                } catch (cancelled: CancellationException) {
                    ui.value = offered
                    throw cancelled
                } catch (_: Exception) {
                    ui.value = UpdateState.Error("Couldn’t download the update. Check your connection and available storage.", release)
                    return@withLock
                }
                try {
                    withContext(Dispatchers.IO) { verifyArchive(app, file, release) }
                } catch (cancelled: CancellationException) {
                    ui.value = offered
                    throw cancelled
                } catch (_: Exception) {
                    withContext(Dispatchers.IO) { file.delete() }
                    ui.value = UpdateState.Error("Android couldn’t verify this update. Check for a new release.")
                    return@withLock
                }
                ui.value = UpdateState.Installing(release)
                try {
                    withContext(Dispatchers.IO) { commit(file) }
                } catch (cancelled: CancellationException) {
                    ui.value = offered
                    throw cancelled
                } catch (_: Exception) {
                    ui.value = UpdateState.Error("Couldn’t start Android’s installer.", release)
                }
            }
        }
    }

    private fun commit(file: File) {
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
        params.setAppPackageName(app.packageName)
        params.setSize(file.length())
        if (Build.VERSION.SDK_INT >= 31) params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_REQUIRED)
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

    fun confirmInstall(activity: Activity) {
        val confirm = pendingConfirmation ?: return
        if (runCatching { activity.startActivity(confirm) }.isSuccess) {
            confirmationPresented = true
        } else {
            val release = (ui.value as? UpdateState.Confirming)?.release ?: return
            val id = prefs.getInt("session", -1)
            pendingConfirmation = null
            prefs.edit().remove("session").apply()
            if (id >= 0) runCatching { installer.abandonSession(id) }
            ui.value = UpdateState.Error("Couldn’t open Android’s confirmation dialog.", release)
        }
    }

    fun status(intent: Intent) {
        val id = intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1)
        if (id < 0 || id != prefs.getInt("session", -1)) return
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        if (status == PackageInstaller.STATUS_SUCCESS) {
            pendingConfirmation = null
            prefs.edit().remove("session").apply()
            ui.value = UpdateState.Idle
            if (androidx.core.app.NotificationManagerCompat.from(app).areNotificationsEnabled()) {
                app.packageManager.getLaunchIntentForPackage(app.packageName)?.let { launch ->
                    val open = android.app.PendingIntent.getActivity(app, 32014, launch, android.app.PendingIntent.FLAG_IMMUTABLE)
                    val notice = androidx.core.app.NotificationCompat.Builder(app, "app-updates")
                        .setSmallIcon(R.drawable.ic_stat_frame)
                        .setContentTitle("SyncShot updated")
                        .setContentIntent(open)
                        .addAction(0, "Open", open)
                        .setAutoCancel(true)
                        .build()
                    try {
                        androidx.core.app.NotificationManagerCompat.from(app).notify(32014, notice)
                    } catch (_: SecurityException) {
                        // Notification permission can change while installing.
                    }
                }
            }
            return
        }
        val release = savedRelease() ?: return
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            @Suppress("DEPRECATION")
            val confirm = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)
            if (confirm != null) {
                pendingConfirmation = confirm
                confirmationPresented = false
                ui.value = UpdateState.Confirming(release)
                activityRef.get()?.let(::confirmInstall)
                return
            }
            runCatching { installer.abandonSession(id) }
        }
        pendingConfirmation = null
        prefs.edit().remove("session").apply()
        ui.value = installResult(release, status)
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
    override suspend fun doWork(): Result {
        val version = inputData.getLong("announcedVersion", 0)
        if (version in 1..BuildConfig.VERSION_CODE.toLong()) return Result.success()
        val refreshed = (applicationContext as SsxApp).updates.refresh(announcedVersion = version)
        return if (refreshed) Result.success() else Result.retry()
    }
}
