package com.app.syncshot.ui

import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Collections
import androidx.compose.material.icons.rounded.ContentPaste
import androidx.compose.material3.*
import androidx.compose.runtime.Composable

@Composable
internal fun LibraryNavigation(tab: Int, onSelect: (Int) -> Unit) {
    NavigationBar {
        NavigationBarItem(tab == 0, { onSelect(0) },
            icon = { Icon(Icons.Rounded.Collections, null) }, label = { Text("Screenshots") })
        NavigationBarItem(tab == 1, { onSelect(1) },
            icon = { Icon(Icons.Rounded.ContentPaste, null) }, label = { Text("Clipboard") })
    }
}
