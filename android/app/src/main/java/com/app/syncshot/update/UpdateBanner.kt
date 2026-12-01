package com.app.syncshot.update

import android.app.Activity
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle

@Composable
internal fun UpdateBanner(updates: AppUpdates, activity: Activity) {
    val state by updates.state.collectAsStateWithLifecycle()
    UpdateBannerContent(
        state = state,
        onInstall = { updates.install(activity) },
        onConfirm = { updates.confirmInstall(activity) },
        onCheck = updates::check,
    )
}

@Composable
internal fun UpdateBannerContent(
    state: UpdateState,
    onInstall: () -> Unit,
    onConfirm: () -> Unit,
    onCheck: () -> Unit,
) {
    val (title, detail) = when (state) {
        is UpdateState.Available -> "Update available" to "SyncShot ${state.release.name}"
        is UpdateState.Downloading -> "Preparing update" to "SyncShot ${state.release.name}"
        is UpdateState.Installing -> "Installing update" to "SyncShot ${state.release.name}"
        is UpdateState.Confirming -> "Confirm update" to "Continue in Android’s installer."
        is UpdateState.Error -> "Update couldn’t finish" to state.message
        else -> return
    }
    val colors = MaterialTheme.colorScheme
    val failed = state is UpdateState.Error
    Surface(
        modifier = Modifier.fillMaxWidth()
            .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top + WindowInsetsSides.Horizontal))
            .padding(horizontal = 12.dp, vertical = 8.dp),
        shape = MaterialTheme.shapes.large,
        color = if (failed) colors.errorContainer else colors.primaryContainer,
        contentColor = if (failed) colors.onErrorContainer else colors.onPrimaryContainer,
    ) {
        Row(
            modifier = Modifier.padding(16.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f)) {
                Text(title, Modifier.semantics { liveRegion = LiveRegionMode.Polite }, style = MaterialTheme.typography.titleMedium)
                Text(detail, style = MaterialTheme.typography.bodyMedium)
                if (state is UpdateState.Available && state.release.notes.isNotBlank()) {
                    Text(state.release.notes, style = MaterialTheme.typography.bodySmall, maxLines = 3, overflow = TextOverflow.Ellipsis)
                }
            }
            when (state) {
                is UpdateState.Available -> Button(onClick = onInstall) { Text("Install") }
                is UpdateState.Confirming -> Button(onClick = onConfirm) { Text("Continue") }
                is UpdateState.Error -> Button(onClick = if (state.release == null) onCheck else onInstall) { Text("Retry") }
                is UpdateState.Downloading -> {
                    val size = Modifier.size(24.dp)
                    if (state.percent >= 0) {
                        CircularProgressIndicator(progress = { state.percent / 100f }, modifier = size, strokeWidth = 3.dp)
                    } else {
                        CircularProgressIndicator(modifier = size, strokeWidth = 3.dp)
                    }
                }
                is UpdateState.Installing -> CircularProgressIndicator(modifier = Modifier.size(24.dp), strokeWidth = 3.dp)
                else -> Unit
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
        enabled = state !is UpdateState.Checking && state !is UpdateState.Installing &&
            state !is UpdateState.Downloading && state !is UpdateState.Confirming,
    ) {
        Text(when (state) {
            UpdateState.Checking -> "Checking for updates…"
            UpdateState.Current -> "SyncShot is up to date · ${com.app.syncshot.BuildConfig.VERSION_NAME}"
            else -> "Check for updates · ${com.app.syncshot.BuildConfig.VERSION_NAME}"
        })
    }
}
