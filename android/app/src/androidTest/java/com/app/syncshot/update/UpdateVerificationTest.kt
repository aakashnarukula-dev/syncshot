package com.app.syncshot.update

import androidx.test.platform.app.InstrumentationRegistry
import com.app.syncshot.BuildConfig
import org.junit.Assert.*
import org.junit.Test
import java.io.File

class UpdateVerificationTest {
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext

    @Test fun manifestRequiresVersionedSyncShotAssetAndHash() {
        fun parse(url: String, hash: String) = UpdateRelease.parse(
            """{"versionCode":17,"versionName":"2.0.15","url":"$url","sha256":"$hash"}""")
        val url = "${APK_BASE}SyncShot-Android-2.0.15-${"ab".repeat(32)}.apk?alt=media"
        assertEquals(17L, parse(url, "ab".repeat(32)).code)
        assertTrue(runCatching { parse("https://example.com/app.apk", "ab".repeat(32)) }.isFailure)
        assertTrue(runCatching { parse(url.replace("2.0.15-", "2.0.14-"), "ab".repeat(32)) }.isFailure)
        assertTrue(runCatching { parse(url, "bad") }.isFailure)
    }

    @Test fun archiveMustMatchDigestPackageAndNewerVersion() {
        val thisApk = File(context.applicationInfo.sourceDir)
        val expected = UpdateRelease(BuildConfig.VERSION_CODE.toLong(), BuildConfig.VERSION_NAME, "", fileHash(thisApk))
        assertTrue(runCatching { verifyArchive(context, thisApk, expected) }.isFailure)
        assertTrue(runCatching { verifyArchive(context, thisApk, expected.copy(code = expected.code + 1)) }.isFailure)
        assertTrue(runCatching { verifyArchive(context, thisApk, expected.copy(sha256 = "00".repeat(32))) }.isFailure)
        val testApk = File(InstrumentationRegistry.getInstrumentation().context.applicationInfo.sourceDir)
        assertTrue(runCatching { verifyArchive(context, testApk, expected.copy(sha256 = fileHash(testApk))) }.isFailure)
    }
}
