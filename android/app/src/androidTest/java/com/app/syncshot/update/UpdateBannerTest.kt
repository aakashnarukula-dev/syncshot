package com.app.syncshot.update

import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class UpdateBannerTest {
    @get:Rule val compose = createComposeRule()

    @Test fun installAndAndroidConfirmationHaveDistinctActions() {
        val release = UpdateRelease(23, "2.0.21", "", "ab".repeat(32))
        val state = mutableStateOf<UpdateState>(UpdateState.Available(release))
        var confirmations = 0
        compose.setContent {
            MaterialTheme {
                UpdateBannerContent(
                    state = state.value,
                    onInstall = { state.value = UpdateState.Downloading(release, 40) },
                    onConfirm = { confirmations++ },
                    onCheck = {},
                )
            }
        }

        compose.onNodeWithText("Update available").assertIsDisplayed()
        compose.onNodeWithText("SyncShot 2.0.21").assertIsDisplayed()
        compose.onNodeWithText("Install").performClick()
        compose.onNodeWithText("Preparing update").assertIsDisplayed()
        compose.onNodeWithText("Install").assertDoesNotExist()

        compose.runOnIdle { state.value = UpdateState.Confirming(release) }
        compose.onNodeWithText("Confirm update").assertIsDisplayed()
        compose.onNodeWithText("Continue").performClick()
        compose.runOnIdle { assertEquals(1, confirmations) }
    }

    @Test fun installingShowsAccessibleIndeterminateProgress() {
        val release = UpdateRelease(23, "2.0.21", "", "ab".repeat(32))
        compose.setContent {
            MaterialTheme {
                UpdateBannerContent(UpdateState.Installing(release), {}, {}, {})
            }
        }

        compose.onNodeWithText("Installing update").assertIsDisplayed()
        compose.onNode(SemanticsMatcher.expectValue(
            SemanticsProperties.ProgressBarRangeInfo, ProgressBarRangeInfo.Indeterminate,
        )).assertIsDisplayed()
    }
}
