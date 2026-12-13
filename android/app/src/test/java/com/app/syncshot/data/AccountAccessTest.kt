package com.app.syncshot.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class AccountAccessTest {
    @Test fun disk_entry_is_bound_to_its_owner_and_expires_after_a_short_launch_window() {
        val access = AccountAccess.Verified("owner", Long.MAX_VALUE, checkedAt = 60_000)
        assertEquals(360_000L, access.launchAccessUntil("owner", 120_000))
        assertNull(access.launchAccessUntil("other", 120_000))
        assertNull(access.launchAccessUntil("owner", 360_000))
        assertNull(access.launchAccessUntil("owner", 59_999))
    }

    @Test fun a_trial_expiry_overrides_the_cached_launch_window() {
        val access = AccountAccess.Verified("owner", expiresAt = 90_000, checkedAt = 60_000)
        assertEquals(90_000L, access.launchAccessUntil("owner", 75_000))
        assertNull(access.launchAccessUntil("owner", 90_000))
    }
}
