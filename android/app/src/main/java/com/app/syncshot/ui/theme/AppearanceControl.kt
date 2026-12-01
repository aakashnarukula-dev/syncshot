package com.app.syncshot.ui.theme

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.combinedClickable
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
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.unit.dp

private val Appearance.icon: Int
    get() = when (this) {
        Appearance.System -> R.drawable.symbol_brightness_auto
        Appearance.Light -> R.drawable.symbol_light_mode
        Appearance.Dark -> R.drawable.symbol_dark_mode
    }

@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun AppearanceButton() {
    val theme = LocalThemeChoice.current
    var center by remember { mutableStateOf(Offset.Zero) }
    val target = if (theme.dark) Appearance.Light else Appearance.Dark
    Box(
        modifier = Modifier.size(48.dp)
            .onGloballyPositioned { center = it.positionInWindow() + Offset(it.size.width / 2f, it.size.height / 2f) }
            .combinedClickable(
                role = Role.Switch,
                onClick = { theme.select(target, center) },
                onLongClickLabel = "Follow system theme",
                onLongClick = { if (theme.mode != Appearance.System) theme.select(Appearance.System, center) },
            )
            .semantics {
                stateDescription = if (theme.mode == Appearance.System) "Following system theme" else theme.mode.name
                toggleableState = ToggleableState(theme.dark)
            },
        contentAlignment = Alignment.Center,
    ) {
        Icon(painterResource(target.icon), contentDescription = "Switch to ${target.name.lowercase()} theme")
    }
}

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
                        Icon(painterResource(if (theme.mode == choice) R.drawable.symbol_check else choice.icon), null, Modifier.size(18.dp))
                        Text(choice.name, style = MaterialTheme.typography.labelMedium)
                    }
                }
            }
        }
    }
}
