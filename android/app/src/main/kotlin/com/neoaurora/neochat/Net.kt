package com.neoaurora.neochat

import android.annotation.SuppressLint
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.internal.tls.OkHostnameVerifier
import org.json.JSONObject
import java.io.IOException
import java.security.KeyStore
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLException
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

/**
 * Connections of the app itself. A certificate must be valid for the phone, or be exactly the one
 * the person accepted for this server (many self-hosted servers make their own).
 */
object Net {
    fun sha256(cert: X509Certificate): String =
        MessageDigest.getInstance("SHA-256").digest(cert.encoded).joinToString("") { "%02x".format(it) }

    /** AB12 CD34 … in lines, for comparing with the server admin. */
    fun readable(hash: String): String =
        hash.uppercase().chunked(4).chunked(4).joinToString("\n") { it.joinToString(" ") }

    private val system: X509TrustManager by lazy {
        TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
            .apply { init(null as KeyStore?) }
            .trustManagers.filterIsInstance<X509TrustManager>().first()
    }

    @SuppressLint("CustomX509TrustManager")
    class PinTrust(private val pin: String, private val base: X509TrustManager) : X509TrustManager {
        /** The certificate that was refused, for asking the person about it. */
        @Volatile var refused: X509Certificate? = null

        override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
            if (pin.isNotEmpty() && sha256(chain[0]) == pin) return
            try {
                base.checkServerTrusted(chain, authType)
            } catch (e: CertificateException) {
                refused = chain[0]
                throw e
            }
        }

        override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) =
            throw CertificateException("not a server")

        override fun getAcceptedIssuers(): Array<X509Certificate> = base.acceptedIssuers
    }

    fun trust(pin: String) = PinTrust(pin, system)

    fun client(pin: String, trust: PinTrust = trust(pin)): OkHttpClient {
        val ssl = SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), null) }
        return OkHttpClient.Builder()
            .sslSocketFactory(ssl.socketFactory, trust)
            .hostnameVerifier { host, session ->
                OkHostnameVerifier.verify(host, session) || run {
                    val leaf = session.peerCertificates.firstOrNull() as? X509Certificate
                    val ok = leaf != null && pin.isNotEmpty() && sha256(leaf) == pin
                    if (!ok) trust.refused = leaf
                    ok
                }
            }
            .followSslRedirects(false)
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .build()
    }

    fun origin(u: HttpUrl): String {
        val host = if (u.host.contains(':')) "[${u.host}]" else u.host
        return "${u.scheme}://$host" + if (u.port == HttpUrl.defaultPort(u.scheme)) "" else ":${u.port}"
    }

    /** What the person typed, as an https origin; null when it cannot be one. */
    fun parseServer(typed: String): String? {
        var s = typed.trim().map { c ->
            when (c) {
                in '۰'..'۹' -> '0' + (c - '۰')
                in '٠'..'٩' -> '0' + (c - '٠')
                else -> c
            }
        }.joinToString("")
        if (s.isEmpty() || s.any { it.isWhitespace() }) return null
        // Calls and secret chats need https, so there is nothing to gain from http.
        if (s.startsWith("http://", ignoreCase = true)) s = s.substring(7)
        if (!s.startsWith("https://", ignoreCase = true)) {
            if (s.contains("://")) return null
            s = "https://$s"
        }
        val u = s.toHttpUrlOrNull() ?: return null
        if (u.username.isNotEmpty() || !(u.host.contains('.') || u.host.contains(':') || u.host == "localhost")) return null
        return origin(u)
    }

    fun sameOrigin(url: String, origin: String): Boolean =
        origin.isNotEmpty() && url.toHttpUrlOrNull()?.let { origin(it) } == origin

    sealed interface Check {
        /** origin may differ from the one asked for: the server redirected to its real address. */
        data class Ok(val origin: String) : Check
        data class UnknownCert(val hash: String) : Check
        data object NotNeoChat : Check
        data object Unreachable : Check
    }

    /** Looks for a NeoChat at the address. Blocking. */
    fun check(origin: String, pin: String): Check {
        val trust = trust(pin)
        val http = client(pin, trust)
        try {
            http.newCall(Request.Builder().url("$origin/api/config").build()).execute().use { res ->
                val body = res.body?.source()?.let { it.request(256 * 1024L); it.buffer.clone().readUtf8() }.orEmpty()
                val config = runCatching { JSONObject(body) }.getOrNull()
                return if (res.isSuccessful && config != null && config.has("appName") && config.has("registration"))
                    Check.Ok(origin(res.request.url))
                else Check.NotNeoChat
            }
        } catch (e: SSLException) {
            return trust.refused?.let { Check.UnknownCert(sha256(it)) } ?: Check.Unreachable
        } catch (e: IOException) {
            return Check.Unreachable
        } finally {
            http.connectionPool.evictAll()
        }
    }
}
