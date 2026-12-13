package com.app.syncshot.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.unit.dp
import com.app.syncshot.R

@Composable
internal fun LibraryNavigation(tab: Int, onSelect: (Int) -> Unit, onUpload: () -> Unit, enabled: Boolean = true) {
    val colors = MaterialTheme.colorScheme
    Box(
        modifier = Modifier.fillMaxWidth().navigationBarsPadding().padding(horizontal = 16.dp, vertical = 8.dp),
        contentAlignment = Alignment.Center,
    ) {
        Box(Modifier.widthIn(max = 420.dp).fillMaxWidth()) {
            Surface(
                modifier = Modifier.fillMaxWidth().padding(top = 16.dp),
                shape = RoundedCornerShape(28.dp),
                color = colors.surfaceContainerHigh,
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth().heightIn(min = 64.dp)
                        .padding(horizontal = 6.dp).selectableGroup(),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    NavigationBarItem(
                        selected = tab == 0,
                        enabled = enabled,
                        onClick = { onSelect(0) },
                        icon = {
                            val icon = if (tab == 0) R.drawable.symbol_photo_library_fill1 else R.drawable.symbol_photo_library
                            Icon(painterResource(icon), contentDescription = null)
                        },
                        label = { Text("Screenshots", maxLines = 1) },
                    )
                    Spacer(Modifier.width(64.dp))
                    NavigationBarItem(
                        selected = tab == 1,
                        enabled = enabled,
                        onClick = { onSelect(1) },
                        icon = {
                            val icon = if (tab == 1) R.drawable.symbol_assignment_fill1 else R.drawable.symbol_assignment
                            Icon(painterResource(icon), contentDescription = null)
                        },
                        label = { Text("Clipboard", maxLines = 1) },
                    )
                }
            }
            Box(
                modifier = Modifier.align(Alignment.TopCenter)
                    .background(colors.surface, CircleShape).padding(4.dp),
            ) {
                if (enabled) {
                    FloatingActionButton(
                        onClick = onUpload,
                        modifier = Modifier.size(56.dp),
                        shape = CircleShape,
                        containerColor = colors.primaryContainer,
                        contentColor = colors.onPrimaryContainer,
                    ) {
                        Icon(painterResource(R.drawable.symbol_cloud_upload), contentDescription = "Upload screenshot")
                    }
                } else {
                    Box(Modifier.size(56.dp).background(colors.surfaceContainerHighest, CircleShape), contentAlignment = Alignment.Center) {
                        Icon(painterResource(R.drawable.symbol_cloud_upload), contentDescription = null,
                            tint = colors.onSurface.copy(alpha = 0.38f))
                    }
                }
            }
        }
    }
}
