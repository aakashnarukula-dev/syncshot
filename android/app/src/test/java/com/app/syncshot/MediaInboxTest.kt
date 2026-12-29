package com.app.syncshot

import com.app.syncshot.sync.MediaInbox
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ScreenshotDetectionTest {
    @Test fun detectsDeviceFoldersWithoutUploadingOrdinaryPhotosOrExports() {
        assertTrue(MediaInbox.isCapture("Pictures/Screenshots/", null, "image.png"))
        assertTrue(MediaInbox.isCapture("DCIM/", "Screenshots", "Samsung.jpg"))
        assertTrue(MediaInbox.isCapture("Pictures/", null, "Screenshot_2026.png"))
        assertFalse(MediaInbox.isCapture("DCIM/Camera/", "Camera", "IMG_1.jpg"))
        assertFalse(MediaInbox.isCapture("Download/", null, "Screenshot_1.png"))
        assertFalse(MediaInbox.isCapture("Pictures/SyncShot/", "SyncShot", "saved.png"))
    }
}
