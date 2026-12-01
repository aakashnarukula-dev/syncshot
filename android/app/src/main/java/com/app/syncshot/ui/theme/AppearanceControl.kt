package com.app.syncshot.ui.theme

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.res.painterResource
import com.app.syncshot.R
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.ui.unit.dp

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AppearanceControl(modifier: Modifier = Modifier) {
    val theme = LocalThemeChoice.current
    Column(modifier, verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text("Appearance", style = MaterialTheme.typography.titleSmall)
        SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth()) {
            Appearance.entries.forEachIndexed { index, choice ->
                var center by remember { mutableStateOf(Offset.Zero) }
                SegmentedButton(
                    selected = theme.mode == choice,
                    onClick = { theme.select(choice, center) },
                    shape = SegmentedButtonDefaults.itemShape(index, Appearance.entries.size),
                    modifier = Modifier.weight(1f).onGloballyPositioned {
                        center = it.positionInWindow() + Offset(it.size.width / 2f, it.size.height / 2f)
                    },
                    icon = {},
                ) {
                    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        val icon = when (choice) {
                            Appearance.System -> painterResource(R.drawable.symbol_brightness_auto)
                            Appearance.Light -> painterResource(R.drawable.symbol_light_mode)
                            Appearance.Dark -> painterResource(R.drawable.symbol_dark_mode)
                        }
                        Icon(if (theme.mode == choice) painterResource(R.drawable.symbol_check) else icon, null, Modifier.size(18.dp))
                        Text(choice.name, style = MaterialTheme.typography.labelMedium)
                    }
                }
            }
        }
    }
}
