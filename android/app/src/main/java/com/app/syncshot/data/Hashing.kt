package com.app.syncshot.data

import java.security.MessageDigest
import java.io.File
import java.security.DigestInputStream

object Hashing {
    fun sha256(bytes: ByteArray): String {
        val md = MessageDigest.getInstance("SHA-256")
        return md.digest(bytes).joinToString("") { "%02x".format(it) }
    }

    fun sha256(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        DigestInputStream(file.inputStream().buffered(), digest).use { input ->
            val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
            while (input.read(buffer) != -1) { /* Digest the next block. */ }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }
}
