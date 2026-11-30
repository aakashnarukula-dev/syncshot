package com.app.syncshot.ui

import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.AccountCircle
import androidx.compose.material.icons.rounded.CloudUpload
import androidx.compose.material3.Icon
import androidx.activity.compose.BackHandler
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.FilledTonalIconButton
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.unit.dp
import com.app.syncshot.R
import com.app.syncshot.data.FirebaseRepo
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable
fun RootScreen(owner: String, onSignedOut: () -> Unit) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()

    val screenState = rememberSaveableStateHolder()
    var tab by rememberSaveable(owner) { mutableStateOf(0) }
    var showProfile by rememberSaveable(owner) { mutableStateOf(false) }
    // GalleryScreen raises this when an image is opened; chrome hides while true.
    var viewerOpen by remember { mutableStateOf(false) }

    BackHandler(!showProfile && !viewerOpen && tab == 1) { tab = 0 }

    // The header's upload action: import an image and publish it as a screenshot
    // (same behavior the old gallery "+" had — only the glyph changed).
    val pickMedia = rememberLauncherForActivityResult(
        ActivityResultContracts.PickMultipleVisualMedia()
    ) { uris ->
        if (uris.isNotEmpty()) {
            scope.launch {
                var failures = 0
                var reason: String? = null
                for (uri in uris) {
                    val result = withContext(Dispatchers.IO) {
                        runCatching {
                            check(FirebaseRepo.uid == owner) { "Account changed. Choose the images again." }
                            val bytes = com.app.syncshot.data.ImageFiles.readUpload(ctx, uri)
                            FirebaseRepo.publishScreenshot(ctx, bytes, manual = true, owner = owner)
                        }
                    }
                    result.exceptionOrNull()?.let { failure ->
                        if (failure is kotlinx.coroutines.CancellationException) throw failure
                        failures++
                        reason = (failure as? IllegalArgumentException)?.message
                    }
                }
                val message = when {
                    failures == 0 -> if (uris.size == 1) "Image added" else "${uris.size} images added"
                    failures == 1 && uris.size == 1 -> reason ?: "Could not add image. Check your connection and try again."
                    else -> "${uris.size - failures} of ${uris.size} images added. Retry the remaining images."
                }
                Toast.makeText(ctx, message, Toast.LENGTH_LONG).show()
            }
        }
    }

    Scaffold(contentWindowInsets = WindowInsets(0, 0, 0, 0)) { pad ->
        Box(Modifier.fillMaxSize().padding(pad)) {
            if (showProfile) {
                ProfileScreen(onSignedOut = onSignedOut, onBack = { showProfile = false })
            } else {
                Column(Modifier.fillMaxSize()) {
                    if (!viewerOpen) {
                        AppHeader(
                            onUpload = {
                                pickMedia.launch(
                                    PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)
                                )
                            },
                            onProfile = { showProfile = true },
                        )
                    }
                    Box(Modifier.fillMaxWidth().weight(1f)) {
                        screenState.SaveableStateProvider(tab) {
                            if (tab == 0) GalleryScreen(owner, onViewerOpenChange = { viewerOpen = it })
                            else ClipboardScreen(embedded = true)
                        }
                    }
                    if (!viewerOpen) LibraryNavigation(tab) { tab = it }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun AppHeader(onUpload: () -> Unit, onProfile: () -> Unit) {
    TopAppBar(
        title = { Text("SyncShot", style = MaterialTheme.typography.titleLarge) },
        navigationIcon = {
            Icon(painterResource(R.drawable.ic_syncshot), null,
                Modifier.padding(start = 12.dp, end = 6.dp).size(32.dp), tint = MaterialTheme.colorScheme.primary)
        },
        actions = {
            FilledTonalIconButton(onClick = onUpload) { Icon(Icons.Rounded.CloudUpload, "Upload screenshot") }
            IconButton(onClick = onProfile) { Icon(Icons.Rounded.AccountCircle, "Profile") }
        },
    )
}
