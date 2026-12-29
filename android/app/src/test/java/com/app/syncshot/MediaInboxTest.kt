package com.app.syncshot

import com.app.syncshot.sync.MediaInbox
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ScreenshotDetectionTest {
    @Test fun onlyBoundedRasterPreviewsAreAllowed() {
        val preview = "data:image/webp;base64,YQ=="
        assertTrue(com.app.syncshot.data.inlinePreview(preview) == preview)
        assertTrue(com.app.syncshot.data.inlinePreview(preview + "A".repeat(22000)) == null)
        assertTrue(com.app.syncshot.data.inlinePreview("data:image/svg+xml;base64,YQ==") == null)
        assertTrue(com.app.syncshot.data.inlinePreview("data:image/jpeg;base64,?") == null)
    }

    @Test fun detectsDeviceFoldersWithoutUploadingOrdinaryPhotosOrExports() {
        assertTrue(MediaInbox.isCapture("Pictures/Screenshots/", null, "image.png"))
        assertTrue(MediaInbox.isCapture("DCIM/", "Screenshots", "Samsung.jpg"))
        assertTrue(MediaInbox.isCapture("Pictures/", null, "Screenshot_2026.png"))
        assertFalse(MediaInbox.isCapture("DCIM/Camera/", "Camera", "IMG_1.jpg"))
        assertTrue(MediaInbox.isCapture("/storage/emulated/0/Pictures/Screenshot_1.png", "Pictures", "Screenshot_1.png"))
        assertFalse(MediaInbox.isCapture("/storage/emulated/0/Download/Screenshot_1.png", "Download", "Screenshot_1.png"))
        assertFalse(MediaInbox.isCapture("Pictures/NotScreenshots/", "NotScreenshots", "private.png"))
        assertFalse(MediaInbox.isCapture("Download/", null, "Screenshot_1.png"))
        assertFalse(MediaInbox.isCapture("Pictures/SyncShot/", "SyncShot", "saved.png"))
    }
}
