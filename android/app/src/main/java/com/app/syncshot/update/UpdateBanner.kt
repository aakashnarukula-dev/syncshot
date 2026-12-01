package com.app.syncshot.update

import android.app.Activity
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle

@Composable
internal fun UpdateBanner(updates: AppUpdates, activity: Activity) {
    val state by updates.state.collectAsStateWithLifecycle()
    val message = when (val current = state) {
        is UpdateState.Downloading -> "Downloading SyncShot ${current.name}" + if (current.percent >= 0) " · ${current.percent}%" else "…"
        is UpdateState.Ready -> "SyncShot ${current.release.name} is ready to install."
        is UpdateState.Installing -> "Installing SyncShot ${current.release.name}…"
        is UpdateState.Error -> current.message
        else -> return
    }
    val colors = MaterialTheme.colorScheme
    Surface(color = if (state is UpdateState.Error) colors.errorContainer else colors.secondaryContainer) {
        Column(Modifier.fillMaxWidth().windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top + WindowInsetsSides.Horizontal)).padding(horizontal = 16.dp, vertical = 8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(message, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
                when (state) {
                    is UpdateState.Ready -> FilledTonalButton(onClick = { updates.install(activity) }) { Text("Install") }
                    is UpdateState.Error -> TextButton(onClick = updates::check) { Text("Retry") }
                    else -> Unit
                }
            }
            val current = state
            if (current is UpdateState.Downloading || current is UpdateState.Installing) {
                Spacer(Modifier.height(6.dp))
                if (current is UpdateState.Downloading && current.percent >= 0) {
                    LinearProgressIndicator(progress = { current.percent.coerceIn(0, 100) / 100f }, modifier = Modifier.fillMaxWidth())
                } else LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
            }
        }
    }
}

@Composable
internal fun CheckForUpdates(updates: AppUpdates, modifier: Modifier = Modifier) {
    val state by updates.state.collectAsStateWithLifecycle()
    OutlinedButton(
        onClick = updates::check,
        modifier = modifier,
        enabled = state !is UpdateState.Checking && state !is UpdateState.Installing && state !is UpdateState.Downloading,
    ) {
        Text(when (state) {
            UpdateState.Checking -> "Checking for updates…"
            UpdateState.Current -> "SyncShot is up to date · ${com.app.syncshot.BuildConfig.VERSION_NAME}"
            else -> "Check for updates · ${com.app.syncshot.BuildConfig.VERSION_NAME}"
        })
    }
}
