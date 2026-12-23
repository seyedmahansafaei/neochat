package com.neoaurora.neochat

import android.content.Context
import android.content.SharedPreferences
import androidx.core.content.edit

/** What the app remembers, in its private storage (excluded from backups). */
object Prefs {
    private lateinit var p: SharedPreferences

    fun init(c: Context) {
        p = c.applicationContext.getSharedPreferences("neochat", Context.MODE_PRIVATE)
    }

    /** Origin of the chosen server, e.g. https://chat.example.com:8443; empty before the first setup. */
    val server: String get() = p.getString("server", "")!!

    /** SHA-256 of the self-made certificate the person accepted for this server, or empty. */
    val pin: String get() = p.getString("pin", "")!!

    val token: String get() = p.getString("token", "")!!
    val notify: Boolean get() = p.getBoolean("notify", true)
    val lang: String get() = p.getString("lang", "")!!

    var batteryAsked: Boolean
        get() = p.getBoolean("batteryAsked", false)
        set(v) = p.edit { putBoolean("batteryAsked", v) }

    /** Another server means another account: its sign-in is not carried over. */
    fun setServer(origin: String, pin: String) = p.edit {
        if (origin != server) remove("token")
        putString("server", origin)
        putString("pin", pin)
    }

    /** Returns whether anything changed. */
    fun setState(token: String, notify: Boolean, lang: String): Boolean {
        if (token == this.token && notify == this.notify && lang == this.lang) return false
        p.edit {
            putString("token", token)
            putBoolean("notify", notify)
            putString("lang", lang)
        }
        return true
    }

    fun signedOut() = p.edit { remove("token") }
}
