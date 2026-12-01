package com.app.syncshot.ui

import android.animation.ValueAnimator
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp

@Composable
internal fun StartupGallery() {
    Column(Modifier.fillMaxSize()) {
        AppHeader()
        GalleryShimmer(Modifier.weight(1f))
        LibraryNavigation(tab = 0, onSelect = {}, onUpload = {}, enabled = false)
    }
}

@Composable
internal fun GalleryShimmer(modifier: Modifier = Modifier) {
    val base = MaterialTheme.colorScheme.surfaceContainerHigh
    val highlight = MaterialTheme.colorScheme.surfaceContainerHighest
    val phase = if (ValueAnimator.areAnimatorsEnabled()) {
        rememberInfiniteTransition(label = "Gallery shimmer").animateFloat(
            initialValue = 0f,
            targetValue = 1f,
            animationSpec = infiniteRepeatable(tween(1_300, easing = LinearEasing)),
            label = "Shimmer position",
        )
    } else null
    val colors = listOf(base, highlight, base)
    val tile = Modifier.aspectRatio(1f).clip(RoundedCornerShape(10.dp)).drawBehind {
        if (phase == null) {
            drawRect(base)
        } else {
            val center = size.width * (phase.value * 2f - 0.5f)
            val halfWidth = size.width * 0.45f
            drawRect(Brush.horizontalGradient(colors, startX = center - halfWidth, endX = center + halfWidth))
        }
    }
    LazyVerticalGrid(
        columns = GridCells.Adaptive(112.dp),
        modifier = modifier.fillMaxSize().semantics {
            contentDescription = "Loading screenshots"
            progressBarRangeInfo = ProgressBarRangeInfo.Indeterminate
        },
        userScrollEnabled = false,
        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        items(24, contentType = { "placeholder" }) { Box(tile) }
    }
}
