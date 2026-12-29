package com.app.syncshot.sync

import android.content.ContentUris
import android.content.Context
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import android.provider.MediaStore.Images.Media
import com.app.syncshot.data.FirebaseRepo
import com.app.syncshot.data.ImageAccess
import java.io.IOException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** A change notification is a hint, not a delivery receipt. Service and
 * WorkManager share one durable cursor per signed-in session and volume. */
internal object MediaInbox {
    private val lock = Mutex()

    suspend fun scan(ctx: Context, owner: String, deliver: suspend (Uri) -> Unit) =
        scanAuthorized(ctx, owner, { FirebaseRepo.uid == owner && ImageAccess.full(ctx) }, deliver = deliver)

    // Record consent before a slow account check. Never read or deliver
    // historical rows during this step and never advance an existing cursor.
    suspend fun initialize(ctx: Context, owner: String) =
        scanAuthorized(ctx, owner, { FirebaseRepo.uid == owner && ImageAccess.full(ctx) },
            initializeOnly = true) { error("Unexpected initial delivery") }

    internal suspend fun scanAuthorized(
        ctx: Context,
        owner: String,
        authorized: () -> Boolean,
        useGenerations: Boolean = Build.VERSION.SDK_INT >= 30,
        initializeOnly: Boolean = false,
        deliver: suspend (Uri) -> Unit,
    ) = lock.withLock {
        if (!authorized()) return@withLock
        val modern = useGenerations && Build.VERSION.SDK_INT >= 30
        val volumes = if (modern) MediaStore.getExternalVolumeNames(ctx)
                      else setOf("external")
        for (volume in volumes) {
            val uri = Media.getContentUri(volume)
            val version = if (modern) MediaStore.getVersion(ctx, volume)
                          else MediaStore.getVersion(ctx)
            val prefs = ctx.getSharedPreferences("ssx", Context.MODE_PRIVATE) // cleared at sign-out
            val key = "capture:$owner:$volume:$version"
            val previous = prefs.getLong(key, -1)
            if (initializeOnly && previous >= 0) continue
            val byId = !modern && Build.VERSION.SDK_INT >= 29
            @Suppress("DEPRECATION")
            val lookup = if (byId) MediaStore.setIncludePending(uri) else uri
            val upper = if (modern) MediaStore.getGeneration(ctx, volume)
                        else latestId(ctx, lookup)
            val pendingKey = "$key:pending"
            val pending = if (byId) prefs.getStringSet(pendingKey, null).orEmpty() else emptySet()
            if (previous == upper && pending.isEmpty()) continue
            if (previous < 0 || (modern && upper < previous)) {
                // First authorization or rebuilt MediaStore: never import the camera roll.
                if (authorized()) check(prefs.edit().putLong(key, upper)
                    .putLong("$key:initial", upper).remove(pendingKey).commit())
                continue
            }
            // GENERATION_MODIFIED advances on publication even when a newer ID
            // became visible before this pending screenshot. Exclude edits to
            // photos from before authorization. Bound the scan before querying.
            val initial = prefs.getLong("$key:initial", previous)
            val column = if (modern) Media.GENERATION_MODIFIED else Media._ID
            val location = if (Build.VERSION.SDK_INT >= 29) Media.RELATIVE_PATH else Media.DATA
            val fields = mutableListOf(Media._ID, location, Media.BUCKET_DISPLAY_NAME, Media.DISPLAY_NAME)
            if (byId) fields.add(Media.IS_PENDING)
            val waiting = mutableSetOf<String>()
            suspend fun read(selection: String, args: List<String>) {
                val rows = ctx.contentResolver.query(lookup, fields.toTypedArray(), selection,
                    args.toTypedArray(), "$column ASC") ?: throw IOException("Could not read screenshot changes")
                rows.use {
                    while (it.moveToNext()) {
                        if (!authorized()) throw SecurityException("Photo access changed")
                        val id = it.getLong(0)
                        if (byId && it.getInt(4) != 0) {
                            waiting.add(id.toString())
                        } else if (isCapture(it.getString(1), it.getString(2), it.getString(3))) {
                            deliver(ContentUris.withAppendedId(uri, id))
                        }
                    }
                }
            }
            // Android 10 has no generation counter. Keep unresolved IDs in
            // the same transaction as the high-water mark. Query only those
            // rows even if no newer image arrived, dropping deleted records.
            for (ids in pending.chunked(400)) {
                read("${Media._ID} IN (${ids.joinToString { "?" }})", ids)
            }
            if (upper > previous) {
                val selection = "$column > ? AND $column <= ?" +
                    if (modern) " AND ${Media.GENERATION_ADDED} > ? AND ${Media.IS_PENDING} = 0" else ""
                val args = mutableListOf(previous.toString(), upper.toString())
                if (modern) args.add(initial.toString())
                read(selection, args)
            }
            // deliver() waits for WorkManager's DB commit, never for network I/O.
            if (authorized()) {
                val edit = prefs.edit().putLong(key, maxOf(previous, upper))
                if (waiting.isEmpty()) edit.remove(pendingKey) else edit.putStringSet(pendingKey, waiting)
                check(edit.commit())
            }
        }
    }

    private fun latestId(ctx: Context, uri: Uri): Long {
        val rows = ctx.contentResolver.query(uri, arrayOf(Media._ID), null, null, "${Media._ID} DESC")
            ?: throw IOException("Could not read image IDs")
        return rows.use { if (it.moveToFirst()) it.getLong(0) else 0 }
    }

    private val captureFolder = Regex("screen[ _-]?shots?(?:[ _-].+)?", RegexOption.IGNORE_CASE)

    internal fun isCapture(path: String?, bucket: String?, name: String?): Boolean {
        // Pre-Q DATA includes the filename. A download named Screenshot_*.png
        // must never turn an unrelated folder into a screenshot source.
        val folder = path.orEmpty().let {
            if (it.startsWith('/') && !it.endsWith('/')) it.substringBeforeLast('/') else it
        }.trim('/')
        if (captureFolder.matches(bucket.orEmpty()) || folder.split('/').any(captureFolder::matches)) return true
        val direct = if (path.orEmpty().startsWith('/')) folder.substringAfterLast('/') else folder
        return (direct.equals("Pictures", true) || direct.equals("DCIM", true)) &&
            (name.orEmpty().startsWith("Screenshot_", true) || name.orEmpty().startsWith("Screenshot ", true))
    }
}
