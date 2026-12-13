package com.app.syncshot.data

import android.content.Context
import android.util.AtomicFile
import com.google.firebase.Firebase
import com.google.firebase.functions.functions
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withContext
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File
import java.io.IOException

object AccountAccess {
    private const val CACHED_LAUNCH_MILLIS = 5 * 60_000L
    internal data class Verified(val owner: String, val expiresAt: Long, val checkedAt: Long) {
        fun launchAccessUntil(uid: String, now: Long): Long? {
            if (owner != uid || checkedAt < 0 || checkedAt > now || now - checkedAt >= CACHED_LAUNCH_MILLIS) return null
            return minOf(expiresAt, checkedAt + CACHED_LAUNCH_MILLIS).takeIf { now < it }
        }
    }
    private val checkMutex = Mutex()
    private val cacheLock = Any()
    @Volatile private var verified: Verified? = null

    private fun cachedFile(context: Context) = AtomicFile(File(context.noBackupFilesDir, "library-access"))

    suspend fun cachedLibraryUntil(context: Context): Long? {
        val owner = FirebaseRepo.uid?.takeIf { FirebaseRepo.signedIn } ?: return null
        val now = System.currentTimeMillis()
        val current = verified?.takeIf { it.owner == owner }
        if (current != null) return current.expiresAt.takeIf { now < it }
        val cached = withContext(Dispatchers.IO) {
            synchronized(cacheLock) {
                try {
                    DataInputStream(cachedFile(context).openRead()).use {
                        Verified(it.readUTF(), it.readLong(), it.readLong())
                    }
                } catch (_: IOException) {
                    null
                }
            }
        }
        if (FirebaseRepo.uid != owner) return null
        val evaluatedAt = System.currentTimeMillis()
        val updated = verified?.takeIf { it.owner == owner }
        if (updated != null) return updated.expiresAt.takeIf { evaluatedAt < it }
        return cached?.launchAccessUntil(owner, evaluatedAt)
    }

    fun clear(context: Context) {
        synchronized(cacheLock) {
            verified = null
            cachedFile(context).delete()
        }
    }

    suspend fun check(context: Context): Boolean = checkMutex.withLock {
        val owner = FirebaseRepo.uid?.takeIf { FirebaseRepo.signedIn } ?: return@withLock false
        val now = System.currentTimeMillis()
        verified?.takeIf { it.owner == owner && now - it.checkedAt in 0 until 15_000 }?.let {
            return@withLock now < it.expiresAt
        }
        val data = Firebase.functions.getHttpsCallable("getAccess").call().await().getData() as? Map<*, *>
        val expiresAt = when (data?.get("state")) {
            "licensed" -> Long.MAX_VALUE
            "expired" -> 0L
            "trial" -> (data["expiresAt"] as? Number)?.toLong() ?: error("Could not verify trial expiry")
            else -> error("Could not verify account access")
        }
        val access = Verified(owner, expiresAt, System.currentTimeMillis())
        synchronized(cacheLock) {
            check(FirebaseRepo.uid == owner) { "Account changed while verifying access" }
            verified = access
        }
        withContext(Dispatchers.IO) {
            synchronized(cacheLock) {
                if (FirebaseRepo.uid != owner || verified !== access) return@synchronized
                val file = cachedFile(context)
                if (access.expiresAt <= access.checkedAt) {
                    file.delete()
                    return@synchronized
                }
                try {
                    val output = file.startWrite()
                    try {
                        DataOutputStream(output).apply {
                            writeUTF(access.owner)
                            writeLong(access.expiresAt)
                            writeLong(access.checkedAt)
                            flush()
                        }
                        file.finishWrite(output)
                    } catch (_: IOException) {
                        file.failWrite(output)
                    }
                } catch (_: IOException) {
                    // The server result is still usable without the launch cache.
                }
            }
        }
        System.currentTimeMillis() < expiresAt
    }
    suspend fun requireActive(context: Context) {
        check(check(context)) { "Your trial has ended. Open SyncShot to review your account access." }
    }
}
