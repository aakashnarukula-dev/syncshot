package com.app.syncshot.ui

import android.animation.ValueAnimator
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private const val MinimumRefreshIndicatorMillis = 350L

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun RefreshableContent(
    modifier: Modifier = Modifier,
    onRefresh: suspend () -> Unit,
    content: @Composable BoxScope.() -> Unit,
) {
    var refreshing by remember { mutableStateOf(false) }

    // Publish the refreshing state to Material before starting work that could finish immediately.
    LaunchedEffect(refreshing) {
        if (!refreshing) return@LaunchedEffect
        val minimumVisibility = launch {
            if (ValueAnimator.areAnimatorsEnabled()) delay(MinimumRefreshIndicatorMillis)
        }
        try {
            onRefresh()
            minimumVisibility.join()
        } finally {
            refreshing = false
        }
    }

    PullToRefreshBox(
        isRefreshing = refreshing,
        onRefresh = { refreshing = true },
        modifier = modifier,
        content = content,
    )
}
