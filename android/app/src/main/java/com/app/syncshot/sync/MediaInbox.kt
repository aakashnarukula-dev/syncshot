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
        scanAuthorized(ctx, owner, { FirebaseRepo.uid == owner && ImageAccess.full(ctx) }, deliver)

    internal suspend fun scanAuthorized(
        ctx: Context,
        owner: String,
        authorized: () -> Boolean,
        deliver: suspend (Uri) -> Unit,
    ) = lock.withLock {
        if (!authorized()) return@withLock
        val modern = Build.VERSION.SDK_INT >= 30
        val volumes = if (Build.VERSION.SDK_INT >= 30) MediaStore.getExternalVolumeNames(ctx)
                      else setOf("external")
        for (volume in volumes) {
            val uri = Media.getContentUri(volume)
            val version = if (Build.VERSION.SDK_INT >= 30) MediaStore.getVersion(ctx, volume)
                          else MediaStore.getVersion(ctx)
            val upper = if (Build.VERSION.SDK_INT >= 30) MediaStore.getGeneration(ctx, volume)
                        else latestId(ctx, uri)
            val prefs = ctx.getSharedPreferences("ssx", Context.MODE_PRIVATE) // cleared at sign-out
            val key = "capture:$owner:$volume:$version"
            val previous = prefs.getLong(key, -1)
            if (previous == upper) continue
            if (previous < 0 || upper < previous) {
                // First authorization or rebuilt MediaStore: never import the camera roll.
                if (authorized()) check(prefs.edit().putLong(key, upper)
                    .putLong("$key:initial", upper).commit())
                continue
            }
            // GENERATION_MODIFIED advances on publication even when a newer ID
            // became visible before this pending screenshot. Exclude edits to
            // photos from before authorization. Bound the scan before querying.
            val initial = prefs.getLong("$key:initial", previous)
            val column = if (modern) Media.GENERATION_MODIFIED else Media._ID
            val selection = "$column > ? AND $column <= ?" +
                (if (modern) " AND ${Media.GENERATION_ADDED} > ?" else "") +
                (if (Build.VERSION.SDK_INT >= 29) " AND ${Media.IS_PENDING} = 0" else "")
            val args = mutableListOf(previous.toString(), upper.toString())
            if (modern) args.add(initial.toString())
            val location = if (Build.VERSION.SDK_INT >= 29) Media.RELATIVE_PATH else Media.DATA
            val fields = arrayOf(Media._ID, location, Media.BUCKET_DISPLAY_NAME, Media.DISPLAY_NAME)
            val rows = ctx.contentResolver.query(uri, fields, selection, args.toTypedArray(), "$column ASC")
                ?: throw IOException("Could not read screenshot changes")
            rows.use {
                while (it.moveToNext()) {
                    if (!isCapture(it.getString(1), it.getString(2), it.getString(3))) continue
                    if (!authorized()) return@withLock
                    deliver(ContentUris.withAppendedId(uri, it.getLong(0)))
                }
            }
            // deliver() waits for WorkManager's DB commit, never for network I/O.
            if (authorized()) check(prefs.edit().putLong(key, upper).commit())
        }
    }

    private fun latestId(ctx: Context, uri: Uri): Long {
        val rows = ctx.contentResolver.query(uri, arrayOf(Media._ID), null, null, "${Media._ID} DESC")
            ?: throw IOException("Could not read image IDs")
        return rows.use { if (it.moveToFirst()) it.getLong(0) else 0 }
    }

    internal fun isCapture(path: String?, bucket: String?, name: String?): Boolean =
        path.orEmpty().contains("Screenshot", ignoreCase = true) ||
            bucket.orEmpty().contains("Screenshot", ignoreCase = true) ||
            (path?.trim('/') in setOf("Pictures", "DCIM") &&
                (name.orEmpty().startsWith("Screenshot_", ignoreCase = true) ||
                    name.orEmpty().startsWith("Screenshot ", ignoreCase = true)))
}
