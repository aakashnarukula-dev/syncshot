package com.app.syncshot.update

import android.animation.ValueAnimator
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.progressSemantics
import androidx.compose.material3.LocalContentColor
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathMeasure
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.sin

@Composable
internal fun WavyLoadingIndicator(modifier: Modifier = Modifier) {
    val color = LocalContentColor.current
    val phase = if (ValueAnimator.areAnimatorsEnabled()) {
        rememberInfiniteTransition(label = "Update loader").animateFloat(
            initialValue = 0f,
            targetValue = 1f,
            animationSpec = infiniteRepeatable(tween(1_400, easing = LinearEasing)),
            label = "Travel along wave",
        )
    } else null

    Spacer(modifier.progressSemantics().drawWithCache {
        val stroke = Stroke(width = size.minDimension * 0.095f, cap = StrokeCap.Round)
        val amplitude = size.minDimension * 0.067f
        val baseRadius = (size.minDimension - stroke.width) / 2f - amplitude
        val centerX = size.width / 2f
        val centerY = size.height / 2f
        val wave = Path()
        val sampleCount = 120
        for (sample in 0 until sampleCount) {
            val angle = 2 * PI * sample / sampleCount
            val radius = baseRadius + amplitude * cos(angle * 5).toFloat()
            val x = centerX + radius * cos(angle).toFloat()
            val y = centerY + radius * sin(angle).toFloat()
            if (sample == 0) wave.moveTo(x, y) else wave.lineTo(x, y)
        }
        wave.close()
        val measure = PathMeasure().apply { setPath(wave, forceClosed = true) }
        val segment = Path()

        onDrawBehind {
            // Only the visible segment changes per frame. Cache the full curve and stroke.
            val position = phase?.value ?: 0f
            val start = position * measure.length
            val lengthFraction = 0.43f + 0.13f * sin(2 * PI * position).toFloat()
            val end = start + lengthFraction * measure.length
            segment.rewind()
            measure.getSegment(start, minOf(end, measure.length), segment, startWithMoveTo = true)
            if (end > measure.length) {
                measure.getSegment(0f, end - measure.length, segment, startWithMoveTo = false)
            }
            drawPath(segment, color, style = stroke)
        }
    })
}
