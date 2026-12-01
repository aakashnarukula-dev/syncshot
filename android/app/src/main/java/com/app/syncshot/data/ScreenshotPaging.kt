package com.app.syncshot.data

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.flow.updateAndGet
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

    /** Pull the next page in (scrolled near the end). */
    fun loadMore() = requests.update { it.copy(limit = it.limit + PAGE) }

    /** Keep the current page while waiting for a server snapshot and its Room transaction. */
    suspend fun refresh(): Boolean {
        val id = requests.updateAndGet { it.copy(refreshId = it.refreshId + 1) }.refreshId
        return withTimeoutOrNull(8_000) { completedRefresh.first { it >= id } } != null
    }

    fun completeRefresh(id: Long) = completedRefresh.update { maxOf(it, id) }

    /** Start a new service session from the first page. */
    fun reset() = requests.update { it.copy(limit = PAGE) }
}
