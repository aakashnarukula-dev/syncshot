package com.app.syncshot.ui

import android.text.format.DateUtils
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Card
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.res.painterResource
import com.app.syncshot.R
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.painter.Painter
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.app.syncshot.data.DeviceDoc
import com.app.syncshot.data.FirebaseRepo
import com.app.syncshot.data.GoogleAuth
import com.app.syncshot.data.Prefs
import com.app.syncshot.data.db.AppDb
import com.app.syncshot.sync.SyncService
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Device and account controls for the signed-in user. */
@Composable
fun ProfileScreen(onSignedOut: () -> Unit, onBack: (() -> Unit)? = null) {
    if (onBack != null) BackHandler(onBack = onBack)
    val ctx = LocalContext.current
    var fullAccess by remember { mutableStateOf(com.app.syncshot.data.ImageAccess.full(ctx)) }
    androidx.lifecycle.compose.LifecycleResumeEffect(ctx) {
        fullAccess = com.app.syncshot.data.ImageAccess.full(ctx)
        onPauseOrDispose { }
    }
    val scope = rememberCoroutineScope()
    val prefs = remember(ctx) { Prefs(ctx) }
    val auth = remember { com.google.firebase.auth.FirebaseAuth.getInstance() }
    var accountLabel by remember(auth) { mutableStateOf(auth.currentUser?.email ?: FirebaseRepo.phoneNumber) }
    var googleLinked by remember { mutableStateOf(GoogleAuth.isConnected) }
    var linkingGoogle by remember { mutableStateOf(false) }

    val devicesFlow = remember {
        if (FirebaseRepo.signedIn) FirebaseRepo.deviceSnapshots()
        else flowOf(emptyList<DeviceDoc>())
    }
    val devices by devicesFlow.collectAsState(initial = emptyList())
    val others = remember(devices) { devices.filter { it.id != prefs.deviceId } }

    var confirmSignOut by remember { mutableStateOf(false) }
    var confirmRevoke by remember { mutableStateOf<DeviceDoc?>(null) }

    if (confirmSignOut) AlertDialog(
        onDismissRequest = { confirmSignOut = false },
        title = { Text("Sign out?") },
        text = { Text("Stops syncing on this device. Sign back in anytime with the same Google account.") },
        confirmButton = {
            TextButton(onClick = {
                confirmSignOut = false
                scope.launch {
                    withContext(Dispatchers.IO) {
                        runCatching { com.app.syncshot.data.GoogleAuth.clear(ctx) }
                        runCatching { FirebaseRepo.signOutLocal(ctx) }
                        runCatching { AppDb.get(ctx).clearAllTables() }
                    }
                    runCatching { ctx.stopService(android.content.Intent(ctx, SyncService::class.java)) }
                    onSignedOut()
                }
            }) { Text("Sign out", color = MaterialTheme.colorScheme.error) }
        },
        dismissButton = { TextButton(onClick = { confirmSignOut = false }) { Text("Cancel") } },
    )

    confirmRevoke?.let { dev ->
        AlertDialog(
            onDismissRequest = { confirmRevoke = null },
            title = { Text("Log out ${dev.name}?") },
            text = { Text("That device stops syncing and has to sign in again to regain access.") },
            confirmButton = {
                TextButton(onClick = {
                    confirmRevoke = null
                    scope.launch {
                        val ok = withContext(Dispatchers.IO) {
                            runCatching { FirebaseRepo.revokeDevice(dev.id) }.isSuccess
                        }
                        Toast.makeText(
                            ctx,
                            if (ok) "${dev.name} logged out" else "Couldn't log out device",
                            Toast.LENGTH_SHORT,
                        ).show()
                    }
                }) { Text("Log out", color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = { TextButton(onClick = { confirmRevoke = null }) { Text("Cancel") } },
        )
    }

    Column(Modifier.fillMaxSize().safeDrawingPadding()) {
        Row(
            Modifier.fillMaxWidth().padding(start = 4.dp, top = 8.dp, bottom = 8.dp, end = 16.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (onBack != null) {
                IconButton(onClick = onBack) {
                    Icon(painterResource(R.drawable.symbol_arrow_back), contentDescription = "Back")
                }
            } else {
                Spacer(Modifier.size(12.dp))
            }
            Text("Profile", style = MaterialTheme.typography.titleLarge)
        }

        LazyColumn(
            Modifier.fillMaxSize(),
            contentPadding = androidx.compose.foundation.layout.PaddingValues(
                start = 12.dp, end = 12.dp, bottom = 12.dp,
            ),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            item {
                Text(
                    "This device",
                    style = MaterialTheme.typography.labelLarge,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(start = 4.dp, top = 8.dp),
                )
            }
            item {
                DeviceRow(
                    name = prefs.deviceName,
                    subtitle = accountLabel ?: "Active now",
                    icon = painterResource(R.drawable.symbol_smartphone),
                    actionLabel = "Sign out",
                    onAction = { confirmSignOut = true },
                )
            }

            if (!fullAccess && FirebaseRepo.signedIn) item {
                Text("Allow access to all photos to sync new screenshots automatically. You can still upload individual screenshots manually.")
                TextButton(onClick = {
                    ctx.startActivity(android.content.Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        android.net.Uri.parse("package:${ctx.packageName}")))
                }) { Text("Open app settings") }
            }

            if (FirebaseRepo.signedIn && !googleLinked) {
                item {
                    OutlinedButton(
                        enabled = !linkingGoogle,
                        onClick = {
                            linkingGoogle = true
                            scope.launch {
                                try {
                                    GoogleAuth.signIn(ctx)
                                    googleLinked = GoogleAuth.isConnected
                                    accountLabel = auth.currentUser?.email ?: FirebaseRepo.phoneNumber
                                } catch (cancelled: kotlinx.coroutines.CancellationException) {
                                    throw cancelled
                                } catch (error: Exception) {
                                    Toast.makeText(ctx, error.message ?: "Could not connect Google", Toast.LENGTH_LONG).show()
                                } finally {
                                    linkingGoogle = false
                                }
                            }
                        },
                    ) { Text("Connect Google account") }
                }
            }

            if (others.isNotEmpty()) {
                item {
                    Text(
                        "Other devices",
                        style = MaterialTheme.typography.labelLarge,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(start = 4.dp, top = 8.dp),
                    )
                }
                items(others, key = { it.id }) { dev ->
                    DeviceRow(
                        name = dev.name,
                        subtitle = if (dev.lastSeenAt > 0)
                            "Last active ${DateUtils.getRelativeTimeSpanString(dev.lastSeenAt)}"
                        else dev.platform.ifBlank { "Paired device" },
                        icon = if (dev.platform.contains("mac", true) ||
                            dev.platform.contains("darwin", true)) painterResource(R.drawable.symbol_laptop_mac)
                        else painterResource(R.drawable.symbol_smartphone),
                        actionLabel = "Log out",
                        onAction = { confirmRevoke = dev },
                    )
                }
            } else {
                item {
                    Box(Modifier.fillMaxWidth().padding(16.dp), contentAlignment = Alignment.Center) {
                        Text(
                            "No other devices signed in.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }
            item {
                com.app.syncshot.update.CheckForUpdates(
                    (ctx.applicationContext as com.app.syncshot.SsxApp).updates,
                    modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                )
            }
        }
    }
}

@Composable
private fun DeviceRow(
    name: String,
    subtitle: String,
    icon: Painter,
    actionLabel: String,
    onAction: () -> Unit,
) {
    Card(Modifier.fillMaxWidth()) {
        Row(
            Modifier.padding(start = 14.dp, top = 8.dp, bottom = 8.dp, end = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(icon, null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
            Spacer(Modifier.size(14.dp))
            Column(Modifier.weight(1f)) {
                Text(name, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium)
                Spacer(Modifier.height(2.dp))
                Text(
                    subtitle,
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            OutlinedButton(onClick = onAction) {
                Icon(
                    painterResource(R.drawable.symbol_logout),
                    null,
                    modifier = Modifier.size(18.dp),
                    tint = MaterialTheme.colorScheme.error,
                )
                Spacer(Modifier.size(6.dp))
                Text(actionLabel, color = MaterialTheme.colorScheme.error)
            }
        }
    }
}
