package com.app.syncshot.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.credentials.exceptions.GetCredentialCancellationException
import com.app.syncshot.data.GoogleAuth
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

@Composable
fun LoginScreen(onSignedIn: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    Box(Modifier.fillMaxSize().safeDrawingPadding().verticalScroll(rememberScrollState()).padding(24.dp), contentAlignment = Alignment.Center) {
        Column(modifier = Modifier.widthIn(max = 440.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(20.dp)) {
            Surface(shape = MaterialTheme.shapes.extraLarge, color = MaterialTheme.colorScheme.primaryContainer) {
                Icon(androidx.compose.ui.res.painterResource(com.app.syncshot.R.drawable.ic_syncshot), null, Modifier.padding(16.dp).size(48.dp), tint = MaterialTheme.colorScheme.onPrimaryContainer)
            }
            Text("SyncShot", style = MaterialTheme.typography.displaySmall, fontWeight = FontWeight.Bold)
            Text("Sign in to sync screenshots", style = MaterialTheme.typography.titleLarge, textAlign = TextAlign.Center)
            Text("Use the same Google account on your Mac and phone.", textAlign = TextAlign.Center)
            Button(enabled = !busy, onClick = {
                busy = true
                error = null
                scope.launch {
                    try {
                        GoogleAuth.signIn(context)
                        onSignedIn()
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (_: GetCredentialCancellationException) {
                        error = "Sign-in cancelled. You can try again."
                    } catch (failure: Exception) {
                        error = if (failure is androidx.credentials.exceptions.NoCredentialException) "No Google account is available. Add one in Android Settings, then try again." else "Could not sign in. Check your connection and try again."
                    } finally {
                        busy = false
                    }
                }
            }, modifier = Modifier.fillMaxWidth()) {
                Text(if (busy) "Signing in…" else "Continue with Google")
            }
            if (busy) CircularProgressIndicator(Modifier.size(24.dp))
            Text("Already signed in with a phone number? Connect Google in Profile on that device first.", style = MaterialTheme.typography.bodySmall, textAlign = TextAlign.Center)
            com.app.syncshot.ui.theme.AppearanceControl(Modifier.fillMaxWidth())
            error?.let { Text(it, color = MaterialTheme.colorScheme.error, textAlign = TextAlign.Center) }
        }
    }
}
