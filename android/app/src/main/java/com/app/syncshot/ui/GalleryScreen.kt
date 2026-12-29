package com.app.syncshot.ui

import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import androidx.compose.runtime.DisposableEffect
import com.app.syncshot.data.inlinePreview
import android.widget.Toast
import android.text.format.DateUtils
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.widthIn
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.res.painterResource
import com.app.syncshot.R
import androidx.compose.ui.semantics.Role
import androidx.paging.LoadState
import androidx.activity.compose.BackHandler
import androidx.activity.compose.ReportDrawnWhen
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.ExperimentalSharedTransitionApi
import androidx.compose.animation.SharedTransitionLayout
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.VectorConverter
import androidx.compose.animation.core.animate
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateCentroid
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.Button
import androidx.compose.material3.IconButton
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Surface
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.scale
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.painter.Painter
import androidx.compose.ui.input.pointer.PointerEvent
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChanged
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.runtime.snapshotFlow
import androidx.paging.Pager
import androidx.paging.PagingConfig
import androidx.paging.compose.collectAsLazyPagingItems
import androidx.paging.compose.itemKey
import coil.compose.AsyncImage
import coil.request.ImageRequest
import android.content.Context
import android.content.Intent
import com.app.syncshot.data.FirebaseRepo
import com.app.syncshot.data.ImageFiles
import com.app.syncshot.data.ScreenshotPaging
import com.app.syncshot.data.db.AppDb
import com.app.syncshot.data.db.ScreenshotEntity
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.onSubscription
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import kotlin.math.abs

/** A real on-disk copy of this shot, if one exists — the received/<sha>.<ext> that
 *  the capturing device cached or another device's full download, or the viewer's
 *  shared cache. Lets a brand-new shot render instantly instead of waiting on a
 *  Storage round-trip (which leaves the tile a grey placeholder). */
private fun screenshotLabel(ctx: Context, item: ScreenshotEntity): String {
    val captured = DateUtils.formatDateTime(ctx, item.createdAt, DateUtils.FORMAT_SHOW_DATE or DateUtils.FORMAT_SHOW_TIME or DateUtils.FORMAT_SHOW_YEAR)
    return listOf("Screenshot", item.deviceName, captured).filter { it.isNotBlank() }.joinToString(", ")
}

private fun localFile(ctx: Context, sha: String, mime: String): File? =
    ImageFiles.findReceivedFile(ctx, sha, mime) ?: ImageFiles.findSharedFile(ctx, sha, mime)

private data class LocalLookup(val file: File?)

@Composable
private fun screenshotFile(ctx: Context, item: ScreenshotEntity): State<LocalLookup?> {
    val sha = item.sha256
    val mime = item.mime
    val files = remember(ctx, sha, mime) {
        ImageFiles.receivedChanges
            .onSubscription { emit(sha) }
            .filter { it == sha }
            .map { withContext(Dispatchers.IO) { LocalLookup(localFile(ctx, sha, mime)) } }
    }
    return key(files) { files.collectAsState(initial = null) }
}

/** Grid decodes small thumbnails. A missing thumbnail can recover from a finished original. */
private fun imageModels(
    ctx: Context,
    item: ScreenshotEntity,
    local: File?,
    preferFull: Boolean,
    retry: Int = 0,
): List<ImageRequest> {
    val full = item.fullPath?.takeIf { item.status == "full" && it.isNotBlank() }
    val thumb = item.thumbPath?.takeIf { it.isNotBlank() }
    val cacheKey = "${item.deviceUid}:${item.sha256.ifBlank { item.id }}"
    fun request(source: Any, key: String, original: Boolean = false): ImageRequest {
        val builder = ImageRequest.Builder(ctx).data(source)
            .memoryCacheKey(key).diskCacheKey(key).setParameter("retry", retry, null)
        // A corrupt Coil disk entry should cost at most one failed attempt.
        if (retry > 0) builder.diskCachePolicy(coil.request.CachePolicy.WRITE_ONLY)
        if (preferFull) {
            builder.crossfade(140)
            if (original) builder.placeholderMemoryCacheKey("$cacheKey:thumb")
        } else builder.size(384).crossfade(false)
        return builder.build()
    }
    return buildList {
        val preview = inlinePreview(item.preview)?.let {
            runCatching { android.util.Base64.decode(it.substringAfter(";base64,"), android.util.Base64.DEFAULT) }.getOrNull()
        }
        if (!preferFull && preview != null) add(request(preview, "$cacheKey:thumb"))
        if (local != null) add(request(local, if (preferFull) "$cacheKey:local-full" else "$cacheKey:thumb", original = preferFull))
        if (preferFull && full != null) add(request(FirebaseRepo.storageRef(full), "$cacheKey:full", original = true))
        if (preferFull && preview != null) add(request(preview, "$cacheKey:thumb"))
        if (thumb != null) add(request(FirebaseRepo.storageRef(thumb), "$cacheKey:thumb"))
        if (!preferFull && full != null) add(request(FirebaseRepo.storageRef(full), "$cacheKey:thumb"))
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalSharedTransitionApi::class, ExperimentalComposeUiApi::class)
@Composable
fun GalleryScreen(owner: String, header: @Composable () -> Unit, navigation: @Composable () -> Unit) {
    val ctx = LocalContext.current
    // One callback per gallery, never one per cell. Only exhausted tiles
    // consume a reconnection, so decoded images stay in place.
    val connection = remember(ctx) { mutableIntStateOf(0) }
    DisposableEffect(ctx) {
        val manager = ctx.getSystemService(ConnectivityManager::class.java)
        val callback = object : ConnectivityManager.NetworkCallback() {
            private var available: Network? = null
            override fun onLost(network: Network) {
                if (available == network) available = null
            }
            override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
                if (!caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) {
                    if (available == network) available = null
                } else if (network != available) {
                    available = network
                    connection.intValue++
                }
            }
        }
        runCatching { manager?.registerDefaultNetworkCallback(callback) }
        onDispose { runCatching { manager?.unregisterNetworkCallback(callback) } }
    }
    val pager = remember(owner) {
        Pager(PagingConfig(pageSize = 60, enablePlaceholders = false)) {
            AppDb.get(ctx).screenshots().pagingSource(owner)
        }
    }
    val shots = pager.flow.collectAsLazyPagingItems()
    ReportDrawnWhen { shots.loadState.refresh is LoadState.NotLoading }
    var viewing by rememberSaveable(owner) { mutableStateOf(false) }
    // Keep the last page identifiable throughout the return animation.
    var selected by rememberSaveable(owner) { mutableStateOf<String?>(null) }
    val gridState = rememberLazyGridState()

    LaunchedEffect(gridState) {
        snapshotFlow {
            val info = gridState.layoutInfo
            val total = info.totalItemsCount
            val last = info.visibleItemsInfo.lastOrNull()?.index ?: 0
            total.takeIf { total > 0 && last >= total - 8 }
        }.distinctUntilChanged().collect { nearEndCount ->
            if (nearEndCount != null) ScreenshotPaging.loadMore()
        }
    }

    SharedTransitionLayout(Modifier.fillMaxSize()) {
        val shared = this
        AnimatedContent(
            targetState = viewing,
            transitionSpec = {
                fadeIn(tween(180)) togetherWith fadeOut(tween(160))
            },
            modifier = Modifier.fillMaxSize(),
            label = "screenshot preview",
        ) { showViewer ->
            val visibility = this
            if (!showViewer) {
                Column(Modifier.fillMaxSize()) {
                    header()
                    RefreshableContent(
                        onRefresh = {
                            if (!ScreenshotPaging.refresh()) {
                                Toast.makeText(ctx, "Couldn't refresh screenshots. Try again.", Toast.LENGTH_SHORT).show()
                            }
                        },
                        modifier = Modifier.weight(1f),
                    ) {
                        if (shots.itemCount == 0 && shots.loadState.refresh is LoadState.Loading) {
                            GalleryShimmer()
                        } else LazyVerticalGrid(
                            state = gridState,
                            columns = GridCells.Adaptive(112.dp),
                            modifier = Modifier.fillMaxSize().semantics { testTagsAsResourceId = true }.testTag("screenshots_grid"),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            if (shots.itemCount == 0) {
                                item(span = { GridItemSpan(maxLineSpan) }, contentType = "status") {
                                    Box(Modifier.fillMaxWidth().padding(32.dp), contentAlignment = Alignment.Center) {
                                        when (shots.loadState.refresh) {
                                            is LoadState.Error -> TextButton(onClick = shots::retry) {
                                                Text("Could not load screenshots. Try again")
                                            }
                                            else -> Text(
                                                "No screenshots yet.\nTake one on this phone or your Mac.",
                                                textAlign = androidx.compose.ui.text.style.TextAlign.Center,
                                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                            )
                                        }
                                    }
                                }
                            }
                            items(count = shots.itemCount, key = shots.itemKey { it.id }, contentType = { "screenshot" }) { index ->
                                val item = shots[index] ?: return@items
                                val transition = with(shared) {
                                    Modifier.sharedBounds(rememberSharedContentState(item.id), visibility)
                                }
                                GalleryTile(ctx, item, transition, connection) {
                                    selected = item.id
                                    viewing = true
                                }
                            }
                        }
                    }
                    navigation()
                }
            } else {
                val id = selected ?: return@AnimatedContent
                val loaded = shots.itemSnapshotList.items
                val index = loaded.indexOfFirst { it.id == id }
                var restored by remember(owner, id) { mutableStateOf<ScreenshotEntity?>(null) }
                if (index < 0) {
                    LaunchedEffect(owner, id) {
                        restored = AppDb.get(ctx).screenshots().byId(owner, id)
                        if (restored == null) viewing = false
                    }
                }
                val displayed = if (index >= 0) loaded else listOfNotNull(restored)
                FullScreenViewer(
                    items = displayed,
                    startIndex = index.coerceAtLeast(0),
                    selectedId = id,
                    onPage = { selected = it },
                    onClose = { viewing = false },
                    onNearEnd = {
                        if (shots.itemCount > 0) shots[shots.itemCount - 1]
                        ScreenshotPaging.loadMore()
                    },
                    imageTransition = { item ->
                        if (item.id == selected) with(shared) {
                            Modifier.sharedBounds(rememberSharedContentState(item.id), visibility)
                        } else Modifier
                    },
                )
            }
        }
    }
}

@Composable
private fun GalleryTile(ctx: Context, item: ScreenshotEntity, transition: Modifier, connection: State<Int>, onClick: () -> Unit) {
    val local by screenshotFile(ctx, item)
    var retry by remember(item.id, item.sha256) { mutableIntStateOf(0) }
    // Null means the disk lookup is still running. Don't start a cloud fetch
    // for every locally cached tile during that first frame.
    val models = remember(item, local, retry) {
        if (local == null && item.preview == null) emptyList()
        else imageModels(ctx, item, local?.file, preferFull = false, retry = retry)
    }
    var attempt by remember(models) { mutableIntStateOf(0) }
    val description = remember(ctx, item.deviceName, item.createdAt) { screenshotLabel(ctx, item) }
    val exhausted = models.isNotEmpty() && attempt >= models.size
    var lastConnection by remember(item.id, item.sha256) { mutableIntStateOf(connection.value) }
    if (exhausted && (!item.thumbPath.isNullOrBlank() || !item.fullPath.isNullOrBlank())) {
        val epoch = connection.value
        LaunchedEffect(epoch, retry) {
            if (lastConnection != epoch) {
                lastConnection = epoch
                retry = if (retry == 1) 2 else 1
            } else if (retry < 3) {
                kotlinx.coroutines.delay(1000L shl retry)
                retry++
            }
        }
    }
    Box(
        transition.testTag("screenshot_tile").aspectRatio(1f).clip(RoundedCornerShape(10.dp))
            .background(MaterialTheme.colorScheme.surfaceContainerHigh)
            .clickable(role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        if (attempt < models.size) {
            AsyncImage(
                model = models[attempt],
                contentDescription = description,
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize(),
                onError = { if (attempt < models.size) attempt++ },
            )
        } else if (local != null) {
            Icon(painterResource(R.drawable.symbol_photo_library), description, tint = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        if (item.pinned) {
            Box(
                Modifier.align(Alignment.TopEnd).padding(5.dp).size(24.dp)
                    .background(Color.Black.copy(alpha = 0.75f), RoundedCornerShape(12.dp)),
                contentAlignment = Alignment.Center,
            ) {
                Icon(painterResource(R.drawable.symbol_push_pin_fill1), "Pinned", Modifier.size(14.dp), tint = Color.White)
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalComposeUiApi::class)
@Composable
private fun FullScreenViewer(
    items: List<ScreenshotEntity>,
    startIndex: Int,
    selectedId: String,
    onPage: (String) -> Unit,
    onClose: () -> Unit,
    onNearEnd: () -> Unit,
    imageTransition: @Composable (ScreenshotEntity) -> Modifier,
) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    if (items.isEmpty()) return
    val pagerState = rememberPagerState(initialPage = startIndex.coerceIn(0, items.size - 1)) { items.size }
    var pagerScrollEnabled by remember { mutableStateOf(true) }
    var dismissProgress by remember { mutableFloatStateOf(0f) }
    val bgAlpha = 1f - dismissProgress.coerceIn(0f, 0.8f)
    var controlsVisible by remember { mutableStateOf(true) }
    var showDetails by remember { mutableStateOf(false) }
    val current = items.getOrNull(pagerState.settledPage)?.takeIf { it.id == selectedId }
        ?: items.firstOrNull { it.id == selectedId }
    val latestItems by rememberUpdatedState(items)
    val currentClose by rememberUpdatedState(onClose)
    LaunchedEffect(pagerState) {
        snapshotFlow { pagerState.settledPage }.collect { page ->
            latestItems.getOrNull(page)?.let { onPage(it.id) }
        }
    }
    LaunchedEffect(pagerState.settledPage, items.size) {
        if (pagerState.settledPage >= items.lastIndex - 4) onNearEnd()
    }
    var confirmDelete by remember { mutableStateOf<ScreenshotEntity?>(null) }
    var updatingPin by remember { mutableStateOf<String?>(null) }

    BackHandler {
        if (showDetails) showDetails = false else onClose()
    }

    if (showDetails && current != null) {
        ModalBottomSheet(onDismissRequest = { showDetails = false }) {
            Column(Modifier.padding(horizontal = 24.dp).padding(bottom = 24.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text("Screenshot details", style = MaterialTheme.typography.titleLarge)
                Text(screenshotLabel(ctx, current), color = MaterialTheme.colorScheme.onSurfaceVariant)
                if (current.width > 0 && current.height > 0) {
                    Text("${current.width} × ${current.height} pixels")
                }
                if (current.bytes > 0) Text(android.text.format.Formatter.formatFileSize(ctx, current.bytes.toLong()))
            }
        }
    }

    confirmDelete?.let { request -> items.firstOrNull { it.id == request.id && !it.pinned } }?.let { deleting -> AlertDialog(
        onDismissRequest = { confirmDelete = null },
        title = { Text("Delete screenshot?") },
        text = { Text("Removes it from this device and every paired device. This can't be undone.") },
        confirmButton = {
            TextButton(onClick = {
                confirmDelete = null
                val item = deleting
                scope.launch(Dispatchers.Main.immediate) {
                    val ok = withContext(Dispatchers.IO) {
                        runCatching { ImageActions.deleteEverywhere(ctx, item) }.isSuccess
                    }
                    if (ok) onClose()
                    Toast.makeText(
                        ctx,
                        if (ok) "Deleted" else "Delete failed",
                        Toast.LENGTH_SHORT,
                    ).show()
                }
            }) { Text("Delete", color = MaterialTheme.colorScheme.error) }
        },
        dismissButton = { TextButton(onClick = { confirmDelete = null }) { Text("Cancel") } },
    ) }

    fun save(item: ScreenshotEntity) {
        scope.launch(Dispatchers.Main.immediate) {
            val result = runCatching {
                withContext(Dispatchers.IO) {
                    val file = ImageActions.ensureFile(ctx, item.sha256, item.fullPath.takeIf { item.status == "full" }, item.mime)
                    check(ImageActions.saveToGallery(ctx, file)) { "Could not save screenshot" }
                }
            }
            Toast.makeText(ctx, result.fold({ "Saved to Pictures/SyncShot" }, { it.message ?: "Save failed" }), Toast.LENGTH_SHORT).show()
        }
    }
    var pendingSave by rememberSaveable { mutableStateOf<String?>(null) }
    val writePermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        val item = items.find { it.id == pendingSave }
        pendingSave = null
        if (granted && item != null) save(item)
        else if (!granted) Toast.makeText(ctx, "Storage permission is needed to save to Pictures.", Toast.LENGTH_LONG).show()
    }

    Box(Modifier.fillMaxSize().semantics { testTagsAsResourceId = true }.testTag("screenshot_viewer").background(Color.Black.copy(alpha = bgAlpha))) {
        HorizontalPager(
            state = pagerState,
            userScrollEnabled = pagerScrollEnabled && dismissProgress == 0f,
            beyondViewportPageCount = 0,
            key = { items[it].id },
            modifier = Modifier.fillMaxSize(),
        ) { page ->
            val item = items[page]
            val scaleAnim = remember(item.id) { Animatable(1f) }
            val panAnim = remember(item.id) { Animatable(Offset.Zero, Offset.VectorConverter) }
            val pageScope = rememberCoroutineScope()
            val isCurrent = page == pagerState.currentPage
            val local by screenshotFile(ctx, item)
            var retry by remember(item.id) { mutableIntStateOf(0) }
            val models = remember(item, local, retry) { imageModels(ctx, item, local?.file, preferFull = true, retry = retry) }
            var attempt by remember(models) { mutableIntStateOf(0) }
            val description = remember(ctx, item.deviceName, item.createdAt) { screenshotLabel(ctx, item) }
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                AsyncImage(
                model = models.getOrNull(attempt),
                contentDescription = description,
                contentScale = ContentScale.Fit,
                onError = { if (attempt < models.size) attempt++ },
                modifier = imageTransition(item)
                    .fillMaxSize()
                    .pointerInput(item.id) {
                        // ONE unified pointer pipeline so a double-tap is detected
                        // reliably regardless of current zoom level. The previous design
                        // had pinch/pan in awaitEachGesture (which greedily consumed
                        // pointer changes while zoomed) PLUS a separate detectTapGestures
                        // block — the gesture detector got starved when scale>1, so the
                        // second double-tap (zoom-out) never fired. Here pinch, pan,
                        // swipe-dismiss AND tap-counting all live in the same loop.
                        val doubleTapTimeout = viewConfiguration.doubleTapTimeoutMillis
                        val slop = viewConfiguration.touchSlop

                        fun clampPan(value: Offset, scale: Float): Offset {
                            val fitted = ContentScale.Fit.computeScaleFactor(
                                androidx.compose.ui.geometry.Size(item.width.coerceAtLeast(1).toFloat(), item.height.coerceAtLeast(1).toFloat()),
                                androidx.compose.ui.geometry.Size(size.width.toFloat(), size.height.toFloat()),
                            ).scaleX
                            val maxX = ((item.width * fitted * scale - size.width) / 2f).coerceAtLeast(0f)
                            val maxY = ((item.height * fitted * scale - size.height) / 2f).coerceAtLeast(0f)
                            return Offset(
                                value.x.coerceIn(-maxX, maxX),
                                value.y.coerceIn(-maxY, maxY),
                            )
                        }

                        // Animate a double-tap toward the tapped point (zoom in) or back
                        // to fit (zoom out), depending on current scale.
                        fun toggleZoom(tapOffset: Offset) {
                            if (scaleAnim.value > 1f) {
                                pagerScrollEnabled = true
                                pageScope.launch { scaleAnim.animateTo(1f, tween(220)) }
                                pageScope.launch { panAnim.animateTo(Offset.Zero, tween(220)) }
                            } else {
                                // Keep the tapped point anchored: with a graphicsLayer that
                                // scales about the view centre then translates, the pan that
                                // keeps point p fixed is (1 - target) * (p - centre).
                                val target = 2.5f
                                val cx = size.width / 2f
                                val cy = size.height / 2f
                                val rawX = (1f - target) * (tapOffset.x - cx)
                                val rawY = (1f - target) * (tapOffset.y - cy)
                                val target2 = clampPan(Offset(rawX, rawY), target)
                                pagerScrollEnabled = false
                                pageScope.launch { scaleAnim.animateTo(target, tween(220)) }
                                pageScope.launch { panAnim.animateTo(target2, tween(220)) }
                            }
                        }

                        var lastTapUptime = 0L
                        var lastTapPos = Offset.Zero
                        val dismissalThreshold = 96.dp.toPx()
                        var dismissDistance = 0f
                        var tapJob: kotlinx.coroutines.Job? = null
                        awaitEachGesture {
                            val down = awaitFirstDown(requireUnconsumed = false)
                            var maxPointers = 1
                            var moved = false
                            var maxTravel = 0f
                            var verticalDrag = false
                            var event: PointerEvent
                            do {
                                event = awaitPointerEvent()
                                maxPointers = maxOf(maxPointers, event.changes.count { it.pressed })
                                val primary = event.changes.firstOrNull()
                                if (primary != null) {
                                    maxTravel = maxOf(
                                        maxTravel,
                                        (primary.position - down.position).getDistance(),
                                    )
                                }
                                // Finger jitter during a tap still produces tiny pan
                                // deltas. Treat movement as a drag only after touch slop;
                                // otherwise second tap while zoomed gets rejected and
                                // double-tap cannot return image to fit-to-screen.
                                if (maxPointers > 1 || maxTravel > slop) moved = true
                                val zoom = event.calculateZoom()
                                val panChange = event.calculatePan()
                                if (zoom != 1f) {
                                    val oldScale = scaleAnim.value
                                    val next = (oldScale * zoom).coerceIn(1f, 4f)
                                    val centroid = event.calculateCentroid(useCurrent = false)
                                    val anchor = centroid - Offset(size.width / 2f, size.height / 2f)
                                    val centeredPan = anchor + (panAnim.value - anchor) * (next / oldScale)
                                    dismissDistance = 0f
                                    dismissProgress = 0f
                                    pageScope.launch(start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED) {
                                        scaleAnim.snapTo(next)
                                    }
                                    pageScope.launch(start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED) {
                                        panAnim.snapTo(clampPan(centeredPan, next))
                                    }
                                    pagerScrollEnabled = next <= 1f
                                    moved = true
                                }
                                if (scaleAnim.value > 1f) {
                                    val next = clampPan(panAnim.value + panChange, scaleAnim.value)
                                    pageScope.launch(start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED) {
                                        panAnim.snapTo(next)
                                    }
                                    event.changes.forEach { if (it.positionChanged()) it.consume() }
                                } else if (maxPointers == 1 && primary != null && (verticalDrag || !primary.isConsumed)) {
                                    val total = primary.position - down.position
                                    verticalDrag = verticalDrag || startsVerticalDrag(total.x, total.y, slop)
                                    if (verticalDrag) {
                                        dismissDistance = total.y
                                        dismissProgress = (total.y / size.height.coerceAtLeast(1)).coerceIn(0f, 1f)
                                        event.changes.forEach { if (it.positionChanged()) it.consume() }
                                    }
                                }
                            } while (event.changes.any { it.pressed })

                            if (scaleAnim.value <= 1f) {
                                pageScope.launch(start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED) {
                                    panAnim.snapTo(Offset.Zero)
                                }
                                pagerScrollEnabled = true
                                val distance = dismissDistance
                                dismissDistance = 0f
                                if (verticalDrag && distance > dismissalThreshold) {
                                    currentClose()
                                    return@awaitEachGesture
                                }
                                if (dismissProgress > 0f) pageScope.launch {
                                    animate(dismissProgress, 0f, animationSpec = tween(160)) { value, _ ->
                                        dismissProgress = value
                                    }
                                }
                                if (verticalDrag && distance < -dismissalThreshold) {
                                    showDetails = true
                                    return@awaitEachGesture
                                }
                            }

                            // Tap = single pointer, no significant movement. Count taps
                            // manually to detect a double-tap toggle in BOTH directions.
                            if (completedGestureIsTap(maxPointers, maxTravel, slop) && !moved) {
                                val up = event.changes.firstOrNull() ?: down
                                val now = up.uptimeMillis
                                val pos = up.position
                                if (lastTapUptime != 0L && now - lastTapUptime <= doubleTapTimeout &&
                                    (pos - lastTapPos).getDistance() <= slop * 4
                                ) {
                                    tapJob?.cancel()
                                    toggleZoom(pos)
                                    lastTapUptime = 0L
                                } else {
                                    lastTapUptime = now
                                    lastTapPos = pos
                                    tapJob?.cancel()
                                    tapJob = pageScope.launch {
                                        kotlinx.coroutines.delay(doubleTapTimeout)
                                        controlsVisible = !controlsVisible
                                    }
                                }
                            } else {
                                tapJob?.cancel()
                                lastTapUptime = 0L
                            }
                        }
                    }
                    .graphicsLayer {
                        val progress = if (isCurrent) dismissProgress else 0f
                        scaleX = scaleAnim.value * (1f - progress * 0.25f)
                        scaleY = scaleX
                        translationX = panAnim.value.x
                        translationY = panAnim.value.y + progress * size.height
                    },
                )
                if (attempt >= models.size) {
                    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("Image unavailable", color = Color.White)
                        Button(onClick = { retry++ }) { Text("Try again") }
                    }
                }
            }
        }

        AnimatedVisibility(visible = controlsVisible, modifier = Modifier.align(Alignment.TopCenter), enter = fadeIn(), exit = fadeOut()) {
            Row(
                Modifier.fillMaxWidth().statusBarsPadding().padding(horizontal = 12.dp, vertical = 8.dp)
                    .graphicsLayer { alpha = bgAlpha },
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                PressIcon(painterResource(R.drawable.symbol_arrow_back), "Back", onClose)
                Row {
                    current?.takeIf { it.status != "local" }?.let { item ->
                        PressIcon(
                            painterResource(if (item.pinned) R.drawable.symbol_push_pin_fill1 else R.drawable.symbol_push_pin),
                            if (item.pinned) "Unpin screenshot" else "Pin screenshot",
                        ) {
                            if (updatingPin == null) {
                                updatingPin = item.id
                                scope.launch {
                                    try {
                                        FirebaseRepo.setScreenshotPinned(item, !item.pinned)
                                    } catch (cancelled: kotlinx.coroutines.CancellationException) {
                                        throw cancelled
                                    } catch (_: Exception) {
                                        if (FirebaseRepo.uid == item.deviceUid) {
                                            Toast.makeText(ctx, "Couldn't update pin", Toast.LENGTH_SHORT).show()
                                        }
                                    } finally {
                                        updatingPin = null
                                    }
                                }
                            }
                        }
                    }
                    PressIcon(painterResource(R.drawable.symbol_info), "Screenshot details") { showDetails = true }
                }
            }
        }

        AnimatedVisibility(visible = controlsVisible, modifier = Modifier.align(Alignment.BottomCenter), enter = fadeIn(), exit = fadeOut()) {
            Box(Modifier.navigationBarsPadding().padding(horizontal = 16.dp, vertical = 12.dp)) {
                Surface(
                    modifier = Modifier.widthIn(max = 420.dp),
                    shape = RoundedCornerShape(24.dp),
                    color = MaterialTheme.colorScheme.surfaceContainerHigh,
                ) {
                    Row(
                        Modifier.fillMaxWidth().graphicsLayer { alpha = bgAlpha }
                            .padding(horizontal = 4.dp, vertical = 4.dp),
                        horizontalArrangement = Arrangement.SpaceEvenly,
                    ) {
                        BottomAction(painterResource(R.drawable.symbol_content_copy), "Copy") {
                            val item = current ?: return@BottomAction
                            scope.launch {
                                val result = runCatching {
                                    val file = withContext(Dispatchers.IO) {
                                        ImageActions.ensureFile(ctx, item.sha256, item.fullPath.takeIf { item.status == "full" }, item.mime)
                                    }
                                    check(FirebaseRepo.uid == item.deviceUid) { "Account changed" }
                                    ImageActions.copy(ctx, file)
                                }
                                Toast.makeText(ctx, result.fold({ "Copied to clipboard" }, { it.message ?: "Copy failed" }), Toast.LENGTH_SHORT).show()
                            }
                        }
                        BottomAction(painterResource(R.drawable.symbol_share), "Share") {
                            val item = current ?: return@BottomAction
                            val path = item.fullPath.takeIf { item.status == "full" }
                            scope.launch(Dispatchers.Main.immediate) {
                                val f = withContext(Dispatchers.IO) {
                                    runCatching { ImageActions.ensureFile(ctx, item.sha256, path, item.mime) }.getOrNull()
                                }
                                if (FirebaseRepo.uid != item.deviceUid) return@launch
                                if (f != null) ImageActions.share(ctx, f)
                                else Toast.makeText(ctx, if (path == null) "Original is still uploading. Try again shortly." else "Couldn't load image", Toast.LENGTH_SHORT).show()
                            }
                        }
                        BottomAction(painterResource(R.drawable.symbol_download), "Save") {
                            val item = current ?: return@BottomAction
                            if (android.os.Build.VERSION.SDK_INT <= 28 && ctx.checkSelfPermission(android.Manifest.permission.WRITE_EXTERNAL_STORAGE) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                                pendingSave = item.id
                                writePermission.launch(android.Manifest.permission.WRITE_EXTERNAL_STORAGE)
                            } else save(item)
                        }
                        if (current != null && !current.pinned && updatingPin != current.id) {
                            BottomAction(painterResource(R.drawable.symbol_delete), "Delete") {
                                confirmDelete = current
                            }
                        }
                    }
                }
            }
        }
    }
}

internal fun completedGestureIsTap(
    maxPointers: Int,
    maxTravel: Float,
    touchSlop: Float,
): Boolean = maxPointers == 1 && maxTravel <= touchSlop

internal fun startsVerticalDrag(x: Float, y: Float, touchSlop: Float): Boolean =
    abs(y) > touchSlop && abs(y) > abs(x) * 1.25f

@Composable
private fun BottomAction(icon: Painter, label: String, onClick: () -> Unit) {
    Column(
        horizontalAlignment = Alignment.CenterHorizontally,
        modifier = Modifier
            .clip(RoundedCornerShape(12.dp))
            .clickable(role = Role.Button, onClick = onClick)
            .heightIn(min = 48.dp)
            .padding(horizontal = 12.dp, vertical = 8.dp),
    ) {
        Icon(icon, null, tint = MaterialTheme.colorScheme.onSurface)
        Spacer(Modifier.height(4.dp))
        Text(label, color = MaterialTheme.colorScheme.onSurface, style = MaterialTheme.typography.labelSmall)
    }
}

@Composable
private fun PressIcon(icon: Painter, desc: String, onClick: () -> Unit) {
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val scale by animateFloatAsState(if (pressed) 0.8f else 1f, label = "press")
    IconButton(onClick = onClick, interactionSource = interaction, modifier = Modifier.background(MaterialTheme.colorScheme.secondaryContainer, androidx.compose.foundation.shape.CircleShape)) {
        Icon(icon, desc, modifier = Modifier.scale(scale), tint = MaterialTheme.colorScheme.onSecondaryContainer)
    }
}
