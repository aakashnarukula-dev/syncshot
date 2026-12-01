package com.app.syncshot.data

import com.google.firebase.Firebase
import com.google.firebase.functions.functions
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.tasks.await

object AccountAccess {
    private data class Verified(val owner: String, val expiresAt: Long, val refreshAt: Long)
    private val checkMutex = Mutex()
    @Volatile private var verified: Verified? = null

    fun canReadCachedLibrary(): Boolean = verified?.let {
        FirebaseRepo.signedIn && it.owner == FirebaseRepo.uid && System.currentTimeMillis() < it.expiresAt
    } == true

    suspend fun check(): Boolean = checkMutex.withLock {
        val owner = FirebaseRepo.uid?.takeIf { FirebaseRepo.signedIn } ?: return@withLock false
        val now = System.currentTimeMillis()
        verified?.takeIf { it.owner == owner && now < it.refreshAt }?.let { return@withLock now < it.expiresAt }
        val data = Firebase.functions.getHttpsCallable("getAccess").call().await().getData() as? Map<*, *>
        check(FirebaseRepo.uid == owner) { "Account changed while verifying access" }
        val deadline = System.currentTimeMillis() + 15_000
        val expiresAt = when (data?.get("state")) {
            "licensed" -> Long.MAX_VALUE
            "expired" -> 0L
            "trial" -> (data["expiresAt"] as? Number)?.toLong() ?: error("Could not verify trial expiry")
            else -> error("Could not verify account access")
        }
        verified = Verified(owner, expiresAt, deadline)
        System.currentTimeMillis() < expiresAt
    }
    suspend fun requireActive() {
        check(check()) { "Your trial has ended. Open SyncShot to review your account access." }
    }
}
