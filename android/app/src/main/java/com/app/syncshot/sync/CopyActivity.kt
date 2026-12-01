package com.app.syncshot.sync

import android.app.Activity
import android.os.Bundle
import android.widget.Toast
import com.app.syncshot.ui.ImageActions
import java.io.File

/** Transparent activity: a foreground moment that can legally set the clipboard
 *  (Android blocks background clipboard writes). Launched from the "Copy" action. */
class CopyActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val path = intent.getStringExtra("file")
        if (path != null) {
            try {
                ImageActions.copy(this, File(path))
                Toast.makeText(this, "Copied to clipboard", Toast.LENGTH_SHORT).show()
            } catch (e: Exception) {
                Toast.makeText(this, "Copy failed", Toast.LENGTH_SHORT).show()
            }
        }
        finish()
    }
}
