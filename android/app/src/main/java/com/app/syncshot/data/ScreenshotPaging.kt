package com.app.syncshot.data

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.withTimeoutOrNull

/** Shared cursor for the paged screenshot listener. The grid (UI) bumps the cap as
 *  the user scrolls near the end; SyncService observes [request] and re-subscribes
 *  the Firestore listener at the new size. Process-global so the UI and the
 *  foreground service share one value. */
object ScreenshotPaging {
    /** Enough to fill the viewport + a small buffer without pulling everything. */
    const val PAGE: Long = 40

    data class Request(val limit: Long = PAGE, val refreshId: Long = 0)

    private val requests = MutableStateFlow(Request())
    private val completedRefresh = MutableStateFlow(0L)
    val request = requests.asStateFlow()
    private var waitingForPage = true
    private var hasMore = false
    private var nextPageRequested = false

    /** Pull the next page in (scrolled near the end). */
    @Synchronized
    fun loadMore() {
        if (waitingForPage) {
            nextPageRequested = true
        } else if (hasMore) {
            waitingForPage = true
            requests.update { it.copy(limit = it.limit + PAGE) }
        }
    }

    /** Keep the current page while waiting for a server snapshot and its Room transaction. */
    suspend fun refresh(): Boolean {
        val id = synchronized(this) {
            waitingForPage = true
            requests.update { it.copy(refreshId = it.refreshId + 1) }
            requests.value.refreshId
        }
        return withTimeoutOrNull(8_000) { completedRefresh.first { it >= id } } != null
    }

    @Synchronized
    fun pageApplied(applied: Request, more: Boolean) {
        if (requests.value != applied) return
        waitingForPage = false
        hasMore = more
        completedRefresh.update { maxOf(it, applied.refreshId) }
        if (nextPageRequested) {
            nextPageRequested = false
            loadMore()
        }
    }

    /** Start a new service session from the first page. */
    @Synchronized
    fun reset() {
        waitingForPage = true
        hasMore = false
        nextPageRequested = false
        requests.update { Request(refreshId = it.refreshId + 1) }
    }
}
