package com.app.syncshot

import android.content.ContentValues
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.provider.MediaStore.Images.Media
import androidx.test.platform.app.InstrumentationRegistry
import com.app.syncshot.sync.MediaInbox
import java.io.IOException
import java.util.UUID
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test

class MediaInboxTest {
    @Test fun missedNotificationsAndLatePublicationSurviveRestarts() = runBlocking {
        assumeTrue(Build.VERSION.SDK_INT >= 30)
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
            MediaInbox.scanAuthorized(ctx, account, { true }) { received.add(it.lastPathSegment) }
        try {
            insert("Screenshots")
            scan()
            assertTrue(received.isEmpty())
            val late = insert("Screenshots", pending = true)
            insert("Ordinary")
            val newer = insert("Screenshots")
            scan("another-$owner")
            assertTrue(received.isEmpty())
            MediaInbox.scanAuthorized(ctx, owner, { false }) { error("unauthorized delivery") }
            var failed = false
            try {
                MediaInbox.scanAuthorized(ctx, owner, { true }) { throw IOException("queue failed") }
            } catch (_: IOException) { failed = true }
            assertTrue(failed)
            scan()
            scan()
            assertEquals(listOf(newer.lastPathSegment), received)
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
