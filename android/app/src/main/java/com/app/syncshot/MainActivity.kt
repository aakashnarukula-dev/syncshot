package com.app.syncshot

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.ReportDrawn
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.key
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.Lifecycle
import androidx.core.content.ContextCompat
import com.app.syncshot.data.ImageAccess
import com.app.syncshot.data.FirebaseRepo
import com.google.firebase.Firebase
import com.google.firebase.auth.auth
import com.app.syncshot.sync.SyncService
import com.app.syncshot.sync.Fcm
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import com.app.syncshot.ui.LoginScreen
import com.app.syncshot.ui.RootScreen
import com.app.syncshot.ui.theme.SsxTheme

class MainActivity : ComponentActivity() {
    private val updates get() = (application as SsxApp).updates

    private val systemInstaller = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        updates.finishInstaller()
    }

    override fun onResume() {
        super.onResume()
        updates.resume(this) { systemInstaller.launch(it) }
    }

    override fun onNewIntent(intent: android.content.Intent) {
        super.onNewIntent(intent)
        updates.acceptTap(intent)
    }

    override fun onPause() {
        updates.pause(this)
        super.onPause()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        updates.acceptTap(intent)
        lifecycleScope.launch(Dispatchers.IO) {
            Fcm.subscribeToUpdates()
        }
        setContent {
            SsxTheme {
                Surface(Modifier.fillMaxSize()) {
                    val ctx = LocalContext.current
                    // Auth state is read synchronously from the persisted session;
                    // pre-OTP anonymous sessions are discarded.
                    var owner by remember { mutableStateOf(FirebaseRepo.uid.takeIf { FirebaseRepo.purgeAnonymousAndCheck() }) }

                    // React to sign-out from anywhere — the Profile "sign out" and
                    // remote per-device revocation (SyncService) both clear auth, and
                    // this routes the UI back to sign-in.
                    DisposableEffect(Unit) {
                        val listener = com.google.firebase.auth.FirebaseAuth.AuthStateListener { fa ->
                            owner = fa.currentUser?.takeUnless { it.isAnonymous }?.uid
                        }
                        Firebase.auth.addAuthStateListener(listener)
                        onDispose { Firebase.auth.removeAuthStateListener(listener) }
                    }

                    // The foreground service also receives remote screenshots, so it
                    // runs while signed in even when media access is declined. Its
                    // MediaStore observer is permission-gated internally; starting it
                    // here must never crash on a denied runtime permission.
                    androidx.compose.foundation.layout.Column(Modifier.fillMaxSize()) {
                        com.app.syncshot.update.UpdateBanner(updates, this@MainActivity)
                        val uid = owner
                        if (uid != null) key(uid) {
                            com.app.syncshot.ui.AccountGate { verifiedAccess ->
                                LifecycleResumeEffect(verifiedAccess) {
                                    if (verifiedAccess) SyncService.start(ctx)
                                    onPauseOrDispose { }
                                }
                                val lifecycle = LocalLifecycleOwner.current.lifecycle
                                // Ask for runtime permissions only once the user is in, so
                                // they don't clutter the sign-in (Truecaller consent) screen.
                                RequestPermissions(onMediaPermissionGranted = { granted ->
                                    // A service started before the permission result skipped
                                    // MediaStore observing. Starting it again lets its
                                    // onStartCommand attach the observer now that access is
                                    // available; this is a no-op when it was already attached.
                                    if (granted && verifiedAccess && lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
                                        SyncService.start(ctx)
                                    }
                                })
                                RootScreen(uid, onSignedOut = { owner = null })
                            }
                        } else {
                            LoginScreen(onSignedIn = { owner = FirebaseRepo.uid })
                            ReportDrawn()
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun RequestPermissions(onMediaPermissionGranted: (Boolean) -> Unit) {
    val ctx = LocalContext.current
    val launcher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { onMediaPermissionGranted(ImageAccess.granted(ctx)) }
    LaunchedEffect(Unit) {
        val prefs = ctx.getSharedPreferences("app-updates", Context.MODE_PRIVATE)
        val askNotifications = Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED &&
            !prefs.getBoolean("askedForNotifications", false)
        val permissions = buildList {
            if (!ImageAccess.granted(ctx)) addAll(ImageAccess.permissions())
            if (askNotifications) add(Manifest.permission.POST_NOTIFICATIONS)
        }
        if (permissions.isEmpty()) {
            onMediaPermissionGranted(true)
        } else {
            if (askNotifications) prefs.edit().putBoolean("askedForNotifications", true).apply()
            launcher.launch(permissions.toTypedArray())
        }
    }
}
