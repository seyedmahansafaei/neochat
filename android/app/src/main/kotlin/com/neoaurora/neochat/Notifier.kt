package com.neoaurora.neochat

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject

/** One notification as the server describes it (pushPayload in server/push.go). */
data class Note(
    val title: String,
    val body: String,
    val tag: String,
    val chatId: Long = 0,
    val ring: Boolean = false,
    val silent: Boolean = false,
    val url: String = "",
) {
    companion object {
        fun of(d: JSONObject) = Note(
            title = d.optString("title").ifEmpty { "NeoChat" },
            body = d.optString("body"),
            tag = d.optString("tag").ifEmpty { "note" },
            chatId = d.optLong("chatId"),
            ring = d.optBoolean("ring"),
            silent = d.optBoolean("silent"),
            url = d.optString("url"),
        )
    }
}

object Notifier {
    private const val MESSAGES = "messages"
    private const val SILENT = "silent"
    private const val CALLS = "calls"
    const val SERVICE = "service"
    private const val ID = 1
    private const val RING_MS = 60_000L

    /** Unread lines per tag, so a second message does not hide the first one. */
    private val lines = HashMap<String, ArrayDeque<String>>()
    private val ringing = HashSet<String>()

    fun createChannels(c: Context) {
        val nm = c.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannels(
            listOf(
                NotificationChannel(MESSAGES, c.getString(R.string.ch_messages), NotificationManager.IMPORTANCE_HIGH),
                NotificationChannel(SILENT, c.getString(R.string.ch_silent), NotificationManager.IMPORTANCE_LOW),
                NotificationChannel(CALLS, c.getString(R.string.ch_calls), NotificationManager.IMPORTANCE_HIGH).apply {
                    setSound(
                        RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE),
                        AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                            .build(),
                    )
                    enableVibration(true)
                    vibrationPattern = longArrayOf(0, 1000, 700, 1000, 700)
                },
                NotificationChannel(SERVICE, c.getString(R.string.ch_service), NotificationManager.IMPORTANCE_MIN).apply {
                    setShowBadge(false)
                },
            ),
        )
    }

    fun allowed(c: Context): Boolean = Build.VERSION.SDK_INT < 33 ||
        ContextCompat.checkSelfPermission(c, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    private fun tap(c: Context, n: Note): PendingIntent {
        val i = Intent(c, MainActivity::class.java)
            .setAction("com.neoaurora.neochat.OPEN")
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            .putExtra(MainActivity.EXTRA_CHAT, n.chatId)
            .putExtra(MainActivity.EXTRA_URL, n.url)
            .putExtra(MainActivity.EXTRA_TAG, n.tag)
        return PendingIntent.getActivity(c, n.tag.hashCode(), i, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    private fun dismiss(c: Context, n: Note): PendingIntent = PendingIntent.getService(
        c,
        n.tag.hashCode(),
        Intent(c, PushService::class.java).setAction(PushService.DISMISS).putExtra(MainActivity.EXTRA_TAG, n.tag),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

    @Synchronized
    fun show(c: Context, n: Note) {
        if (!allowed(c)) return
        val b = NotificationCompat.Builder(c, if (n.ring) CALLS else if (n.silent) SILENT else MESSAGES)
            .setSmallIcon(R.drawable.ic_notify)
            .setColor(c.getColor(R.color.accent))
            .setContentTitle(n.title)
            .setContentText(n.body)
            .setAutoCancel(true)
            .setContentIntent(tap(c, n))
        if (n.ring) {
            ringing += n.tag
            b.setCategory(NotificationCompat.CATEGORY_CALL)
                .setPriority(NotificationCompat.PRIORITY_MAX)
                .setOngoing(true)
                .setTimeoutAfter(RING_MS)
                .addAction(0, c.getString(R.string.ignore), dismiss(c, n))
                .addAction(0, c.getString(R.string.answer), tap(c, n))
        } else {
            ringing -= n.tag
            val all = lines.getOrPut(n.tag) { ArrayDeque() }
            all += n.body
            while (all.size > 7) all.removeFirst()
            b.setCategory(NotificationCompat.CATEGORY_MESSAGE).setPriority(NotificationCompat.PRIORITY_HIGH)
            if (all.size == 1) b.setStyle(NotificationCompat.BigTextStyle().bigText(n.body))
            else b.setStyle(NotificationCompat.InboxStyle().also { s -> all.forEach(s::addLine) }).setNumber(all.size)
        }
        val built = b.build()
        // The ringtone repeats until the call is opened, ignored or over.
        if (n.ring) built.flags = built.flags or Notification.FLAG_INSISTENT
        try {
            NotificationManagerCompat.from(c).notify(n.tag, ID, built)
        } catch (e: SecurityException) {
            // The permission was withdrawn in this very moment.
        }
    }

    @Synchronized
    fun cancel(c: Context, tag: String) {
        lines -= tag
        ringing -= tag
        NotificationManagerCompat.from(c).cancel(tag, ID)
    }

    /** Takes back a ringing call, and only that: a "missed call" with the same tag stays. */
    @Synchronized
    fun stopRinging(c: Context, tag: String) {
        if (tag in ringing) cancel(c, tag)
    }

    /** The app came to the front: calls ring in the page now, and what was missed is there to see. */
    @Synchronized
    fun clearAll(c: Context) {
        (lines.keys + ringing).toList().forEach { cancel(c, it) }
    }
}
