package com.app.syncshot

import com.app.syncshot.sync.announcedUpdateVersion
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class UpdatePushTest {
    @Test fun acceptsOnlyNewerAppUpdates() {
        fun version(type: String, code: String) =
            announcedUpdateVersion(mapOf("type" to type, "versionCode" to code), installedVersion = 24)

        assertEquals(25L, version("app_update", "25"))
        assertNull(version("app_update", "24"))
        assertNull(version("app_update", "bad"))
        assertNull(version("app_update", "2147483648"))
        assertNull(version("screenshot", "25"))
    }
}
