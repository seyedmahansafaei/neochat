package com.neoaurora.neochat

import android.Manifest
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.concurrent.TimeUnit
import kotlin.random.Random

/**
 * Keeps the notification connection to the server (server/apppush.go) while someone is signed in,
 * so messages and calls arrive with the app closed and without a third-party push service. During
 * a call it also keeps the microphone and camera available in the background.
 */
class PushService : Service() {
    /** Everything below is touched on the main thread only. */
    private var http: OkHttpClient? = null
    private var socket: WebSocket? = null
    private var target = "" // what the current connection was made for
    private var failures = 0
    private var ready = false
    private val main = App.main
    private val reconnect = Runnable { connect() }

    private val network = object : ConnectivityManager.NetworkCallback() {
        // Wi-Fi and mobile data swap: do not wait for the old connection to time out.
        override fun onAvailable(n: Network) {
            main.post {
                failures = 0
                restart()
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        foreground()
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(network)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        foreground()
        when (intent?.action) {
            DISMISS -> intent.getStringExtra(MainActivity.EXTRA_TAG)?.let { Notifier.cancel(this, it) }
            OFF -> {
                // Tell the server, so calls no longer count this phone as reachable.
                socket?.send("""{"t":"off"}""")
            }
        }
        if (!wanted() && !App.inCall) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (key() != target) restart() else if (socket == null) connect()
        return START_STICKY
    }

    override fun onDestroy() {
        alive = false
        streaming = false
        main.removeCallbacks(reconnect)
        getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(network)
        socket?.close(1000, null)
        socket = null
        super.onDestroy()
    }

    private fun key() = listOf(Prefs.server, Prefs.pin, Prefs.token, Prefs.lang).joinToString("\n")

    private fun foreground() {
        alive = true
        var type = 0
        if (Build.VERSION.SDK_INT >= 34) type = ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
        if (App.inCall && Build.VERSION.SDK_INT >= 30) {
            fun has(p: String) = ContextCompat.checkSelfPermission(this, p) == PackageManager.PERMISSION_GRANTED
            if (has(Manifest.permission.RECORD_AUDIO)) type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            if (has(Manifest.permission.CAMERA)) type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA
        }
        val text = if (App.inCall) R.string.service_call else if (ready) R.string.service_text else R.string.service_waiting
        val n = NotificationCompat.Builder(this, Notifier.SERVICE)
            .setSmallIcon(R.drawable.ic_notify)
            .setColor(getColor(R.color.accent))
            .setContentTitle(getString(R.string.app_name))
            .setContentText(getString(text))
            .setOngoing(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setContentIntent(
                PendingIntent.getActivity(
                    this, 0,
                    Intent(this, MainActivity::class.java).setAction(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER),
                    PendingIntent.FLAG_IMMUTABLE,
                ),
            )
            .build()
        try {
            ServiceCompat.startForeground(this, NOTIFICATION, n, type)
        } catch (e: RuntimeException) {
            // The microphone type is refused when a call was started from the background.
            Log.w(TAG, "foreground type $type", e)
            val plain = if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0
            runCatching { ServiceCompat.startForeground(this, NOTIFICATION, n, plain) }
        }
    }

    private fun restart() {
        socket?.cancel()
        socket = null
        setReady(false)
        connect()
    }

    private fun setReady(v: Boolean) {
        streaming = v
        if (ready == v) return
        ready = v
        foreground()
    }

    private fun connect() {
        main.removeCallbacks(reconnect)
        if (socket != null || !wanted()) return
        val now = key()
        if (http == null || now != target) {
            http = Net.client(Prefs.pin).newBuilder()
                // Notices a dead connection, and keeps mobile networks from dropping a quiet one.
                .pingInterval(2, TimeUnit.MINUTES)
                .readTimeout(0, TimeUnit.SECONDS)
                .build()
        }
        target = now
        val request = Request.Builder().url("${Prefs.server}/api/push/stream").build()
        socket = http!!.newWebSocket(request, Listener(Prefs.token, Prefs.lang))
    }

    private fun lost(ws: WebSocket, code: Int) {
        if (ws !== socket) return
        socket = null
        setReady(false)
        // An older server has no such address: the page stays connected instead (MainActivity), and
        // we look again now and then in case the server was updated.
        val delay = if (code == 404) 30 * 60_000L
        else (2_000L shl failures.coerceAtMost(7)).coerceAtMost(4 * 60_000L)
        failures++
        main.removeCallbacks(reconnect)
        main.postDelayed(reconnect, (delay * (0.8 + Random.nextDouble() * 0.4)).toLong())
    }

    private inner class Listener(val token: String, val lang: String) : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            val d = JSONObject().put("token", token).put("lang", lang.ifEmpty { "fa" })
            webSocket.send(JSONObject().put("t", "auth").put("d", d).toString())
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            main.post { if (webSocket === socket) handle(webSocket, text) }
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(1000, null)
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            main.post { lost(webSocket, 0) }
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            val code = response?.code ?: 0
            main.post { lost(webSocket, code) }
        }
    }

    private fun handle(ws: WebSocket, text: String) {
        val m = runCatching { JSONObject(text) }.getOrNull() ?: return
        val d = m.optJSONObject("d")
        when (m.optString("t")) {
            "ready" -> {
                failures = 0
                setReady(true)
            }
            "push" -> {
                val note = d?.optJSONObject("note") ?: return
                // On screen the page shows it (and rings) itself.
                if (!App.onScreen) Notifier.show(this, Note.of(note))
                ws.send("""{"t":"ack","d":{"id":${d.optLong("id")}}}""")
            }
            "cancel" -> Notifier.stopRinging(this, d?.optString("tag").orEmpty())
            "auth_error" -> {
                // Signed out from another device; the page finds out itself when it opens.
                Prefs.signedOut()
                stopSelf()
            }
        }
    }

    companion object {
        private const val TAG = "NeoChat"
        private const val NOTIFICATION = 42
        const val DISMISS = "dismiss"
        private const val OFF = "off"

        /** The notification connection is up, so the page need not stay connected in the background. */
        @Volatile var streaming = false
            private set

        @Volatile private var alive = false

        private fun wanted() = Prefs.server.isNotEmpty() && Prefs.token.isNotEmpty() && Prefs.notify

        /** Starts, updates or stops the service after the sign-in, a setting or a call changed. */
        fun update(c: Context) {
            val run = wanted() || App.inCall
            if (!run && !alive) return
            val i = Intent(c, PushService::class.java).setAction(if (run) null else OFF)
            try {
                ContextCompat.startForegroundService(c, i)
            } catch (e: IllegalStateException) {
                Log.w(TAG, "cannot start from the background", e) // the next opening of the app does
            }
        }
    }
}

/** The connection comes back after a restart of the phone or an update of the app. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(c: Context, i: Intent) {
        if (i.action == Intent.ACTION_BOOT_COMPLETED || i.action == Intent.ACTION_MY_PACKAGE_REPLACED) PushService.update(c)
    }
}
