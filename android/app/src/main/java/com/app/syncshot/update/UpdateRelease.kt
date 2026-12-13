package com.app.syncshot.update

import android.content.Context
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.pm.PackageInfoCompat
import org.json.JSONObject
import java.io.File
import java.io.InputStream
import java.net.URL
import java.security.MessageDigest
import javax.net.ssl.HttpsURLConnection

internal const val APK_BASE = "https://firebasestorage.googleapis.com/v0/b/syncshot-v2.firebasestorage.app/o/releases%2Fandroid%2F"
internal const val FEED = "https://syncshot-app.web.app/android-update-v2.json"
internal const val UPDATE_TOPIC = "syncshot_android_releases_v2"
private const val MAX_APK_BYTES = 200L * 1024 * 1024

internal data class UpdateRelease(val code: Long, val name: String, val url: String, val sha256: String, val notes: String = "") {
    companion object {
        fun parse(json: String): UpdateRelease {
            val data = JSONObject(json)
            val release = UpdateRelease(data.getLong("versionCode"), data.getString("versionName"),
                data.getString("url"), data.getString("sha256").lowercase(java.util.Locale.ROOT),
                data.optString("notes").trim())
            require(release.code > 0 && release.name.matches(Regex("""[0-9]+\.[0-9]+\.[0-9]+""")))
            require(release.url == "${APK_BASE}SyncShot-Android-${release.name}-${release.sha256}.apk?alt=media")
            require(release.sha256.matches(Regex("[a-f0-9]{64}")))
            return release
        }
    }
}

internal fun readManifestText(input: InputStream): String {
    val buffer = ByteArray(8193)
    var count = 0
    while (count < buffer.size) {
        val n = input.read(buffer, count, buffer.size - count)
        if (n == -1) break
        count += n
    }
    require(count in 1 until buffer.size)
    return buffer.decodeToString(0, count)
}

internal fun <T> readReleaseAsset(url: String, read: (InputStream, Long) -> T): T {
    val conn = URL(url).openConnection() as HttpsURLConnection
    conn.connectTimeout = 15_000
    conn.readTimeout = 45_000
    conn.useCaches = false
    try {
        check(conn.responseCode == 200)
        return conn.inputStream.use { read(it, conn.contentLengthLong) }
    } finally {
        conn.disconnect()
    }
}

internal fun downloadRelease(release: UpdateRelease, directory: File, onProgress: (Int) -> Unit): File {
    val dest = File(directory, "${release.sha256}.apk")
    if (dest.isFile && fileHash(dest) == release.sha256) return dest
    check(directory.isDirectory || directory.mkdirs())
    val part = File.createTempFile("download-", ".part", directory)
    try {
        readReleaseAsset(release.url) { input, length ->
            require(length <= MAX_APK_BYTES)
            part.outputStream().use { output ->
                val buffer = ByteArray(64 * 1024)
                var count = 0L
                var percent = -1
                while (true) {
                    val n = input.read(buffer)
                    if (n < 0) break
                    count += n
                    require(count <= MAX_APK_BYTES)
                    output.write(buffer, 0, n)
                    if (length > 0) {
                        val next = (count * 100 / length).toInt()
                        if (next != percent) { percent = next; onProgress(next) }
                    }
                }
                check(count > 0 && (length < 0 || count == length))
            }
        }
        check(fileHash(part) == release.sha256)
        check(part.renameTo(dest))
        return dest
    } finally { part.delete() }
}

internal fun fileHash(file: File): String {
    val digest = MessageDigest.getInstance("SHA-256")
    file.inputStream().buffered().use { input ->
        val buffer = ByteArray(64 * 1024)
        while (true) {
            val n = input.read(buffer)
            if (n < 0) break
            digest.update(buffer, 0, n)
        }
    }
    return digest.digest().joinToString("") { "%02x".format(it) }
}

@Suppress("DEPRECATION")
internal fun verifyArchive(context: Context, file: File, release: UpdateRelease) {
    check(fileHash(file) == release.sha256)
    val pm = context.packageManager
    val flags = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES
    val archive = checkNotNull(pm.getPackageArchiveInfo(file.path, flags))
    val installed = pm.getPackageInfo(context.packageName, flags)
    fun signers(info: PackageInfo) = (if (Build.VERSION.SDK_INT >= 28) info.signingInfo?.apkContentsSigners else info.signatures)?.toSet().orEmpty()
    check(archive.packageName == context.packageName)
    check(PackageInfoCompat.getLongVersionCode(archive) == release.code && release.code > PackageInfoCompat.getLongVersionCode(installed))
    check(signers(installed).isNotEmpty() && signers(archive) == signers(installed))
}
