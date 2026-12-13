package com.app.syncshot

import com.app.syncshot.data.ImageFiles
import com.app.syncshot.data.Hashing
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test
import java.io.File
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.nio.file.Files

class ImageFilesTest {
    @Test
    fun streams_across_buffer_boundaries_and_rejects_over_limit_or_empty_images() {
        val bytes = ByteArray(20_000) { it.toByte() }
        val output = ByteArrayOutputStream()
        ImageFiles.copyImage(bytes.inputStream(), output, bytes.size.toLong(), "too large")
        assertArrayEquals(bytes, output.toByteArray())
        assertThrows(IllegalArgumentException::class.java) {
            ImageFiles.copyImage(bytes.inputStream(), ByteArrayOutputStream(), 19_999, "too large")
        }
        assertThrows(IOException::class.java) {
            ImageFiles.copyImage(ByteArray(0).inputStream(), ByteArrayOutputStream(), 1, "too large")
        }
    }

    @Test
    fun failed_original_download_leaves_no_visible_file_or_partial_copy() = runBlocking {
        val dir = Files.createTempDirectory("syncshot-transfer-test").toFile()
        val target = File(dir, "shot.png")
        try {
            val failure = runCatching {
                ImageFiles.writeCachedFile(target) {
                    it.writeText("partial")
                    throw IOException("disconnected")
                }
            }
            assertEquals("disconnected", failure.exceptionOrNull()?.message)
            assertEquals(emptyList<String>(), dir.list()?.toList())
            val bytes = ByteArray(20_000) { it.toByte() }
            assertEquals(target, ImageFiles.writeCachedFile(target) { it.writeBytes(bytes) })
            assertEquals(Hashing.sha256(bytes), Hashing.sha256(target))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun maps_real_image_mime_types_to_safe_extensions() {
        assertEquals("png", ImageFiles.extensionForMime("image/png"))
        assertEquals("jpg", ImageFiles.extensionForMime("image/jpeg"))
        assertEquals("jpg", ImageFiles.extensionForMime("image/jpg"))
        assertEquals("heic", ImageFiles.extensionForMime("image/heif"))
        assertEquals("webp", ImageFiles.extensionForMime("image/webp"))
    }

    @Test
    fun derives_share_and_gallery_mime_from_the_actual_filename() {
        assertEquals("image/jpeg", ImageFiles.mimeForFile(File("captured.jpg")))
        assertEquals("image/heic", ImageFiles.mimeForFile(File("captured.heic")))
        assertEquals("image/png", ImageFiles.mimeForFile(File("captured.unknown")))
    }

    @Test
    fun migrates_a_legacy_png_name_to_the_real_extension() {
        val dir = Files.createTempDirectory("syncshot-image-files").toFile()
        val legacy = File(dir, "shot.png").apply { writeText("jpeg bytes") }
        val canonical = File(dir, "shot.jpg")

        assertEquals(canonical, ImageFiles.canonicalize(legacy, canonical))
        assertEquals("jpeg bytes", canonical.readText())
        assertEquals(false, legacy.exists())
        dir.deleteRecursively()
    }
}
