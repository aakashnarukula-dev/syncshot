package com.app.syncshot.ui.theme

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

private val DarkScheme = darkColorScheme(primary = Color(0xFFADC8FF), onPrimary = Color(0xFF002E69))
private val LightScheme = lightColorScheme(primary = Color(0xFF185ABC), onPrimary = Color.White)

@Composable
fun SsxTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = if (isSystemInDarkTheme()) DarkScheme else LightScheme,
        content = content,
    )
}
