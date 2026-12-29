package com.app.syncshot

import android.content.ContentValues
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.provider.MediaStore.Images.Media
import androidx.test.platform.app.InstrumentationRegistry
import com.app.syncshot.sync.MediaInbox
import com.app.syncshot.sync.MediaChangeWorker
import com.app.syncshot.sync.UploadWorker
import androidx.work.WorkManager
import androidx.work.WorkInfo
import androidx.work.await
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeout
import java.io.IOException
import java.util.UUID
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test

class MediaInboxTest {
    @Test fun concurrentStartsLeaveOneWatcherAndSignOutCancelsQueuedUploads() = runBlocking {
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        val owner = UUID.randomUUID().toString()
        val wm = WorkManager.getInstance(ctx)
        try {
            coroutineScope {
                repeat(6) { launch { MediaChangeWorker.ensureArmed(ctx, owner) } }
            }
            val triggers = wm.getWorkInfosByTagFlow("media-trigger:$owner").first()
            assertEquals(1, triggers.count { it.state == WorkInfo.State.ENQUEUED })
            UploadWorker.enqueue(ctx, Uri.parse("content://media/external/images/media/0"), owner).await()
            val work = wm.getWorkInfosByTagFlow("media:$owner")
            assertEquals(2, work.first().size)
            MediaChangeWorker.stop(ctx, owner)
            withTimeout(5000) { work.first { jobs -> jobs.all { it.state == WorkInfo.State.CANCELLED } } }
            Unit
        } finally {
            MediaChangeWorker.stop(ctx, owner)
        }
    }

    @Test fun missedNotificationsAndLatePublicationSurviveRestarts() = checkPublication(true)
    @Test fun olderPendingIdCanPublishAfterNewerIdOnAndroid10() = checkPublication(false)

    private fun checkPublication(useGenerations: Boolean) = runBlocking {
        assumeTrue(Build.VERSION.SDK_INT >= if (useGenerations) 30 else 29)
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        val resolver = ctx.contentResolver
        val owner = UUID.randomUUID().toString()
        val fixtures = mutableListOf<Uri>()
        fun insert(folder: String, pending: Boolean = false): Uri {
            val row = checkNotNull(resolver.insert(Media.EXTERNAL_CONTENT_URI, ContentValues().apply {
                put(Media.DISPLAY_NAME, "fixture-${UUID.randomUUID()}.png")
                put(Media.MIME_TYPE, "image/png")
                put(Media.RELATIVE_PATH, "Pictures/$folder/")
                put(Media.IS_PENDING, 1)
            }))
            fixtures.add(row)
            val bitmap = Bitmap.createBitmap(24, 24, Bitmap.Config.ARGB_8888)
            checkNotNull(resolver.openOutputStream(row)).use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
            bitmap.recycle()
            if (!pending) resolver.update(row, ContentValues().apply { put(Media.IS_PENDING, 0) }, null, null)
            return row
        }
        val received = mutableListOf<String?>()
        suspend fun scan(account: String = owner) =
            MediaInbox.scanAuthorized(ctx, account, { true }, useGenerations) { received.add(it.lastPathSegment) }
        try {
            insert("Screenshots")
            scan()
            assertTrue(received.isEmpty())
            val late = insert("Screenshots", pending = true)
            insert("Ordinary")
            val newer = insert("Screenshots")
            MediaInbox.scanAuthorized(ctx, owner, { true }, useGenerations, initializeOnly = true) {
                error("startup advanced a previous cursor")
            }
            scan("another-$owner")
            assertTrue(received.isEmpty())
            MediaInbox.scanAuthorized(ctx, owner, { false }, useGenerations) { error("unauthorized delivery") }
            var failed = false
            try {
                MediaInbox.scanAuthorized(ctx, owner, { true }, useGenerations) { throw IOException("queue failed") }
            } catch (_: IOException) { failed = true }
            assertTrue(failed)
            scan()
            scan()
            assertEquals(listOf(newer.lastPathSegment), received)
            // Deleting the high ID must not discard the waiting lower ID.
            assertEquals(1, resolver.delete(newer, null, null))
            fixtures.remove(newer)
            scan()
            resolver.update(late, ContentValues().apply { put(Media.IS_PENDING, 0) }, null, null)
            scan()
            scan()
            assertEquals(listOf(newer.lastPathSegment, late.lastPathSegment), received)
        } finally {
            fixtures.forEach { resolver.delete(it, null, null) }
            val prefs = ctx.getSharedPreferences("ssx", 0)
            prefs.edit().apply { prefs.all.keys.filter { it.contains(owner) }.forEach { remove(it) } }.commit()
        }
    }
}
