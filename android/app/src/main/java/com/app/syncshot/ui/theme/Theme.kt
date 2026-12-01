package com.app.syncshot.ui.theme

import android.animation.Animator
import android.animation.AnimatorListenerAdapter
import android.animation.ValueAnimator
import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.os.Handler
import android.os.Looper
import android.view.PixelCopy
import android.view.Window
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.ColorFilter
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.drawable.Drawable
import android.view.View
import android.view.animation.DecelerateInterpolator
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.*
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalView
import androidx.core.view.WindowCompat
import kotlin.math.hypot
import kotlin.math.max

private val Light = lightColorScheme(
    primary = Color(0xFF245CA6), onPrimary = Color.White,
    primaryContainer = Color(0xFFD8E6FF), onPrimaryContainer = Color(0xFF092C58),
    secondary = Color(0xFF505F75), onSecondary = Color.White,
    secondaryContainer = Color(0xFFDCE5F6), onSecondaryContainer = Color(0xFF263449),
    tertiary = Color(0xFF006B68), tertiaryContainer = Color(0xFFA5F1EB), onTertiaryContainer = Color(0xFF003735),
    background = Color(0xFFF8F9FF), onBackground = Color(0xFF191C20),
    surface = Color(0xFFF8F9FF), onSurface = Color(0xFF191C20),
    surfaceVariant = Color(0xFFDFE4ED), onSurfaceVariant = Color(0xFF424853),
    surfaceContainerLowest = Color.White, surfaceContainerLow = Color(0xFFF1F3FA),
    surfaceContainer = Color(0xFFEBEEF5), surfaceContainerHigh = Color(0xFFE5E8F0),
    surfaceContainerHighest = Color(0xFFDFE2EA), outline = Color(0xFF727884), outlineVariant = Color(0xFFC2C7D1),
    inversePrimary = Color(0xFFA8C8FF), surfaceTint = Color(0xFF245CA6),
)
private val Dark = darkColorScheme(
    primary = Color(0xFFA8C8FF), onPrimary = Color(0xFF003064),
    primaryContainer = Color(0xFF15477F), onPrimaryContainer = Color(0xFFD8E6FF),
    secondary = Color(0xFFB9C7DC), onSecondary = Color(0xFF233145),
    secondaryContainer = Color(0xFF39485C), onSecondaryContainer = Color(0xFFDCE5F6),
    tertiary = Color(0xFF86D5D0), tertiaryContainer = Color(0xFF00504D), onTertiaryContainer = Color(0xFFA5F1EB),
    background = Color(0xFF101318), onBackground = Color(0xFFE1E3EB),
    surface = Color(0xFF101318), onSurface = Color(0xFFE1E3EB),
    surfaceVariant = Color(0xFF424853), onSurfaceVariant = Color(0xFFC2C7D1),
    surfaceContainerLowest = Color(0xFF0B0E13), surfaceContainerLow = Color(0xFF181C22),
    surfaceContainer = Color(0xFF1D2128), surfaceContainerHigh = Color(0xFF272B32),
    surfaceContainerHighest = Color(0xFF32363D), outline = Color(0xFF8C929D), outlineVariant = Color(0xFF424853),
    inversePrimary = Color(0xFF245CA6), surfaceTint = Color(0xFFA8C8FF),
)

enum class Appearance { System, Light, Dark }
internal data class ThemeChoice(val mode: Appearance, val dark: Boolean, val select: (Appearance, Offset) -> Unit)
internal val LocalThemeChoice = staticCompositionLocalOf { ThemeChoice(Appearance.System, false) { _, _ -> } }

// Only the old pixels are overlaid. The live screen keeps its composition, focus and input.
private tailrec fun Context.activity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.activity()
    else -> null
}

private class ThemeReveal(private val view: View, private val window: Window?) {
    private var running: ValueAnimator? = null
    private var generation = 0
    fun cancel() { generation++; running?.cancel() }
    fun change(origin: Offset, animate: Boolean, apply: () -> Unit) {
        cancel()
        if (!animate || !ValueAnimator.areAnimatorsEnabled() || window == null ||
            !view.isAttachedToWindow || view.width == 0 || view.height == 0) {
            apply()
            return
        }
        // PixelCopy also captures hardware-backed gallery images without software redrawing.
        val request = generation
        val scale = minOf(1f, 1600f / max(view.width, view.height))
        val bitmap = Bitmap.createBitmap(max(1, (view.width * scale).toInt()), max(1, (view.height * scale).toInt()), Bitmap.Config.ARGB_8888)
        try {
            PixelCopy.request(window, bitmap, { result ->
                if (request == generation) {
                    apply()
                    if (result == PixelCopy.SUCCESS && view.isAttachedToWindow) show(bitmap, origin)
                }
            }, Handler(Looper.getMainLooper()))
        } catch (_: IllegalArgumentException) { apply() }
    }
    private fun show(bitmap: Bitmap, origin: Offset) {
        val radius = hypot(max(origin.x, view.width - origin.x), max(origin.y, view.height - origin.y))
        val paint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
        val mask = Path()
        var progress = 0f
        val overlay = object : Drawable() {
            override fun draw(canvas: Canvas) {
                mask.rewind()
                mask.fillType = Path.FillType.EVEN_ODD
                mask.addRect(0f, 0f, bounds.width().toFloat(), bounds.height().toFloat(), Path.Direction.CW)
                mask.addCircle(origin.x, origin.y, radius * progress, Path.Direction.CW)
                val saved = canvas.save()
                canvas.clipPath(mask)
                canvas.drawBitmap(bitmap, null, bounds, paint)
                canvas.restoreToCount(saved)
            }
            override fun setAlpha(alpha: Int) {}
            override fun setColorFilter(colorFilter: ColorFilter?) {}
            @Deprecated("Android Drawable API") override fun getOpacity() = PixelFormat.TRANSLUCENT
        }
        overlay.setBounds(0, 0, view.width, view.height)
        view.overlay.add(overlay)
        running = ValueAnimator.ofFloat(0f, 1f).apply {
            duration = 480
            interpolator = DecelerateInterpolator()
            addUpdateListener { progress = it.animatedValue as Float; overlay.invalidateSelf() }
            addListener(object : AnimatorListenerAdapter() {
                override fun onAnimationEnd(animation: Animator) { view.overlay.remove(overlay); running = null }
            })
            start()
        }
    }
}

@Composable
fun SsxTheme(content: @Composable () -> Unit) {
    val view = LocalView.current
    val prefs = remember(view) { view.context.getSharedPreferences("appearance", 0) }
    var mode by remember(prefs) { mutableStateOf(Appearance.entries.firstOrNull { it.name == prefs.getString("mode", null) } ?: Appearance.System) }
    val systemDark = isSystemInDarkTheme()
    fun isDark(choice: Appearance) = choice == Appearance.Dark || (choice == Appearance.System && systemDark)
    val dark = isDark(mode)
    val scheme = if (dark) Dark else Light
    val reveal = remember(view) { ThemeReveal(view.rootView, view.context.activity()?.window) }
    DisposableEffect(reveal) { onDispose { reveal.cancel() } }
    SideEffect {
        val window = view.context.activity()?.window
        if (window != null) {
            window.statusBarColor = scheme.surface.toArgb()
            window.navigationBarColor = scheme.surfaceContainer.toArgb()
            WindowCompat.getInsetsController(window, view).apply {
                isAppearanceLightStatusBars = !dark
                isAppearanceLightNavigationBars = !dark
            }
        }
    }
    val choice = remember(mode, systemDark, reveal) {
        ThemeChoice(mode, dark) { next, origin ->
            reveal.change(origin, isDark(next) != isDark(mode)) {
                mode = next
                prefs.edit().putString("mode", next.name).apply()
            }
        }
    }
    CompositionLocalProvider(LocalThemeChoice provides choice) {
        MaterialTheme(colorScheme = scheme, content = content)
    }
}
