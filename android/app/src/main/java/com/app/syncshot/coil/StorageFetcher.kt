package com.app.syncshot.coil

import coil.ImageLoader
import coil.annotation.ExperimentalCoilApi
import coil.decode.DataSource
import coil.decode.ImageSource
import coil.disk.DiskCache
import coil.fetch.FetchResult
import coil.fetch.Fetcher
import coil.fetch.SourceResult
import coil.key.Keyer
import coil.request.Options
import com.app.syncshot.data.FirebaseRepo
import com.google.firebase.storage.StorageReference
import kotlinx.coroutines.tasks.await
import okio.Buffer
import okio.FileSystem
import okio.Path.Companion.toOkioPath
import java.io.Closeable
import java.io.File
import java.io.IOException

/** Authenticated Storage previews use Coil's bounded disk cache. Originals
 *  stay on the existing lazy download path. */
@OptIn(ExperimentalCoilApi::class)
class StorageFetcher(
    private val ref: StorageReference,
    private val options: Options,
    private val diskCache: DiskCache?,
) : Fetcher {

    override suspend fun fetch(): FetchResult {
        val thumbnail = ref.name == "thumb.webp"
        if (!thumbnail) {
            val file = File.createTempFile("syncshot-", ".preview", options.context.cacheDir)
            try {
                FirebaseRepo.downloadFull(ref, file)
                return SourceResult(
                    source = ImageSource(file.toOkioPath(), FileSystem.SYSTEM, null, Closeable { file.delete() }),
                    mimeType = null,
                    dataSource = DataSource.NETWORK,
                )
            } catch (error: Exception) {
                file.delete()
                throw error
            }
        }
        val cache = diskCache
        val key = options.diskCacheKey ?: ref.path
        if (cache != null && options.diskCachePolicy.readEnabled) {
            cache.openSnapshot(key)?.let { snapshot ->
                return SourceResult(
                    source = ImageSource(snapshot.data, cache.fileSystem, key, snapshot),
                    mimeType = null,
                    dataSource = DataSource.DISK,
                )
            }
        }
        val bytes = ref.getBytes(MAX_THUMB_BYTES).await()
        if (cache != null && options.diskCachePolicy.writeEnabled) {
            cache.openEditor(key)?.let { editor ->
                try {
                    cache.fileSystem.write(editor.metadata) { }
                    cache.fileSystem.write(editor.data) { write(bytes) }
                    editor.commit()
                } catch (_: IOException) {
                    editor.abort()
                }
            }
        }
        return SourceResult(
            source = ImageSource(Buffer().apply { write(bytes) }, options.context),
            mimeType = null,
            dataSource = DataSource.NETWORK,
        )
    }

    class Factory : Fetcher.Factory<StorageReference> {
        override fun create(data: StorageReference, options: Options, imageLoader: ImageLoader) =
            StorageFetcher(data, options, imageLoader.diskCache)
    }

    companion object {
        private const val MAX_THUMB_BYTES = 2L * 1024 * 1024
    }
}

class StorageKeyer : Keyer<StorageReference> {
    override fun key(data: StorageReference, options: Options): String = data.path
}
