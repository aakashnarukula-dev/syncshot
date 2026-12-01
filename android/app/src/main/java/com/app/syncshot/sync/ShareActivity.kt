package com.app.syncshot.sync

import android.content.Intent
import android.os.Bundle
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.lifecycle.lifecycleScope
import com.app.syncshot.data.FirebaseRepo
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Share target. A "share URL" (or any text) from another app's share sheet lands
 * here via ACTION_SEND text/plain — this is the reliable capture path because the
 * background clipboard listener never fires for a share action (and on Samsung it
 * never fires in the background at all). The user picks SyncShot from the share
 * sheet; we publish the shared text/URL through the same writeClipboard path used
 * by the clipboard capture, so existing dedup (latest-hash) and the size cap apply.
 */
class ShareActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val text = extractSharedText(intent)
        if (text.isNullOrBlank()) {
            finish()
            return
        }
        if (!FirebaseRepo.signedIn) {
            Toast.makeText(this, "Sign in to SyncShot to save", Toast.LENGTH_SHORT).show()
            finish()
            return
        }
        lifecycleScope.launch {
            val message = try {
                when (withTimeoutOrNull(15_000) { FirebaseRepo.writeClipboard(applicationContext, text) }) {
                    true -> "Saved to SyncShot"
                    false -> "Already saved to SyncShot"
                    null -> "SyncShot could not confirm the save. Check your connection."
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (invalid: IllegalArgumentException) {
                invalid.message ?: "Could not save text"
            } catch (_: Exception) {
                "Could not save to SyncShot"
            }
            Toast.makeText(this@ShareActivity, message, Toast.LENGTH_SHORT).show()
            finish()
        }
    }

    private fun extractSharedText(intent: Intent?): String? {
        if (intent?.action != Intent.ACTION_SEND) return null
        val ext = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
        if (!ext.isNullOrBlank()) return ext
        // Some apps put the URL in the subject instead of the body.
        return intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT)?.toString()
    }
}
