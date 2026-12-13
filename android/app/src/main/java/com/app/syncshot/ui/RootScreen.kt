package com.app.syncshot.ui

import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.FastOutLinearInEasing
import androidx.compose.animation.core.LinearOutSlowInEasing
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.activity.compose.BackHandler
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.app.syncshot.R
import com.app.syncshot.data.FirebaseRepo
import com.app.syncshot.data.IncompleteScreenshotException
import com.app.syncshot.ui.theme.AppearanceButton
import com.app.syncshot.ui.theme.LocalThemeChoice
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
    BackHandler(!showProfile && tab == 1) { tab = 0 }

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
                            val file = com.app.syncshot.data.ImageFiles.stageUpload(ctx, uri)
                            try {
                                FirebaseRepo.publishScreenshot(ctx, file, manual = true, owner = owner)
                            } finally {
                                file.delete()
                            }
                        }
                    }
                    result.exceptionOrNull()?.let { failure ->
                        if (failure is kotlinx.coroutines.CancellationException) throw failure
                        failures++
                        reason = when (failure) {
                            is IllegalArgumentException, is IncompleteScreenshotException -> failure.message
                            else -> null
                        }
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

    val header: @Composable () -> Unit = { AppHeader(onProfile = { showProfile = true }) }
    val navigation: @Composable () -> Unit = {
        LibraryNavigation(
            tab = tab,
            onSelect = { tab = it },
            onUpload = {
                pickMedia.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
            },
        )
    }
    val forward = if (LocalLayoutDirection.current == LayoutDirection.Rtl) -1 else 1
    Scaffold(contentWindowInsets = WindowInsets(0, 0, 0, 0)) { pad ->
        AnimatedContent(
            targetState = showProfile,
            modifier = Modifier.fillMaxSize().padding(pad),
            transitionSpec = {
                val direction = if (targetState) forward else -forward
                val enter = slideInHorizontally(tween(180, easing = LinearOutSlowInEasing)) { it / 5 * direction } +
                    fadeIn(tween(150))
                val exit = slideOutHorizontally(tween(180, easing = FastOutLinearInEasing)) { -it / 8 * direction } +
                    fadeOut(tween(140))
                enter togetherWith exit
            },
            label = "Profile navigation",
        ) { profile ->
            if (profile) {
                ProfileScreen(onSignedOut = onSignedOut, onBack = { showProfile = false })
            } else {
                screenState.SaveableStateProvider(tab) {
                    if (tab == 0) {
                        GalleryScreen(owner, header, navigation)
                    } else {
                        Column(Modifier.fillMaxSize()) {
                            header()
                            Box(Modifier.weight(1f)) { ClipboardScreen(embedded = true) }
                            navigation()
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun AppHeader(onProfile: (() -> Unit)? = null) {
    val titleStyle = MaterialTheme.typography.titleLarge
    val logoSize = with(LocalDensity.current) { titleStyle.fontSize.toDp() }
    TopAppBar(
        title = {
            Text("SyncShot", style = titleStyle, fontSize = 18.sp, fontWeight = FontWeight.Bold)
        },
        navigationIcon = {
            Icon(
                painterResource(R.drawable.ic_syncshot),
                contentDescription = null,
                modifier = Modifier.padding(start = 16.dp, end = 8.dp).size(logoSize),
                tint = if (LocalThemeChoice.current.dark) Color.White else MaterialTheme.colorScheme.onSurface,
            )
        },
        actions = {
            AppearanceButton()
            IconButton(enabled = onProfile != null, onClick = { onProfile?.invoke() }) {
                Icon(painterResource(R.drawable.symbol_account_circle_fill1), "Profile")
            }
        },
    )
}
