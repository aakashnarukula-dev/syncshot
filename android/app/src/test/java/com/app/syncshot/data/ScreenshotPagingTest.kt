package com.app.syncshot.data

import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ScreenshotPagingTest {
    @Test
    fun refreshKeepsLoadedPagesAndWaitsForItsOwnSnapshot() = runBlocking {
        ScreenshotPaging.reset()
        try {
            ScreenshotPaging.loadMore()
            val before = ScreenshotPaging.request.value
            val refreshing = async(start = CoroutineStart.UNDISPATCHED) { ScreenshotPaging.refresh() }
            val requested = ScreenshotPaging.request.value

            assertEquals(before.limit, requested.limit)
            assertEquals(before.refreshId + 1, requested.refreshId)
            ScreenshotPaging.completeRefresh(before.refreshId)
            assertFalse(refreshing.isCompleted)

            ScreenshotPaging.completeRefresh(requested.refreshId)
            assertTrue(refreshing.await())
        } finally {
            ScreenshotPaging.reset()
        }
    }
}
