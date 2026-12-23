package com.neoaurora.neochat

import android.app.Application
import android.os.Handler
import android.os.Looper

class App : Application() {
    override fun onCreate() {
        super.onCreate()
        Prefs.init(this)
        Notifier.createChannels(this)
    }

    companion object {
        /** NeoChat is on screen: the page itself shows what arrives. */
        @Volatile var onScreen = false

        /** A call is running in the page. */
        @Volatile var inCall = false

        val main = Handler(Looper.getMainLooper())
    }
}
