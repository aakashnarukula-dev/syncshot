package com.app.syncshot

import android.animation.ValueAnimator
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeDown
import com.app.syncshot.ui.RefreshableContent
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CompletableDeferred
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class RefreshableContentTest {
    @get:Rule val compose = createComposeRule()

    private val spinner = SemanticsMatcher.expectValue(
        SemanticsProperties.ProgressBarRangeInfo, ProgressBarRangeInfo.Indeterminate,
    )

    @Test fun immediateGridRefreshShowsSpinnerAndThenHidesIt() {
        val refreshes = AtomicInteger()
        compose.mainClock.autoAdvance = false
        compose.setContent {
            MaterialTheme {
                RefreshableContent(onRefresh = { refreshes.incrementAndGet() }) {
                    LazyVerticalGrid(GridCells.Fixed(2), Modifier.fillMaxSize().testTag("content")) {
                        item { Text("Screenshot") }
                    }
                }
            }
        }

        pullToRefresh(refreshes)
        compose.mainClock.advanceTimeBy(160)
        // Reduced motion intentionally skips the minimum display interval.
        if (ValueAnimator.areAnimatorsEnabled()) compose.onNode(spinner).assertIsDisplayed()
        else compose.onNode(spinner).assertDoesNotExist()
        compose.mainClock.advanceTimeBy(800)
        compose.onNode(spinner).assertDoesNotExist()
        assertEquals(1, refreshes.get())
    }

    @Test fun listRefreshKeepsSpinningUntilTheRequestCompletes() {
        val refreshes = AtomicInteger()
        val response = CompletableDeferred<Unit>()
        compose.mainClock.autoAdvance = false
        compose.setContent {
            MaterialTheme {
                RefreshableContent(onRefresh = {
                    refreshes.incrementAndGet()
                    response.await()
                }) {
                    LazyColumn(Modifier.fillMaxSize().testTag("content")) {
                        item { Text("Clipboard entry") }
                    }
                }
            }
        }

        pullToRefresh(refreshes)
        compose.mainClock.advanceTimeBy(800)
        compose.onNode(spinner).assertIsDisplayed()
        compose.onNodeWithTag("content").performTouchInput { swipeDown() }
        compose.mainClock.advanceTimeBy(800)
        assertEquals(1, refreshes.get())
        compose.runOnIdle { response.complete(Unit) }
        compose.mainClock.advanceTimeBy(800)
        compose.onNode(spinner).assertDoesNotExist()
    }

    private fun pullToRefresh(refreshes: AtomicInteger) {
        compose.onNodeWithTag("content").performTouchInput { swipeDown() }
        compose.mainClock.advanceTimeUntil(2_000) { refreshes.get() > 0 }
    }
}
