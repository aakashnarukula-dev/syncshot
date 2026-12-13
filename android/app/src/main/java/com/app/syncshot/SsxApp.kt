package com.app.syncshot

import android.app.ActivityManager
import android.app.Application
import coil.ImageLoader
import coil.ImageLoaderFactory
import coil.disk.DiskCache
import coil.memory.MemoryCache
import com.app.syncshot.coil.StorageFetcher
import com.app.syncshot.coil.StorageKeyer
import com.google.firebase.Firebase
import com.google.firebase.firestore.firestore
import com.google.firebase.firestore.firestoreSettings
import com.google.firebase.firestore.persistentCacheSettings
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

/** Turns on Firestore offline persistence (zero-latency cold render) and teaches
 *  Coil to load Firebase Storage references for screenshot thumbnails. */
class SsxApp : Application(), ImageLoaderFactory {
    internal val updates by lazy { com.app.syncshot.update.AppUpdates(this) }

    override fun onCreate() {
        super.onCreate()
        runCatching {
            Firebase.firestore.firestoreSettings = firestoreSettings {
                setLocalCacheSettings(persistentCacheSettings { })
            }
        }
        CoroutineScope(Dispatchers.IO).launch {
            com.app.syncshot.sync.Notifications.removeScreenshotAlerts(this@SsxApp)
            updates.schedule()
        }
    }

    override fun newImageLoader(): ImageLoader =
        ImageLoader.Builder(this)
            .components {
                add(StorageFetcher.Factory())
                add(StorageKeyer())
            }
            // Persistent caches so thumbs survive across launches and aren't
            // re-downloaded from Storage every time the gallery opens. Keys are
            // content-addressed (sha256) by imageModel, so a cache hit is instant.
            .memoryCache {
                val heapMb = getSystemService(ActivityManager::class.java).memoryClass
                MemoryCache.Builder(this)
                    .maxSizeBytes((heapMb.toLong() * 1024 * 1024 / 8).coerceIn(8L * 1024 * 1024, 32L * 1024 * 1024).toInt())
                    .build()
            }
            .diskCache {
                DiskCache.Builder()
                    .directory(cacheDir.resolve("image_cache"))
                    .maxSizeBytes(256L * 1024 * 1024)
                    .build()
            }
            // Storage responses carry no cache headers; cache them anyway.
            .respectCacheHeaders(false)
            .crossfade(true)
            .build()
}
