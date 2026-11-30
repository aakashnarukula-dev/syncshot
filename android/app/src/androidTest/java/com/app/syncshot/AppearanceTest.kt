package com.app.syncshot

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import com.app.syncshot.ui.theme.AppearanceControl
import com.app.syncshot.ui.theme.SsxTheme
import org.junit.Rule
import org.junit.Test

class AppearanceTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

    @Test fun explicitChoicesPersistWithoutResettingScreen() {
        val prefs = ui.activity.getSharedPreferences("appearance", 0)
        val previous = prefs.getString("mode", null)
        try {
            prefs.edit().remove("mode").commit()
            ui.setContent {
                SsxTheme {
                    var count by remember { mutableIntStateOf(0) }
                    Column {
                        AppearanceControl()
                        Button(onClick = { count++ }) { Text("Count $count") }
                        Text(if (MaterialTheme.colorScheme.surface.luminance() > 0.5) "Light surface" else "Dark surface")
                    }
                }
            }
            ui.onNodeWithText("System").assertIsSelected()
            ui.onNodeWithText("Count 0").performClick()
            for (name in listOf("Dark", "Light", "Dark", "System")) {
                ui.onNodeWithText(name).performClick()
                ui.waitUntil(5000) { prefs.getString("mode", null) == name }
                ui.onNodeWithText(name).assertIsSelected()
                if (name != "System") ui.onNodeWithText("$name surface").assertExists()
                ui.onNodeWithText("Count 1").assertExists()
            }
        } finally {
            prefs.edit().putString("mode", previous).commit()
        }
    }
}
