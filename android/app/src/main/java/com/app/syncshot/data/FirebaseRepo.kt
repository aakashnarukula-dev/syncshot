package com.app.syncshot.data

import android.content.Context
import android.net.Uri
import android.os.Build
import com.app.syncshot.data.db.AppDb
import com.app.syncshot.data.db.ScreenshotEntity
import com.google.firebase.Firebase
import com.google.firebase.auth.auth
import com.google.firebase.firestore.CollectionReference
import com.google.firebase.firestore.FieldValue
import com.google.firebase.firestore.MetadataChanges
import com.google.firebase.firestore.Query
import com.google.firebase.firestore.Source
import com.google.firebase.firestore.SetOptions
import com.google.firebase.firestore.firestore
import com.google.firebase.storage.StorageMetadata
import com.google.firebase.storage.StorageReference
import com.google.firebase.storage.OnProgressListener
import com.google.firebase.storage.UploadTask
import com.google.firebase.storage.storage
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.supervisorScope
import kotlinx.coroutines.tasks.await
import java.io.File

/**
 * Single Firebase entry point. Identity = Google sign-in: every device
 * signs in to the same account and reads/writes users/{uid}/... directly.
 * Per-device identity (to skip our own docs on receive) is Prefs.deviceId,
 * not the shared auth uid.
 */
object FirebaseRepo {
    private const val MAX_CLIP_BYTES = 100 * 1024
    private val screenshotUploads = ScreenshotUploads()
    private val originalUploads = Semaphore(2)
    private val originalDownloads = Semaphore(2)
    private const val ORIGINAL_UPLOAD_IDLE_MS = 20_000L
    private const val SMALL_ORIGINAL_UPLOAD_IDLE_MS = 10_000L

    private val auth get() = Firebase.auth
    private val db get() = Firebase.firestore
    private val storage get() = Firebase.storage

    val uid: String? get() = auth.currentUser?.uid

    /** Phone number of the signed-in account (E.164), for the Profile screen. */
    val phoneNumber: String? get() = auth.currentUser?.phoneNumber

    /** Signed in with a real (non-anonymous) account. */
    val signedIn: Boolean get() = auth.currentUser?.isAnonymous == false

    /** Drop any leftover anonymous session from pre-OTP builds, then report state. */
    fun purgeAnonymousAndCheck(): Boolean {
        auth.currentUser?.takeIf { it.isAnonymous }?.let { auth.signOut() }
        return signedIn
    }

    /** Sign this device out and clear local state, including downloaded images. */
    fun signOutLocal(ctx: Context) {
        uid?.let { com.app.syncshot.sync.MediaChangeWorker.stop(ctx, it) }
        auth.signOut()
        AccountAccess.clear(ctx)
        Prefs(ctx).clear()
        runCatching { java.io.File(ctx.filesDir, "received").deleteRecursively() }
        runCatching { java.io.File(ctx.cacheDir, "shared").deleteRecursively() }
    }

    // --- Paths ------------------------------------------------------------------

    private fun requireUid(): String {
        val u = auth.currentUser
        check(u != null && !u.isAnonymous) { "Not signed in" }
        return u.uid
    }

    private fun col(name: String): CollectionReference =
        db.collection("users").document(requireUid()).collection(name)

    private fun deviceMap(ctx: Context): Map<String, Any> = mapOf(
        "uid" to requireUid(),
        "deviceId" to Prefs(ctx).deviceId,
        "name" to (Build.MODEL ?: "Android"),
        "platform" to PLATFORM_ANDROID,
    )

    fun storageRef(path: String): StorageReference = storage.getReference(path)

    // --- SyncShot ----------------------------------------------------------

    /** Real image type sniffed from the bytes' magic numbers — phone screenshots are
     *  often JPEG (e.g. Samsung), not PNG, so we must not blindly label them .png /
     *  image/png. Only formats admitted by Storage can be published. */
    private data class ImageType(val ext: String, val mime: String)

    private fun detectImageType(b: ByteArray): ImageType {
        fun u(i: Int) = if (i < b.size) b[i].toInt() and 0xFF else -1
        return when {
            u(0) == 0xFF && u(1) == 0xD8 && u(2) == 0xFF -> ImageType("jpg", "image/jpeg")
            u(0) == 0x89 && u(1) == 0x50 && u(2) == 0x4E && u(3) == 0x47 -> ImageType("png", "image/png")
            u(0) == 0x47 && u(1) == 0x49 && u(2) == 0x46 -> ImageType("gif", "image/gif")
            u(0) == 0x52 && u(1) == 0x49 && u(2) == 0x46 && u(3) == 0x46 &&
                u(8) == 0x57 && u(9) == 0x45 && u(10) == 0x42 && u(11) == 0x50 ->
                ImageType("webp", "image/webp")
            else -> throw IllegalArgumentException("Choose a PNG, JPEG, GIF, or WebP image.")
        }
    }

    private suspend fun uploadOriginal(ref: StorageReference, file: File, mime: String, retryStalled: Boolean) {
        val metadata = StorageMetadata.Builder().setContentType(mime).build()
        // Let a slow connection keep working while it sends bytes. A dead
        // foreground request gets one fresh session. Durable background work
        // keeps Firebase's normal retry window for very slow connections.
        repeat(if (retryStalled) 2 else 1) { attempt ->
            val task = ref.putFile(Uri.fromFile(file), metadata)
            try {
                if (!retryStalled) {
                    task.await()
                    return
                }
                val idleMillis = if (attempt == 0 && file.length() <= 1_048_576) SMALL_ORIGINAL_UPLOAD_IDLE_MS
                    else ORIGINAL_UPLOAD_IDLE_MS
                val progress = Channel<Long>(Channel.CONFLATED)
                val listener = OnProgressListener<UploadTask.TaskSnapshot> { progress.trySend(it.bytesTransferred) }
                task.addOnProgressListener(listener)
                try {
                    if (awaitOriginalProgress(progress, idleMillis) { task.await() } || task.isSuccessful) return
                } finally {
                    task.removeOnProgressListener(listener)
                    progress.close()
                }
            } finally {
                if (!task.isComplete) task.cancel()
            }
        }
        throw IllegalStateException("Original upload stopped making progress")
    }

    /** Show a readable preview immediately for durable captures, then publish the original. */
    suspend fun publishScreenshot(
        ctx: Context, full: File, manual: Boolean = false, owner: String = requireUid(),
        recovery: ScreenshotDoc? = null, retryStalledOriginal: Boolean = false,
        onOriginalReady: (() -> Unit)? = null,
    ) {
        val uid = requireUid()
        check(uid == owner) { "Account changed during upload" }
        val size = full.length()
        require(size <= ImageFiles.MAX_UPLOAD_BYTES) { "Choose an image of 25 MB or smaller." }
        if (size < 12) throw IncompleteScreenshotException()
        val header = ByteArray(12)
        java.io.DataInputStream(full.inputStream()).use { it.readFully(header) }
        val type = detectImageType(header)
        val sha = Hashing.sha256(full)
        if (recovery != null && (recovery.sha256 != sha || recovery.deviceUid != uid)) return
        val prefs = Prefs(ctx)
        if (!manual && prefs.isScreenshotDeleted(uid, sha)) return
        val thumb = kotlinx.coroutines.withContext(Dispatchers.Default) { Thumbs.make(full) }
            ?: throw IncompleteScreenshotException()
        check(requireUid() == uid) { "Account changed during upload" }
        onOriginalReady?.invoke()
        val dao = AppDb.get(ctx).screenshots()
        val preview = thumb.bytes.takeIf { it.size <= 16_384 }?.let {
            "data:image/webp;base64," + android.util.Base64.encodeToString(it, android.util.Base64.NO_WRAP)
        }
        // Show the local original before access checks or Firestore round trips.
        // Never replace an already-synced row with an optimistic retry.
        val retainedOriginal = runCatching {
            ImageFiles.cacheReceived(ctx, sha, type.mime) { full.copyTo(it, overwrite = true) }
        }.onFailure { if (it is CancellationException) throw it }.getOrNull()
        screenshotUploads.withImage(uid, sha) {
            if (recovery == null && (manual || !prefs.isScreenshotDeleted(uid, sha))) {
                dao.insertLocalPreview(ScreenshotEntity(
                    id = "sha256-$sha", sha256 = sha, createdAt = System.currentTimeMillis(),
                    deviceUid = uid, deviceName = Build.MODEL ?: "Android", platform = PLATFORM_ANDROID,
                    width = thumb.width, height = thumb.height, bytes = size,
                    mime = type.mime, thumbPath = null, fullPath = null, status = "local", preview = preview,
                ))
            }
        }
        // Firestore and Storage enforce the same account entitlement on every
        // automatic upload. The explicit import keeps its preflight so it can
        // explain an expired account before attempting to publish.
        if (manual) AccountAccess.requireActive(ctx)
        check(requireUid() == uid) { "Account changed during upload" }

        val screenshots = db.collection("users").document(uid).collection("screenshots")
        val knownIds = mutableSetOf<String>()
        val id = screenshotUploads.publish(uid, sha, isDeleted = { !manual && prefs.isScreenshotDeleted(uid, sha) }, lookup = {
            if (manual) prefs.restoreScreenshot(uid, sha)
            val matches = if (recovery == null) {
                screenshots.whereEqualTo("sha256", sha).get(Source.SERVER).await().documents
            } else {
                val current = screenshots.document(recovery.id).get(Source.SERVER).await()
                if (current.getString("sha256") != sha || current.getString("status") != "thumb") {
                    return@publish null
                }
                listOf(current)
            }
            matches.map {
                knownIds += it.id
                ScreenshotUploads.Existing(it.id, it.getString("status") == "full" && !it.getString("fullPath").isNullOrBlank())
            }
        }, upload = { id ->
            val docRef = screenshots.document(id)
            val thumbPath = "users/$uid/screenshots/$id/thumb.webp"
            val fullPath = "users/$uid/screenshots/$id/full.${type.ext}"
            val fullRef = storage.getReference(fullPath)
            val thumbRef = storage.getReference(thumbPath)
            // Automatic captures already have a WorkManager fallback. Only
            // announce early if the phone retained an original for recovery.
            val announceEarly = !manual && recovery == null && retainedOriginal != null
            val metadata = mapOf(
                "sha256" to sha,
                "device" to deviceMap(ctx),
                "width" to thumb.width,
                "height" to thumb.height,
                "bytes" to size,
                "mime" to type.mime,
                "thumbPath" to thumbPath,
                "preview" to preview,
                "fullPath" to fullPath,
                "status" to "full",
            )
            val announce: (suspend () -> Unit)? = if (announceEarly && id !in knownIds) {
                {
                    check(requireUid() == uid) { "Account changed during upload" }
                    db.runTransaction { transaction ->
                        if (!transaction.get(docRef).exists()) {
                            transaction.set(docRef, metadata + mapOf(
                                "createdAt" to FieldValue.serverTimestamp(),
                                "status" to "thumb",
                            ))
                        }
                    }.await()
                }
            } else null
            var published = false
            screenshotUploads.publishStages(
                inlinePreview = preview != null,
                announcePreview = announce,
                uploadThumbnail = {
                    val task = thumbRef.putBytes(thumb.bytes, StorageMetadata.Builder().setContentType("image/webp").build())
                    try { task.await() } finally { if (!task.isComplete) task.cancel() }
                },
                uploadOriginal = {
                    originalUploads.withPermit {
                        uploadOriginal(fullRef, full, type.mime, retryStalledOriginal)
                    }
                },
                finish = {
                    check(requireUid() == uid) { "Account changed during upload" }
                    published = db.runTransaction { transaction ->
                        val current = transaction.get(docRef)
                        when {
                            !current.exists() -> {
                                // A deletion after the preview commit must not
                                // turn the completed upload into a new capture.
                                if (announceEarly || id in knownIds) false
                                else {
                                    transaction.set(docRef, metadata + ("createdAt" to FieldValue.serverTimestamp()))
                                    true
                                }
                            }
                            current.getString("sha256") == sha && current.getString("status") != "full" -> {
                                transaction.set(docRef, metadata + mapOf("thumbUrl" to null, "fullUrl" to null), SetOptions.merge())
                                true
                            }
                            else -> false
                        }
                    }.await()
                },
            )
            if (published) {
                // Paths work as soon as the transaction commits. A failed
                // optional URL lookup cannot leave the original unpublished.
                try {
                    val urls = supervisorScope {
                        val thumbUrl = async { thumbRef.downloadUrl.await().toString() }
                        val fullUrl = async { fullRef.downloadUrl.await().toString() }
                        mapOf("thumbUrl" to thumbUrl.await(), "fullUrl" to fullUrl.await())
                    }
                    db.runTransaction { transaction ->
                        if (transaction.get(docRef).getString("sha256") == sha) {
                            transaction.update(docRef, urls)
                        }
                    }.await()
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    // Storage paths remain authoritative.
                }
            }
        }) ?: return
        // Repair orphan optimistic rows from older retry attempts without
        // deleting any original image or cloud document.
        AppDb.get(ctx).screenshots().removeLocalDuplicates(uid, sha, id)
    }

    suspend fun downloadFull(ref: StorageReference, destination: File) {
        originalDownloads.withPermit {
            destination.outputStream().use { output ->
                val task = ref.getStream { _, input ->
                    input.use {
                        ImageFiles.copyImage(it, output, ImageFiles.MAX_DOWNLOAD_BYTES, "Screenshot exceeds the download limit.")
                    }
                }
                try {
                    task.await()
                } finally {
                    if (!task.isComplete) task.cancel()
                }
            }
        }
    }

    /** Delete a screenshot everywhere in the cloud: its Firestore doc AND both
     *  Storage blobs (thumb + full). Mirrors the Mac delete — the deterministic
     *  users/{uid}/screenshots/{id}/{thumb.webp,full.png} paths plus whatever the
     *  doc carried are all swept, and a missing blob is not an error. Removing the
     *  doc is what stops every device's listener from re-syncing the shot. */
    suspend fun deleteScreenshot(ctx: Context, item: ScreenshotEntity) {
        val uid = requireUid()
        require(item.deviceUid == uid && !item.pinned)
        screenshotUploads.withImage(uid, item.sha256) {
            val screenshots = db.collection("users").document(uid).collection("screenshots")
            val copies = if (item.sha256.isBlank()) emptyList() else
                screenshots.whereEqualTo("sha256", item.sha256).get(Source.SERVER).await().documents
            check(copies.none { it.getBoolean("pinned") == true }) { "Unpin the screenshot before deleting it" }
            val pathsById = copies.associate { doc ->
                doc.id to listOfNotNull(doc.getString("thumbPath"), doc.getString("fullPath"))
            }.toMutableMap()
            pathsById[item.id] = pathsById[item.id].orEmpty() + listOfNotNull(item.thumbPath, item.fullPath)
            for ((id, paths) in pathsById) {
                val blobs = paths + listOf("users/$uid/screenshots/$id/thumb.webp", "users/$uid/screenshots/$id/full.png")
                // Keep the row until cloud deletion succeeds; failed calls remain retryable.
                screenshots.document(id).delete().await()
                blobs.distinct().forEach { path -> runCatching { storage.getReference(path).delete().await() } }
            }
            // A queued upload must not resurrect the user's deleted image after restart.
            Prefs(ctx).markScreenshotDeleted(uid, item.sha256)
            AppDb.get(ctx).screenshots().deleteImage(uid, item.sha256, item.id)
            ImageFiles.deleteCachedCopies(ctx, item.sha256)
        }
    }

    /** Keep the raw result size for pagination even if a legacy row cannot be decoded. */
    data class ScreenshotPage(
        val docs: List<ScreenshotDoc>,
        val serverCount: Int,
        val fromCache: Boolean,
        val hasPendingWrites: Boolean,
    ) {
        val authoritative get() = !fromCache && !hasPendingWrites
        fun hasMore(limit: Long) = serverCount >= limit
    }

    /** Realtime screenshot snapshots, newest first, capped at [limit]. The cap is
     *  paged: the grid grows it (SyncService re-subscribes) as the user scrolls,
     *  instead of pulling the whole history up front. Always includes the newest
     *  `limit` docs, so fresh captures still stream in at the top. Includes
     *  optimistic local writes (pending serverTimestamps estimate to ~now → top). */
    fun screenshotSnapshots(owner: String, limit: Long): Flow<ScreenshotPage> = callbackFlow {
        val reg = db.collection("users").document(owner).collection("screenshots")
            .orderBy("createdAt", Query.Direction.DESCENDING)
            .limit(limit)
            .addSnapshotListener(MetadataChanges.INCLUDE) { snap, error ->
                if (error != null) close(error)
                if (snap != null) trySend(
                    ScreenshotPage(
                        snap.documents.mapNotNull { ScreenshotDoc.from(it) },
                        snap.size(),
                        snap.metadata.isFromCache,
                        snap.metadata.hasPendingWrites(),
                    )
                )
            }
        awaitClose { reg.remove() }
    }

    fun pinnedScreenshotSnapshots(owner: String): Flow<List<ScreenshotDoc>> = callbackFlow {
        val reg = db.collection("users").document(owner).collection("screenshots")
            .whereEqualTo("pinned", true)
            .addSnapshotListener(MetadataChanges.INCLUDE) { snap, error ->
                if (error != null) close(error)
                if (snap != null && !snap.metadata.isFromCache && !snap.metadata.hasPendingWrites()) {
                    trySend(snap.documents.mapNotNull { ScreenshotDoc.from(it) })
                }
            }
        awaitClose { reg.remove() }
    }

    suspend fun getScreenshot(owner: String, id: String): ScreenshotDoc? {
        val snapshot = db.collection("users").document(owner).collection("screenshots")
            .document(id).get(Source.SERVER).await()
        return ScreenshotDoc.from(snapshot)
    }

    suspend fun setScreenshotPinned(item: ScreenshotEntity, pinned: Boolean) {
        val owner = requireUid()
        check(item.deviceUid == owner) { "Account changed while updating the screenshot" }
        db.collection("users").document(owner).collection("screenshots").document(item.id).update(
            "pinned", pinned,
            "pinnedAt", if (pinned) FieldValue.serverTimestamp() else null,
        ).await()
    }

    // --- Devices (Profile / per-device revocation) ----------------------------

    /** All registered devices for this account, newest-seen first, revoked ones
     *  filtered out. Backs the Profile "other devices" list. */
    fun deviceSnapshots(): Flow<List<DeviceDoc>> = callbackFlow {
        val reg = col("devices").addSnapshotListener { snap, _ ->
            if (snap != null) trySend(
                snap.documents.mapNotNull { DeviceDoc.from(it) }
                    .filter { !it.revoked }
                    .sortedByDescending { it.lastSeenAt }
            )
        }
        awaitClose { reg.remove() }
    }

    /** Remotely log a device out: mark its doc revoked and drop its FCM token, so it
     *  stops receiving wake-pings and signs itself out when it next sees the doc
     *  (SyncService watches its own device doc via [deviceRevokedFlow]). */
    suspend fun revokeDevice(deviceId: String) {
        col("devices").document(deviceId)
            .set(mapOf("revoked" to true, "fcmToken" to FieldValue.delete()), SetOptions.merge())
            .await()
    }

    /** Emits true once this device's own doc is marked revoked elsewhere. */
    fun deviceRevokedFlow(owner: String, deviceId: String): Flow<Boolean> = callbackFlow {
        val reg = db.collection("users").document(owner).collection("devices").document(deviceId).addSnapshotListener { snap, _ ->
            trySend(snap?.getBoolean("revoked") == true)
        }
        awaitClose { reg.remove() }
    }

    // --- ClipboardX -----------------------------------------------------------

    /** Write a clipboard entry, dropping it if it duplicates the most-recent hash
     *  or exceeds the 100 KB text cap. */
    suspend fun writeClipboard(ctx: Context, text: String): Boolean {
        val owner = requireUid()
        val textBytes = text.toByteArray(Charsets.UTF_8)
        require(text.isNotBlank()) { "Nothing to save" }
        require(textBytes.size <= MAX_CLIP_BYTES) { "Clipboard text exceeds 100 KB" }
        AccountAccess.requireActive(ctx)
        check(requireUid() == owner) { "Account changed while saving clipboard" }
        val entries = db.collection("users").document(owner).collection("clipboard")
        val device = deviceMap(ctx)
        val hash = Hashing.sha256(textBytes)

        val latest = entries
            .orderBy("createdAt", Query.Direction.DESCENDING).limit(1).get().await()
        if (latest.documents.firstOrNull()?.getString("hash") == hash) return false
        check(requireUid() == owner) { "Account changed while saving clipboard" }

        entries.add(
            mapOf(
                "text" to text,
                "hash" to hash,
                "createdAt" to FieldValue.serverTimestamp(),
                "device" to device,
                "pinned" to false,
                "charCount" to text.length,
            )
        ).await()
        return true
    }

    private fun clipboardQuery(owner: String = requireUid()) = db.collection("users").document(owner).collection("clipboard")
        .orderBy("createdAt", Query.Direction.DESCENDING)
        .limit(200)

    suspend fun refreshClipboard(): Boolean {
        val owner = auth.currentUser?.takeUnless { it.isAnonymous }?.uid ?: return false
        return kotlinx.coroutines.withTimeoutOrNull(8_000) {
            try {
                clipboardQuery(owner).get(Source.SERVER).await()
                true
            } catch (_: com.google.firebase.firestore.FirebaseFirestoreException) {
                false
            }
        } == true
    }

    fun clipboardSnapshots(): Flow<List<ClipItem>> = callbackFlow {
        var recent = emptyList<ClipItem>()
        var pins = emptyList<ClipItem>()
        val reg = clipboardQuery()
            .addSnapshotListener(MetadataChanges.INCLUDE) { snap, _ ->
                if (snap != null) {
                    recent = snap.documents.mapNotNull { ClipItem.from(it) }
                    trySend((recent + pins).distinctBy { it.id })
                }
            }
        val pinned = col("clipboard").whereEqualTo("pinned", true).addSnapshotListener { snap, _ ->
            if (snap != null) {
                pins = snap.documents.mapNotNull { ClipItem.from(it) }
                trySend((recent + pins).distinctBy { it.id })
            }
        }
        awaitClose {
            reg.remove()
            pinned.remove()
        }
    }

    /** Best-effort: store this device's FCM token + heartbeat on its device doc so
     *  a future wake-ping can target it. Merge-write; safe if some fields are absent. */
    suspend fun updateDevice(ctx: Context, fields: Map<String, Any>) {
        if (!signedIn) return
        col("devices").document(Prefs(ctx).deviceId)
            .set(
                fields + mapOf(
                    "lastSeenAt" to FieldValue.serverTimestamp(),
                    "name" to (Build.MODEL ?: "Android"),
                    "platform" to PLATFORM_ANDROID,
                ),
                SetOptions.merge(),
            )
            .await()
    }

    suspend fun setClipPinned(id: String, pinned: Boolean) {
        col("clipboard").document(id).update(
            "pinned", pinned,
            "pinnedAt", if (pinned) FieldValue.serverTimestamp() else null,
        ).await()
    }

    suspend fun deleteClip(id: String) {
        col("clipboard").document(id).delete().await()
    }
}
