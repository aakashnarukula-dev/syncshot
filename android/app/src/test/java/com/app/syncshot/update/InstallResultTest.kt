package com.app.syncshot.update

import android.content.pm.PackageInstaller
import org.junit.Assert.assertEquals
import org.junit.Test

class InstallResultTest {
    private val release = UpdateRelease(23, "2.0.21", "", "ab".repeat(32))

    @Test fun cancelledOrFailedInstallCanRetryTheSameRelease() {
        for (status in listOf(
            PackageInstaller.STATUS_FAILURE_ABORTED,
            PackageInstaller.STATUS_FAILURE_STORAGE,
            PackageInstaller.STATUS_FAILURE,
        )) {
            val state = installResult(release, status) as UpdateState.Error
            assertEquals(release, state.release)
        }
    }

    @Test fun successfulInstallClearsTheCard() {
        assertEquals(UpdateState.Idle, installResult(release, PackageInstaller.STATUS_SUCCESS))
    }
}
