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
            ScreenshotPaging.pageApplied(ScreenshotPaging.request.value, more = true)
            ScreenshotPaging.loadMore()
            val before = ScreenshotPaging.request.value
            val refreshing = async(start = CoroutineStart.UNDISPATCHED) { ScreenshotPaging.refresh() }
            val requested = ScreenshotPaging.request.value

            assertEquals(before.limit, requested.limit)
            assertEquals(before.refreshId + 1, requested.refreshId)
            ScreenshotPaging.pageApplied(before, more = true)
            ScreenshotPaging.pageApplied(requested.copy(limit = ScreenshotPaging.PAGE), more = true)
            assertFalse(refreshing.isCompleted)

            ScreenshotPaging.pageApplied(requested, more = true)
            assertTrue(refreshing.await())
        } finally {
            ScreenshotPaging.reset()
        }
    }

    @Test
    fun repeatedScrollEventsQueueOnlyOnePageAndStopAtTheEnd() {
        ScreenshotPaging.reset()
        try {
            val first = ScreenshotPaging.request.value
            repeat(5) { ScreenshotPaging.loadMore() }
            assertEquals(first, ScreenshotPaging.request.value)

            ScreenshotPaging.pageApplied(first, more = true)
            val second = ScreenshotPaging.request.value
            assertEquals(first.limit + ScreenshotPaging.PAGE, second.limit)
            repeat(5) { ScreenshotPaging.loadMore() }
            assertEquals(second, ScreenshotPaging.request.value)

            ScreenshotPaging.pageApplied(first, more = true)
            assertEquals(second, ScreenshotPaging.request.value)
            ScreenshotPaging.pageApplied(second, more = false)
            repeat(5) { ScreenshotPaging.loadMore() }
            assertEquals(second, ScreenshotPaging.request.value)
        } finally {
            ScreenshotPaging.reset()
        }
    }
}
