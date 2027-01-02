package com.app.syncshot.sync

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.database.ContentObserver
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.room.withTransaction
import androidx.work.await
import com.app.syncshot.data.FirebaseRepo
import com.app.syncshot.data.ImageFiles
import com.app.syncshot.data.Prefs
import com.app.syncshot.data.ScreenshotPaging
import com.app.syncshot.data.ScreenshotDoc
import com.app.syncshot.data.db.AppDb
import com.app.syncshot.data.db.ScreenshotEntity
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.retryWhen
import kotlinx.coroutines.launch
import kotlinx.coroutines.isActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.util.Collections
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.supervisorScope
import com.google.firebase.auth.FirebaseAuth

/** One foreground service does both directions:
 *  - observes new phone screenshots -> enqueues UploadWorker (publish to Firebase)
 *  - holds the Firestore screenshots listener -> mirrors docs into Room (instant
 *    grid) and downloads + notify-to-copy for shots from other devices. */
class SyncService : Service() {
    @Volatile private var accessGranted = false
    @Volatile private var observer: ContentObserver? = null
    private val observerLock = Mutex()
    private val scope = CoroutineScope(Dispatchers.IO + SupervisorJob())
    private val mediaChanges = Channel<Unit>(Channel.CONFLATED)
    private val uploadsInFlight = Collections.synchronizedSet(mutableSetOf<Uri>())
    private val processing = Semaphore(3)
    private var serviceOwner: String? = null
    private val authListener = FirebaseAuth.AuthStateListener { auth ->
        if (auth.currentUser?.uid != serviceOwner) stopSelf()
    }
    private val localTransfer by lazy { LocalScreenshotTransfer(applicationContext) }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        serviceOwner = FirebaseRepo.uid
        FirebaseAuth.getInstance().addAuthStateListener(authListener)
        Notifications.ensureChannels(this)
        val notif = Notifications.serviceNotification(this)
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(1, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(1, notif)
        }
        activeService.set(this)
        scope.launch {
            serviceOwner?.let { owner ->
                try {
                    MediaInbox.initialize(this@SyncService, owner)
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    // The regular scan retries when the provider is ready.
                }
            }
            var retry = 1_000L
            while (isActive && serviceOwner != null && FirebaseRepo.uid == serviceOwner) {
                try {
                    accessGranted = com.app.syncshot.data.AccountAccess.check(this@SyncService)
                    break
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    // Boot and OS restarts often precede network connectivity.
                    delay(retry)
                    retry = (retry * 2).coerceAtMost(60_000L)
                }
            }
            if (!accessGranted || !isActive || FirebaseRepo.uid != serviceOwner) { stopSelf(); return@launch }
            serviceOwner?.let(localTransfer::start)
            launch {
                for (change in mediaChanges) {
                    try {
                        val owner = serviceOwner ?: break
                        MediaInbox.scan(this@SyncService, owner) { uri ->
                            if (!uploadImmediately(uri, owner)) {
                                UploadWorker.enqueue(this@SyncService, uri, owner, immediate = true).await()
                            }
                        }
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (_: Exception) {
                        // Keep observing after provider failures. Cursor is unchanged.
                        delay(1500)
                        mediaChanges.trySend(Unit)
                    }
                }
            }
            startMirror()
            startScreenshotObserverIfPermitted()
        }
    }

    private fun startMirror() {
        scope.launch {
            if (!FirebaseRepo.signedIn) { stopSelf(); return@launch }
            Fcm.registerToken(this@SyncService)
            val owner = serviceOwner ?: return@launch
            watchOwnRevocation(owner)
            val db = AppDb.get(this@SyncService)
            val dao = db.screenshots()
            // Keep the last gallery during reconnect. Page results below reconcile
            // only this owner's rows after an authoritative server response.
            com.app.syncshot.data.PreviewRepair.removeMissing(this@SyncService)
            ScreenshotPaging.reset()
            // All devices share one auth uid — our own docs are identified by
            // the per-install deviceId, not the uid.
            val prefs = Prefs(this@SyncService)
            val myDeviceId = prefs.deviceId
            // Skip the initial library on launch. Prefetch new originals as they arrive.
            val incomingPages = Channel<List<ScreenshotDoc>>(Channel.CONFLATED)
            val recoveryJobs = mutableSetOf<String>()
            var incomingCutoff: Long? = null
            var initialIds = emptySet<String>()
            launch {
                val cached = mutableSetOf<String>()
                for (docs in incomingPages) {
                    if (FirebaseRepo.uid != owner) break
                    for (doc in docs) {
                        if (doc.id !in cached && Receiver.receive(this@SyncService, doc, owner)) {
                            cached.add(doc.id)
                        }
                    }
                    cached.retainAll(docs.mapTo(mutableSetOf()) { it.id })
                }
            }
            var appliedDocs = emptyMap<String, ScreenshotDoc>()
            var pinnedDocs = emptyMap<String, ScreenshotDoc>()
            val mirrorLock = Mutex()
            var authoritative = false
            var oldestInWindow: Long? = null
            var appliedLimit = 0L
            // Keep pins beyond the current gallery page in Room. A vanished
            // pin can still be an ordinary screenshot, so resolve it by ID.
            launch {
                FirebaseRepo.pinnedScreenshotSnapshots(owner).retryWhen { _, _ ->
                    delay(5_000)
                    FirebaseRepo.uid == owner
                }.collect { pins ->
                    if (FirebaseRepo.uid != owner) return@collect
                    val ids = pins.mapTo(mutableSetOf()) { it.id }
                    val removed = mirrorLock.withLock {
                        val changed = pins.filter { it.id !in appliedDocs && pinnedDocs[it.id] != it }
                        if (changed.isNotEmpty()) dao.upsertAll(changed.map(ScreenshotEntity::of))
                        pinnedDocs = pins.associateBy { it.id }
                        dao.pinnedIds(owner).filter { it !in ids && it !in appliedDocs }
                    }
                    for (id in removed) {
                        try {
                            val screenshot = FirebaseRepo.getScreenshot(owner, id)
                            mirrorLock.withLock {
                                if (FirebaseRepo.uid != owner || id in appliedDocs) return@withLock
                                if (screenshot == null) dao.deleteMissingPin(owner, id)
                                else dao.upsertAll(listOf(ScreenshotEntity.of(screenshot)))
                            }
                        } catch (error: com.google.firebase.firestore.FirebaseFirestoreException) {
                            android.util.Log.w("SyncShot", "Could not refresh a former pin", error)
                        }
                    }
                }
            }
            // Paging and manual refresh share one listener and one reconciliation path.
            ScreenshotPaging.request.collectLatest { request ->
                val limit = request.limit
                FirebaseRepo.screenshotSnapshots(owner, limit).retryWhen { _, _ ->
                    delay(5_000)
                    FirebaseRepo.uid == owner
                }.collect { page ->
                    if (FirebaseRepo.uid != owner) return@collect
                    val docs = page.docs
                    val current = docs.associateBy { it.id }
                    mirrorLock.withLock {
                        val changed = docs.filter { appliedDocs[it.id] != it }
                        val oldest = docs.minOfOrNull { it.createdAt }
                        val canReconcile = page.authoritative && current.size == page.serverCount
                        val needsReconcile = canReconcile &&
                            (!authoritative || appliedLimit != limit || current.keys != appliedDocs.keys || oldest != oldestInWindow)
                        val boundary = oldest?.takeIf { page.hasMore(limit) }
                        // A pin can move outside Recent while its own listener's data stays unchanged.
                        val retainedPins = if (needsReconcile && boundary != null) {
                            pinnedDocs.values.filter { pin ->
                                pin.id !in current && pin.createdAt <= boundary &&
                                    appliedDocs[pin.id]?.let { !authoritative || it.pinned } == true
                            }
                        } else emptyList()
                        if (changed.isNotEmpty() || retainedPins.isNotEmpty() || needsReconcile) {
                            db.withTransaction {
                                if (changed.isNotEmpty()) {
                                    dao.upsertAll(changed.map(ScreenshotEntity::of))
                                    changed.filter { it.status == "full" }.forEach {
                                        dao.removeLocalDuplicates(owner, it.sha256, it.id)
                                    }
                                }
                                if (retainedPins.isNotEmpty()) dao.upsertAll(retainedPins.map(ScreenshotEntity::of))
                                if (needsReconcile) {
                                    if (oldest == null) {
                                        dao.clearSynced(owner)
                                    } else {
                                        // Millisecond timestamps can tie across the paging boundary.
                                        val stale = dao.syncedIds(owner, boundary).filterNot(current::containsKey)
                                        for (batch in stale.chunked(500)) dao.removeSynced(owner, batch)
                                    }
                                }
                            }
                        }
                        appliedDocs = current
                        authoritative = canReconcile
                        oldestInWindow = oldest
                        appliedLimit = limit
                    }
                    if (!page.authoritative) return@collect
                    ScreenshotPaging.pageApplied(request, page.hasMore(limit))
                    val unfinished = docs.filter { it.deviceId == myDeviceId && it.status == "thumb" }
                    recoveryJobs.retainAll(unfinished.mapTo(mutableSetOf()) { it.id })
                    for (item in unfinished) {
                        if (item.id !in recoveryJobs) {
                            try {
                                UploadWorker.enqueueRecovery(this@SyncService, owner, item)
                                recoveryJobs.add(item.id)
                            } catch (cancelled: CancellationException) {
                                throw cancelled
                            } catch (error: Exception) {
                                android.util.Log.w("SyncShot", "Could not schedule screenshot recovery", error)
                            }
                        }
                    }
                    val baseline = incomingCutoff
                    if (baseline == null) {
                        incomingCutoff = docs.maxOfOrNull { it.createdAt } ?: 0L
                        initialIds = docs.mapTo(mutableSetOf()) { it.id }
                        return@collect
                    }
                    // Full-image fetches must never hold up the realtime gallery.
                    // Retry incomplete downloads on the next page without skipping
                    // another image that has the same server timestamp.
                    incomingPages.trySend(docs.filter {
                        it.id !in initialIds && it.deviceId != myDeviceId && it.status == "full" && it.createdAt >= baseline
                    }.sortedBy { it.createdAt })
                }
            }
        }
    }

    /** Remote per-device logout: if another device marks this device's doc revoked,
     *  sign out locally and stop syncing. MainActivity's auth listener then routes
     *  back to sign-in. */
    private fun watchOwnRevocation(owner: String) {
        scope.launch {
            val myDeviceId = Prefs(this@SyncService).deviceId
            FirebaseRepo.deviceRevokedFlow(owner, myDeviceId).collectLatest { revoked ->
                if (revoked && FirebaseRepo.uid == owner) {
                    runCatching { AppDb.get(this@SyncService).clearAllTables() }
                    runCatching { FirebaseRepo.signOutLocal(this@SyncService) }
                    stopSelf()
                }
            }
        }
    }

    private fun registerObserver() {
        val obs = object : ContentObserver(Handler(Looper.getMainLooper())) {
            override fun onChange(selfChange: Boolean, uri: Uri?) {
                mediaChanges.trySend(Unit)
            }
        }
        try {
            MediaChangeWorker.imageCollections(this).forEach {
                contentResolver.registerContentObserver(it, true, obs)
            }
            observer = obs
        } catch (failure: Exception) {
            runCatching { contentResolver.unregisterContentObserver(obs) }
            throw failure
        }
    }

    /** The user may decline photo access (remote syncing should still work), or
     * grant it after this foreground service has started. Never query MediaStore
     * without the runtime grant, and make a later start command attach exactly
     * one observer. */
    private suspend fun startScreenshotObserverIfPermitted() = observerLock.withLock {
        val owner = serviceOwner ?: return@withLock
        if (!com.app.syncshot.data.ImageAccess.full(this) || FirebaseRepo.uid != owner) return@withLock
        if (observer == null) {
            MediaChangeWorker.watch(this, owner)
            var retry = 1000L
            while (scope.isActive && FirebaseRepo.uid == owner && com.app.syncshot.data.ImageAccess.full(this)) {
                try {
                    synchronized(this) { if (scope.isActive) registerObserver() }
                    break
                } catch (_: Exception) {
                    delay(retry)
                    retry = (retry * 2).coerceAtMost(60_000L)
                }
            }
        }
        mediaChanges.trySend(Unit)
    }

    /**
     * The service is already a foreground process, so handing a live capture to
     * WorkManager adds scheduler latency for no benefit. Read and publish it now;
     * WorkManager remains the durable offline/process-death fallback only.
     *
     * MediaStore may notify while the screenshot writer is still finalizing the
     * row. A few short retries cover that race without delaying the normal path.
     */
    private suspend fun uploadImmediately(uri: Uri, owner: String): Boolean {
        if (!accessGranted || !scope.isActive || serviceOwner != owner || FirebaseRepo.uid != owner) return false
        if (uri in uploadsInFlight) return true
        // Persist the fallback before the foreground attempt, so process death
        // during the upload cannot leave a screenshot with no retry scheduled.
        UploadWorker.enqueue(this, uri, owner).await()
        if (!uploadsInFlight.add(uri)) return true
        scope.launch {
            try {
                processing.withPermit {
                    publishCapture(uri, owner)
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: IllegalArgumentException) {
                UploadWorker.complete(this@SyncService, uri, owner)
            } catch (_: Exception) {
                // WorkManager owns the retry when the fast path fails.
            } finally {
                uploadsInFlight.remove(uri)
            }
        }
        return true
    }

    private suspend fun publishCapture(uri: Uri, owner: String) {
        for (attempt in 0 until 4) {
            try {
                val image = ImageFiles.stageUpload(this@SyncService, uri)
                try {
                    supervisorScope {
                        FirebaseRepo.publishScreenshot(
                            this@SyncService, image, owner = owner, retryStalledOriginal = true,
                            onOriginalReady = { launch { localTransfer.send(owner, uri, image) } },
                        )
                    }
                } finally {
                    image.delete()
                }
                UploadWorker.complete(this@SyncService, uri, owner)
                return
            } catch (error: IOException) {
                if (attempt == 3) throw error
                delay(75L * (attempt + 1))
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // Re-check on every explicit start so granting image access from the UI
        // after the service was already alive enables local screenshot uploads.
        if (accessGranted) scope.launch { startScreenshotObserverIfPermitted() }
        return if (serviceOwner != null) START_STICKY else START_NOT_STICKY
    }

    override fun onDestroy() {
        activeService.compareAndSet(this, null)
        localTransfer.stop()
        FirebaseAuth.getInstance().removeAuthStateListener(authListener)
        scope.cancel()
        synchronized(this) {
            observer?.let { contentResolver.unregisterContentObserver(it) }
            observer = null
        }
        super.onDestroy()
    }

    companion object {
        private val activeService = AtomicReference<SyncService?>(null)

        // The background scan and foreground observer share a MediaStore
        // cursor. Use the running service even when the worker finds a row first.
        internal suspend fun deliverWhileRunning(uri: Uri, owner: String): Boolean =
            activeService.get()?.uploadImmediately(uri, owner) == true

        fun start(ctx: Context) {
            val i = Intent(ctx, SyncService::class.java)
            try {
                ctx.startForegroundService(i)
            } catch (_: IllegalStateException) {
                // A restricted background start (e.g. downgraded FCM) must
                // not crash the process or disable system-triggered uploads.
                FirebaseRepo.uid?.let { if (com.app.syncshot.data.ImageAccess.full(ctx)) MediaChangeWorker.watch(ctx, it) }
            }
        }
    }
}
