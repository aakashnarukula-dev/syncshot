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
    Surface(color = MaterialTheme.colorScheme.secondaryContainer) {
        Row(Modifier.fillMaxWidth().windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top + WindowInsetsSides.Horizontal)).padding(horizontal = 16.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Text(message, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
            when (state) {
                is UpdateState.Ready -> TextButton(onClick = { updates.install(activity) }) { Text("Install") }
                is UpdateState.Error -> TextButton(onClick = updates::check) { Text("Retry") }
                else -> Unit
            }
        }
    }
}

@Composable
internal fun CheckForUpdates(updates: AppUpdates) {
    val state by updates.state.collectAsStateWithLifecycle()
    OutlinedButton(onClick = updates::check, enabled = state !is UpdateState.Checking &&
        state !is UpdateState.Installing && state !is UpdateState.Downloading) {
        Text(when (state) {
            UpdateState.Checking -> "Checking for updates…"
            UpdateState.Current -> "Up to date · ${com.app.syncshot.BuildConfig.VERSION_NAME}"
            else -> "Check for updates · ${com.app.syncshot.BuildConfig.VERSION_NAME}"
        })
    }
}
