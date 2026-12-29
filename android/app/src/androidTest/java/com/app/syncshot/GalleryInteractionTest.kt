package com.app.syncshot

import android.graphics.Bitmap
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.onNodeWithTag
import android.provider.MediaStore
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.performClick
import com.app.syncshot.data.ImageFiles
import com.app.syncshot.data.db.AppDb
import com.app.syncshot.data.db.ScreenshotEntity
import com.app.syncshot.ui.RootScreen
import com.app.syncshot.ui.theme.SsxTheme
import kotlinx.coroutines.runBlocking
import org.junit.Rule
import org.junit.Test
import java.util.UUID

class GalleryInteractionTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

    @Test fun livePreviewIsVisibleBeforeOriginalOrStorageUrlExists() = checkPreview(false)
    @Test fun damagedPreviewRecoversWhenTheOriginalArrives() = checkPreview(true)

    private fun checkPreview(damaged: Boolean) {
        val ctx = ui.activity
        val id = UUID.randomUUID().toString()
        val owner = "preview-$id"
        val bitmap = Bitmap.createBitmap(24, 24, Bitmap.Config.ARGB_8888)
        bitmap.eraseColor(android.graphics.Color.GREEN)
        val bytes = java.io.ByteArrayOutputStream()
        bitmap.compress(Bitmap.CompressFormat.PNG, 100, bytes)
        bitmap.recycle()
        val preview = "data:image/png;base64," +
            android.util.Base64.encodeToString(bytes.toByteArray(), android.util.Base64.NO_WRAP)
        val dao = AppDb.get(ctx).screenshots()
        val item = ScreenshotEntity(id, id, System.currentTimeMillis(), owner, "Test Mac", "mac",
            24, 24, 0, "image/png", null, null, "thumb", preview = if (damaged) "data:image/png;base64,AAAA" else preview)
        try {
            runBlocking { dao.upsertAll(listOf(item)) }
            ui.setContent { SsxTheme { RootScreen(owner, onSignedOut = {}) } }
            ui.waitUntil(15000) { ui.onAllNodes(hasContentDescription("Test Mac", substring = true))
                .fetchSemanticsNodes().isNotEmpty() }
            if (damaged) {
                runBlocking { ImageFiles.cacheReceived(ctx, id, "image/png") { it.writeBytes(bytes.toByteArray()) } }
            }
            ui.waitUntil(15000) {
                val pixels = ui.onNodeWithTag("screenshot_tile").captureToImage().toPixelMap()
                val center = pixels[pixels.width / 2, pixels.height / 2]
                center.green > 0.9f && center.red < 0.1f && center.blue < 0.1f
            }
        } finally {
            if (damaged) ImageFiles.receivedFile(ctx, id, "image/png").delete()
            runBlocking { dao.deleteImage(owner, id, id) }
        }
    }

    @Test fun pinnedScreenshotAppearsFirstAndProtectsTheDeleteAction() {
        val ctx = ui.activity
        val owner = "pin-test-${UUID.randomUUID()}"
        val dao = AppDb.get(ctx).screenshots()
        val older = ScreenshotEntity("older", "older", 1, owner, "Pinned capture", "android",
            16, 16, 0, "image/png", null, null, "full", pinned = true, pinnedAt = 5)
        val newer = older.copy(id = "newer", sha256 = "newer", createdAt = 2,
            deviceName = "Recent capture", pinned = false, pinnedAt = null)
        val tiles = hasContentDescription("capture", substring = true)
        try {
            runBlocking { dao.upsertAll(listOf(newer, older)) }
            ui.setContent { SsxTheme { RootScreen(owner, onSignedOut = {}) } }
            ui.waitUntil(15000) { ui.onAllNodes(tiles).fetchSemanticsNodes().size == 2 }
            ui.onAllNodes(tiles).onFirst().performClick()
            ui.onNodeWithContentDescription("Unpin screenshot").assertIsDisplayed()
            ui.onNodeWithText("Delete").assertDoesNotExist()
            ui.onNodeWithContentDescription("Back").performClick()
            ui.onNodeWithContentDescription("Recent capture", substring = true).performClick()
            ui.onNodeWithContentDescription("Pin screenshot").assertIsDisplayed()
            ui.onNodeWithText("Delete").assertIsDisplayed()
        } finally {
            runBlocking {
                dao.deleteImage(owner, older.sha256, older.id)
                dao.deleteImage(owner, newer.sha256, newer.id)
            }
        }
    }

    @Test fun localOriginalOpensSavesAndReturnsToGallery() {
        val ctx = ui.activity
        val id = UUID.randomUUID().toString()
        val owner = "ui-test-$id"
        val file = ImageFiles.receivedFile(ctx, id, "image/png")
        val bitmap = Bitmap.createBitmap(16, 16, Bitmap.Config.ARGB_8888)
        file.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
        bitmap.recycle()
        val dao = AppDb.get(ctx).screenshots()
        val item = ScreenshotEntity(id, id, System.currentTimeMillis(), owner, "Test phone", "android",
            16, 16, file.length(), "image/png", null, null, "local")
        val collection = MediaStore.Images.Media.EXTERNAL_CONTENT_URI
        val nameQuery = "${MediaStore.Images.Media.DISPLAY_NAME} = ?"
        try {
            runBlocking { dao.upsertAll(listOf(item)) }
            ui.setContent { SsxTheme { RootScreen(owner, onSignedOut = {}) } }
            val tile = hasContentDescription("Test phone", substring = true)
            ui.waitUntil(15000) { ui.onAllNodes(tile).fetchSemanticsNodes().isNotEmpty() }
            ui.onNode(tile).performClick()
            ui.onNodeWithContentDescription("Screenshot details").performClick()
            ui.onNodeWithText("16 × 16 pixels").assertIsDisplayed()
            ui.runOnUiThread { ui.activity.onBackPressedDispatcher.onBackPressed() }
            ui.onNodeWithText("Save").performClick()
            ui.waitUntil(15000) {
                ctx.contentResolver.query(collection, arrayOf(MediaStore.Images.Media._ID), nameQuery, arrayOf(file.name), null)?.use { it.moveToFirst() } == true
            }
            ui.onNodeWithText("Delete").performClick()
            ui.onNodeWithText("Cancel").performClick()
            ui.onNodeWithContentDescription("Back").performClick()
            ui.onNodeWithContentDescription("Profile").performClick()
            ui.onNodeWithText("This device").assertIsDisplayed()
            ui.runOnUiThread { ui.activity.onBackPressedDispatcher.onBackPressed() }
            ui.onNodeWithContentDescription("Upload screenshot").assertIsDisplayed()
        } finally {
            ctx.contentResolver.delete(collection, nameQuery, arrayOf(file.name))
            runBlocking { dao.deleteImage(owner, id, id) }
            file.delete()
        }
    }
}
