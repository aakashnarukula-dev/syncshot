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
import android.provider.MediaStore
import androidx.room.withTransaction
import com.app.syncshot.data.FirebaseRepo
import com.app.syncshot.data.Prefs
import com.app.syncshot.data.ScreenshotPaging
import com.app.syncshot.data.ScreenshotDoc
import com.app.syncshot.data.db.AppDb
import com.app.syncshot.data.db.ScreenshotEntity
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.retryWhen
import kotlinx.coroutines.launch
import java.util.Collections
import com.google.firebase.auth.FirebaseAuth

/** One foreground service does both directions:
 *  - observes new phone screenshots -> enqueues UploadWorker (publish to Firebase)
 *  - holds the Firestore screenshots listener -> mirrors docs into Room (instant
 *    grid) and downloads + notify-to-copy for shots from other devices. */
class SyncService : Service() {
    @Volatile private var accessGranted = false
    private var observer: ContentObserver? = null
    private var lastSeenId: Long = 0
    private val scope = CoroutineScope(Dispatchers.IO + SupervisorJob())
    private val uploadsInFlight = Collections.synchronizedSet(mutableSetOf<Long>())
    private var serviceOwner: String? = null
    private val authListener = FirebaseAuth.AuthStateListener { auth ->
        if (auth.currentUser?.uid != serviceOwner) stopSelf()
    }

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
        scope.launch {
            accessGranted = runCatching { com.app.syncshot.data.AccountAccess.check() }.getOrDefault(false)
            if (!accessGranted || FirebaseRepo.uid != serviceOwner) { stopSelf(); return@launch }
            startScreenshotObserverIfPermitted()
            startMirror()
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
            var incomingCutoff: Long? = null
            var initialIds = emptySet<String>()
            launch {
                val cached = mutableSetOf<String>()
                for (docs in incomingPages) {
                    if (FirebaseRepo.uid != owner) break
                    for (batch in docs.filter { it.id !in cached }.chunked(3)) {
                        val received = batch.map { doc ->
                            async { doc.id.takeIf { Receiver.receive(this@SyncService, doc, owner) } }
                        }.awaitAll()
                        cached.addAll(received.filterNotNull())
                    }
                    cached.retainAll(docs.mapTo(mutableSetOf()) { it.id })
                }
            }
            var appliedPage: FirebaseRepo.ScreenshotPage? = null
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
                    val removed = dao.pinnedIds(owner).filterNot(ids::contains)
                    dao.upsertAll(pins.map(ScreenshotEntity::of))
                    for (id in removed) {
                        try {
                            val screenshot = FirebaseRepo.getScreenshot(owner, id)
                            if (screenshot == null) dao.deleteMissingPin(owner, id)
                            else dao.upsertAll(listOf(ScreenshotEntity.of(screenshot)))
                        } catch (error: com.google.firebase.firestore.FirebaseFirestoreException) {
                            android.util.Log.w("SyncShot", "Could not refresh a former pin", error)
                        }
                    }
                }
            }
            // Paging and manual refresh share one listener and one reconciliation path.
            ScreenshotPaging.request.collectLatest { (limit, refreshId) ->
                FirebaseRepo.screenshotSnapshots(owner, limit).retryWhen { _, _ ->
                    delay(5_000)
                    FirebaseRepo.uid == owner
                }.collect { page ->
                    if (FirebaseRepo.uid != owner) return@collect
                    val docs = page.docs
                    val needsReconcile = !page.fromCache && (appliedPage?.fromCache != false || appliedLimit != limit)
                    if (docs != appliedPage?.docs || needsReconcile) {
                        db.withTransaction {
                            dao.upsertAll(docs.map { ScreenshotEntity.of(it).copy(deviceUid = owner) })
                            // A synced original supersedes older optimistic retry IDs.
                            docs.filter { it.status == "full" }.forEach {
                                dao.removeLocalDuplicates(owner, it.sha256, it.id)
                            }
                            // Reconcile deletes ONLY from authoritative server snapshots — a
                            // partial cache emission must never drive a delete.
                            if (!page.fromCache) {
                                if (docs.size < limit) {
                                    // The listener returned fewer than its page limit, so it
                                    // reached the end of the collection: `docs` is the COMPLETE
                                    // server set. Drop every other local row — this clears
                                    // bulk-deleted shots that sit past the page window (and the
                                    // whole table when everything was deleted).
                                    if (docs.isEmpty()) dao.clearSynced(owner)
                                    else dao.keepOnly(owner, docs.map { it.id })
                                } else {
                                    // A full page: there may be older docs beyond it, so only
                                    // reconcile within this page's time window.
                                    dao.pruneWithinWindow(owner, docs.map { it.id }, docs.minOf { it.createdAt })
                                }
                            }
                        }
                        appliedPage = page
                        appliedLimit = limit
                    }
                    if (page.fromCache) return@collect
                    ScreenshotPaging.completeRefresh(refreshId)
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
                scope.launch {
                    try { checkForNewScreenshots() } catch (_: SecurityException) { /* Photo access was revoked. */ }
                }
            }
        }
        contentResolver.registerContentObserver(
            MediaStore.Images.Media.EXTERNAL_CONTENT_URI, true, obs
        )
        observer = obs
    }

    /** The user may decline photo access (remote syncing should still work), or
     * grant it after this foreground service has started. Never query MediaStore
     * without the runtime grant, and make a later start command attach exactly
     * one observer. */
    @Synchronized
    private fun startScreenshotObserverIfPermitted() {
        if (observer != null || !hasImagePermission()) return
        lastSeenId = latestImageId()
        registerObserver()
    }

    private fun hasImagePermission() = com.app.syncshot.data.ImageAccess.granted(this)

    private fun latestImageId(): Long {
        val proj = arrayOf(MediaStore.Images.Media._ID)
        contentResolver.query(
            MediaStore.Images.Media.EXTERNAL_CONTENT_URI, proj, null, null,
            "${MediaStore.Images.Media._ID} DESC"
        )?.use { c -> if (c.moveToFirst()) return c.getLong(0) }
        return 0
    }

    @Synchronized
    private fun checkForNewScreenshots() {
        val locationColumn = if (Build.VERSION.SDK_INT >= 29) MediaStore.Images.Media.RELATIVE_PATH else MediaStore.Images.Media.DATA
        val proj = arrayOf(
            MediaStore.Images.Media._ID,
            locationColumn,
            MediaStore.Images.Media.BUCKET_DISPLAY_NAME,
        )
        val sel = "${MediaStore.Images.Media._ID} > ?"
        contentResolver.query(
            MediaStore.Images.Media.EXTERNAL_CONTENT_URI, proj, sel,
            arrayOf(lastSeenId.toString()), "${MediaStore.Images.Media._ID} ASC"
        )?.use { c ->
            val idCol = c.getColumnIndexOrThrow(MediaStore.Images.Media._ID)
            val pathCol = c.getColumnIndexOrThrow(locationColumn)
            val bucketCol = c.getColumnIndexOrThrow(MediaStore.Images.Media.BUCKET_DISPLAY_NAME)
            while (c.moveToNext()) {
                val id = c.getLong(idCol)
                lastSeenId = maxOf(lastSeenId, id)
                val where = (c.getString(pathCol) ?: "") + (c.getString(bucketCol) ?: "")
                if (!where.contains("Screenshot", ignoreCase = true)) continue
                val uri = Uri.withAppendedPath(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, id.toString())
                uploadImmediately(id, uri)
            }
        }
    }

    /**
     * The service is already a foreground process, so handing a live capture to
     * WorkManager adds scheduler latency for no benefit. Read and publish it now;
     * WorkManager remains the durable offline/process-death fallback only.
     *
     * MediaStore may notify while the screenshot writer is still finalizing the
     * row. A few short retries cover that race without delaying the normal path.
     */
    private fun uploadImmediately(id: Long, uri: Uri) {
        val owner = serviceOwner?.takeIf { FirebaseRepo.uid == it } ?: return
        if (!uploadsInFlight.add(id)) return
        // Persist the fallback before the foreground attempt, so process death
        // during the upload cannot leave a screenshot with no retry scheduled.
        UploadWorker.enqueue(this, uri, owner)
        scope.launch {
            try {
                var bytes: ByteArray? = null
                for (attempt in 0 until 4) {
                    bytes = try { com.app.syncshot.data.ImageFiles.readUpload(this@SyncService, uri) }
                        catch (_: java.io.IOException) { null }
                    if (bytes != null) break
                    delay(75L * (attempt + 1))
                }
                val image = bytes ?: error("Screenshot is not readable yet")
                FirebaseRepo.publishScreenshot(this@SyncService, image, owner = owner)
                UploadWorker.complete(this@SyncService, uri, owner)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: IllegalArgumentException) {
                UploadWorker.complete(this@SyncService, uri, owner)
            } catch (_: Exception) {
                // WorkManager owns the retry when the fast path fails.
            } finally {
                uploadsInFlight.remove(id)
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // Re-check on every explicit start so granting image access from the UI
        // after the service was already alive enables local screenshot uploads.
        if (accessGranted) startScreenshotObserverIfPermitted()
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        FirebaseAuth.getInstance().removeAuthStateListener(authListener)
        observer?.let { contentResolver.unregisterContentObserver(it) }
        scope.cancel()
        super.onDestroy()
    }

    companion object {
        fun start(ctx: Context) {
            val i = Intent(ctx, SyncService::class.java)
            if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i) else ctx.startService(i)
        }
    }
}
