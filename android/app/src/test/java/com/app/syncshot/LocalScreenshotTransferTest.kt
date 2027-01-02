package com.app.syncshot

import com.app.syncshot.sync.LocalScreenshotTransfer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LocalScreenshotTransferTest {
    @Test
    fun discoveryDoesNotResolveHostnamesOrContactPublicAddresses() {
        assertEquals("192.168.1.20", LocalScreenshotTransfer.privateIpv4("192.168.1.20")?.hostAddress)
        assertEquals("10.0.0.20", LocalScreenshotTransfer.privateIpv4("10.0.0.20")?.hostAddress)
        for (host in listOf("syncshot.local", "192.168.1.256", "127.0.0.1", "8.8.8.8", "::1", "192.168.1.20:8000")) {
            assertNull(host, LocalScreenshotTransfer.privateIpv4(host))
        }
    }

    @Test
    fun onlyFixedSizeReceiverCapabilitiesAreAccepted() {
        assertTrue(LocalScreenshotTransfer.validToken("a".repeat(43) + "="))
        assertFalse(LocalScreenshotTransfer.validToken("short"))
        assertFalse(LocalScreenshotTransfer.validToken("a".repeat(42) + "\n="))
    }
}
