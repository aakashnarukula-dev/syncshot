package com.app.syncshot.ui

import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.res.painterResource
import com.app.syncshot.R

@Composable
internal fun LibraryNavigation(tab: Int, onSelect: (Int) -> Unit) {
    NavigationBar {
        NavigationBarItem(tab == 0, { onSelect(0) },
            icon = { Icon(painterResource(if (tab == 0) R.drawable.symbol_photo_library_fill1 else R.drawable.symbol_photo_library), null) }, label = { Text("Screenshots") })
        NavigationBarItem(tab == 1, { onSelect(1) },
            icon = { Icon(painterResource(if (tab == 1) R.drawable.symbol_assignment_fill1 else R.drawable.symbol_assignment), null) }, label = { Text("Clipboard") })
    }
}
