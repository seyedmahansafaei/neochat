package com.neoaurora.neochat

import android.animation.ObjectAnimator
import android.animation.ValueAnimator
import android.app.AlertDialog
import android.content.Intent
import android.os.Bundle
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.animation.PathInterpolator
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.EditText
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import kotlin.concurrent.thread

/** Asks which NeoChat server to use, and about its certificate when the phone does not know it. */
class ServerActivity : ComponentActivity() {
    private lateinit var address: EditText
    private lateinit var error: TextView
    private lateinit var connect: Button
    private var busy = false

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(dp(28), dp(56), dp(28), dp(28))
        }
        fun add(v: View, top: Int, w: Int = MATCH_PARENT, h: Int = WRAP_CONTENT) =
            column.addView(v, LinearLayout.LayoutParams(w, h).apply { topMargin = dp(top) })

        add(ImageView(this).apply { setImageResource(R.mipmap.ic_launcher) }, 0, dp(88), dp(88))
        add(TextView(this).apply {
            setText(R.string.server_title)
            textSize = 23f
            gravity = Gravity.CENTER
            setTextColor(getColor(R.color.text))
            typeface = android.graphics.Typeface.DEFAULT_BOLD
        }, 20)
        add(TextView(this).apply {
            setText(R.string.server_hint)
            textSize = 15f
            gravity = Gravity.CENTER
            setTextColor(getColor(R.color.muted))
        }, 8)
        address = EditText(this).apply {
            setBackgroundResource(R.drawable.field)
            setPadding(dp(16), dp(15), dp(16), dp(15))
            hint = "chat.example.com"
            contentDescription = getString(R.string.server_title)
            textDirection = View.TEXT_DIRECTION_LTR
            textAlignment = View.TEXT_ALIGNMENT_TEXT_START
            layoutDirection = View.LAYOUT_DIRECTION_LTR
            isSingleLine = true
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            imeOptions = EditorInfo.IME_ACTION_GO
            setTextColor(getColor(R.color.text))
            setHintTextColor(getColor(R.color.muted))
            setText(Prefs.server.removePrefix("https://"))
            setOnEditorActionListener { _, _, _ -> submit(); true }
        }
        add(address, 28)
        error = TextView(this).apply {
            textSize = 14f
            setTextColor(getColor(R.color.error))
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
            visibility = View.GONE
        }
        add(error, 10)
        connect = Button(this).apply {
            setText(R.string.server_connect)
            setBackgroundResource(R.drawable.button)
            setTextColor(getColor(android.R.color.white))
            textSize = 16f
            isAllCaps = false
            stateListAnimator = null
            setOnClickListener { submit() }
        }
        add(connect, 18, MATCH_PARENT, dp(54))
        val scroll = ScrollView(this).apply {
            background = AuroraDrawable(context).apply { start() }
            isFillViewport = true
            addView(column)
        }
        ViewCompat.setOnApplyWindowInsetsListener(scroll) { v, insets ->
            val b = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime(),
            )
            v.setPadding(b.left, b.top, b.right, b.bottom)
            WindowInsetsCompat.CONSUMED
        }
        setContentView(scroll)
        if (savedInstanceState == null) enter(column)
    }

    /** The parts of the page rise into place one after another. */
    private fun enter(column: LinearLayout) {
        if (!ValueAnimator.areAnimatorsEnabled()) return
        for (i in 0 until column.childCount) {
            val v = column.getChildAt(i)
            v.alpha = 0f
            v.translationY = dp(26).toFloat()
            v.animate().alpha(1f).translationY(0f).setStartDelay(70L * i).setDuration(520)
                .setInterpolator(PathInterpolator(0.2f, 0.9f, 0.3f, 1f)).start()
        }
    }

    private fun fail(message: Int) {
        error.setText(message)
        error.visibility = View.VISIBLE
        // A short shake of the address, like shaking a head.
        if (ValueAnimator.areAnimatorsEnabled()) {
            val d = dp(8).toFloat()
            ObjectAnimator.ofFloat(address, View.TRANSLATION_X, 0f, -d, d, -d / 2, d / 2, 0f).setDuration(380).start()
        }
    }

    private fun setBusy(v: Boolean) {
        busy = v
        connect.isEnabled = !v
        connect.alpha = if (v) 0.6f else 1f
        connect.setText(if (v) R.string.server_checking else R.string.server_connect)
    }

    private fun submit() {
        if (busy) return
        error.visibility = View.GONE
        val origin = Net.parseServer(address.text.toString()) ?: return fail(R.string.server_bad_address)
        check(origin, if (origin == Prefs.server) Prefs.pin else "")
    }

    private fun check(origin: String, pin: String) {
        setBusy(true)
        thread {
            val r = Net.check(origin, pin)
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                setBusy(false)
                when (r) {
                    is Net.Check.Ok -> done(r.origin, if (r.origin == origin) pin else "")
                    is Net.Check.UnknownCert -> askCert(origin, r.hash)
                    Net.Check.NotNeoChat -> fail(R.string.server_not_neochat)
                    Net.Check.Unreachable -> fail(R.string.server_unreachable)
                }
            }
        }
    }

    private fun askCert(origin: String, hash: String) {
        val changed = origin == Prefs.server && Prefs.pin.isNotEmpty()
        AlertDialog.Builder(this)
            .setTitle(R.string.cert_title)
            .setMessage(getString(if (changed) R.string.cert_changed else R.string.cert_new, "\u2066" + Net.readable(hash) + "\u2069"))
            .setPositiveButton(R.string.cert_trust) { _, _ -> check(origin, hash) }
            .setNegativeButton(R.string.cancel, null)
            .show()
    }

    private fun done(origin: String, pin: String) {
        Prefs.setServer(origin, pin)
        PushService.update(this)
        // A fresh page for the server: MainActivity is started anew.
        startActivity(
            Intent(this, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TASK or Intent.FLAG_ACTIVITY_NEW_TASK),
        )
        finish()
    }
}
