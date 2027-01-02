package com.app.syncshot.sync

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.provider.MediaStore.Images.Media
import android.util.Base64
import com.app.syncshot.data.FirebaseRepo
import com.google.firebase.Firebase
import com.google.firebase.firestore.ListenerRegistration
import com.google.firebase.firestore.firestore
import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException
import java.net.Inet4Address
import java.net.InetAddress
import java.net.Proxy
import java.security.KeyStore
import java.security.cert.CertificateFactory
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.supervisorScope
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.Response

/** Delivers recent originals directly on the local link; normal Firebase upload
 * always runs independently. Only endpoints from this owner's device list are
 * used, with the advertised certificate as the sole TLS trust anchor. */
internal class LocalScreenshotTransfer(private val context: Context) {
    private data class Target(
        val address: InetAddress,
        val port: Int,
        val token: String,
        val certificate: String,
        val advertisedAt: Long,
    )

    @Volatile private var targets = emptyList<Target>()
    private var registration: ListenerRegistration? = null

    fun start(owner: String) {
        registration?.remove()
        registration = Firebase.firestore.collection("users").document(owner).collection("devices")
            .whereEqualTo("platform", "mac").limit(16).addSnapshotListener { snapshot, _ ->
                if (FirebaseRepo.uid != owner || snapshot == null) return@addSnapshotListener
                targets = snapshot.documents.mapNotNull { doc ->
                    if (doc.getBoolean("revoked") == true) return@mapNotNull null
                    val host = privateIpv4(doc.getString("localReceiver.host")) ?: return@mapNotNull null
                    val port = doc.getLong("localReceiver.port")?.takeIf { it in 1024..65535 } ?: return@mapNotNull null
                    val token = doc.getString("localReceiver.token")?.takeIf(::validToken) ?: return@mapNotNull null
                    val certificate = doc.getString("localReceiver.certificate")?.takeIf { it.length in 80..4096 }
                        ?: return@mapNotNull null
                    val time = doc.getTimestamp("localReceiver.advertisedAt")?.toDate()?.time ?: return@mapNotNull null
                    Target(host, port.toInt(), token, certificate, time)
                }.sortedByDescending { it.advertisedAt }
            }
    }

    fun stop() {
        registration?.remove()
        registration = null
        targets = emptyList()
    }

    suspend fun send(owner: String, uri: Uri, original: File) = supervisorScope {
        if (targets.isEmpty() || FirebaseRepo.uid != owner || original.length() !in 1..MAX_BYTES) return@supervisorScope
        val manager = context.getSystemService(ConnectivityManager::class.java) ?: return@supervisorScope
        val network = manager.activeNetwork ?: return@supervisorScope
        val capabilities = manager.getNetworkCapabilities(network) ?: return@supervisorScope
        if (!capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) &&
            !capabilities.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) return@supervisorScope
        val routes = manager.getLinkProperties(network)?.routes ?: return@supervisorScope
        val capturedAt = captureTime(uri) ?: return@supervisorScope
        val now = System.currentTimeMillis()
        if (now - capturedAt !in -5_000..20_000) return@supervisorScope

        targets.asSequence().filter { target ->
            now - target.advertisedAt in -5_000..150_000 && routes.any { route ->
                !route.isDefaultRoute && route.gateway?.isAnyLocalAddress != false &&
                    route.destination.contains(target.address)
            }
        }.take(2).forEach { target ->
            launch(Dispatchers.IO) {
                if (FirebaseRepo.uid != owner) return@launch
                try {
                    post(network, target, capturedAt, original)
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    // A sleeping Mac, denied permission, or isolated Wi-Fi
                    // network leaves Firebase in charge of the transfer.
                }
            }
        }
    }

    private fun captureTime(uri: Uri): Long? = try {
        context.contentResolver.query(uri, arrayOf(Media.DATE_TAKEN, Media.DATE_ADDED), null, null, null)?.use {
            if (it.moveToFirst()) it.getLong(0).takeIf { time -> time > 0 } ?: it.getLong(1) * 1_000 else null
        }
    } catch (_: RuntimeException) {
        null
    }

    private suspend fun post(network: Network, target: Target, capturedAt: Long, original: File) {
        val certificate = CertificateFactory.getInstance("X.509").generateCertificate(
            ByteArrayInputStream(Base64.decode(target.certificate, Base64.NO_WRAP)),
        )
        val store = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
            load(null)
            setCertificateEntry("SyncShot receiver", certificate)
        }
        val managers = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(store) }
        val trust = managers.trustManagers.single() as X509TrustManager
        val tls = SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), null) }
        val client = OkHttpClient.Builder()
            .socketFactory(network.socketFactory)
            .sslSocketFactory(tls.socketFactory, trust)
            .proxy(Proxy.NO_PROXY)
            .followRedirects(false)
            .retryOnConnectionFailure(false)
            .connectTimeout(600, TimeUnit.MILLISECONDS)
            .callTimeout(1800, TimeUnit.MILLISECONDS)
            .build()
        val request = Request.Builder()
            .url("https://${target.address.hostAddress}:${target.port}/v1/screenshot")
            .header("Authorization", "Bearer ${target.token}")
            .header("X-SyncShot-Captured-Ms", capturedAt.toString())
            .header("Connection", "close")
            .post(original.asRequestBody())
            .build()
        suspendCancellableCoroutine<Unit> { continuation ->
            val call = client.newCall(request)
            continuation.invokeOnCancellation { call.cancel() }
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) {
                    continuation.resumeWithException(e)
                }

                override fun onResponse(call: Call, response: Response) {
                    response.close()
                    continuation.resume(Unit)
                }
            })
        }
    }

    companion object {
        private const val MAX_BYTES = 4L * 1024 * 1024
        private val decimalOctet = Regex("[0-9]{1,3}")
        private val tokenFormat = Regex("[a-zA-Z0-9+/]{43}=")

        internal fun validToken(token: String): Boolean = tokenFormat.matches(token)

        internal fun privateIpv4(host: String?): InetAddress? {
            val octets = host?.split('.') ?: return null
            if (octets.size != 4 || octets.any { !decimalOctet.matches(it) }) return null
            val bytes = ByteArray(4)
            for ((index, octet) in octets.withIndex()) {
                bytes[index] = (octet.toInt().takeIf { it in 0..255 } ?: return null).toByte()
            }
            val address = InetAddress.getByAddress(bytes)
            return address.takeIf { it is Inet4Address && it.isSiteLocalAddress }
        }
    }
}
