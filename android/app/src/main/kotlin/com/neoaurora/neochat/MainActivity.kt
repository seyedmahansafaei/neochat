package com.neoaurora.neochat

import android.Manifest
import android.animation.ObjectAnimator
import android.animation.PropertyValuesHolder
import android.animation.ValueAnimator
import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.net.http.SslCertificate
import android.net.http.SslError
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.os.SystemClock
import android.provider.MediaStore
import android.provider.Settings
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.WindowManager
import android.view.animation.AccelerateDecelerateInterpolator
import android.webkit.GeolocationPermissions
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.graphics.ColorUtils
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.ByteArrayInputStream
import java.io.File
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import org.json.JSONObject

/**
 * The NeoChat client of the chosen server, in a WebView. The page is loaded from the server, so it
 * always fits the server's version; bridge.js and this class add what only an app can do.
 */
class MainActivity : ComponentActivity() {
    private lateinit var root: FrameLayout
    private var web: WebView? = null
    private lateinit var offline: LinearLayout
    private lateinit var offlineText: TextView
    private var splash: View? = null
    private lateinit var files: Files
    private var fullscreen: View? = null
    private var fullscreenDone: WebChromeClient.CustomViewCallback? = null
    private var pageReady = false
    private var failed = false
    private var suspended = false
    private val origin = Prefs.server

    // --- permissions and results, one request at a time ---

    private var afterPermissions: ((Map<String, Boolean>) -> Unit)? = null
    private val askPermissions = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { r ->
        afterPermissions.also { afterPermissions = null }?.invoke(r)
    }
    private var chooser: ValueCallback<Array<Uri>>? = null
    private var captures: List<Uri> = emptyList()
    private val pickFiles = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        val picked = if (r.resultCode == Activity.RESULT_OK) pickedFiles(r.data) else null
        chooser?.onReceiveValue(picked)
        chooser = null
    }

    private fun has(p: String) = ContextCompat.checkSelfPermission(this, p) == PackageManager.PERMISSION_GRANTED

    private fun withPermissions(list: List<String>, then: () -> Unit) {
        val missing = list.filterNot(::has)
        if (missing.isEmpty() || afterPermissions != null) return then()
        afterPermissions = { then() }
        askPermissions.launch(missing.toTypedArray())
    }

    // --- life of the screen ---

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (origin.isEmpty() || intent.action == CHANGE_SERVER) {
            startActivity(Intent(this, ServerActivity::class.java))
            if (origin.isEmpty()) return finish()
        }
        files = Files(applicationContext)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        root = FrameLayout(this).apply { setBackgroundColor(getColor(R.color.page)) }
        offline = offlineView()
        root.addView(offline, FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT, Gravity.CENTER))
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            // The page is laid out between the bars and above the keyboard, on every Android version.
            val b = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime(),
            )
            if (fullscreen == null) v.setPadding(b.left, b.top, b.right, b.bottom) else v.setPadding(0, 0, 0, 0)
            WindowInsetsCompat.CONSUMED
        }
        setContentView(root)

        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) ||
            !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)
        ) {
            offlineText.setText(R.string.webview_old)
            offline.visibility = View.VISIBLE
            return
        }
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val w = web
                when {
                    fullscreen != null -> leaveFullscreen()
                    !failed && w != null && w.canGoBack() -> w.goBack()
                    else -> moveTaskToBack(true)
                }
            }
        })
        showSplash()
        web = createWeb().also {
            root.addView(it, 0, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
            it.loadUrl(origin + startPath(if (savedInstanceState == null) intent else null))
        }
        PushService.update(this)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (intent.action == CHANGE_SERVER) {
            startActivity(Intent(this, ServerActivity::class.java))
            return
        }
        if (intent.action != OPEN) return
        val chat = intent.getLongExtra(EXTRA_CHAT, 0)
        val url = localPath(intent.getStringExtra(EXTRA_URL))
        if (chat == 0L && url == null) return
        if (pageReady && !failed) {
            call("open", JSONObject().put("chatId", chat).put("url", url ?: "").put("tag", intent.getStringExtra(EXTRA_TAG)))
        } else {
            web?.loadUrl(origin + startPath(intent))
        }
    }

    private fun startPath(i: Intent?): String {
        if (i?.action != OPEN) return "/"
        localPath(i.getStringExtra(EXTRA_URL))?.let { return it }
        val chat = i.getLongExtra(EXTRA_CHAT, 0)
        return if (chat > 0) "/?chat=$chat" else "/"
    }

    /** Only a path of this server ("/call/x"), never another site ("//evil"). */
    private fun localPath(s: String?): String? = s?.takeIf { it.startsWith("/") && !it.startsWith("//") && !it.contains('\\') }

    override fun onStart() {
        super.onStart()
        App.onScreen = true
        Notifier.clearAll(this)
        App.main.removeCallbacks(goQuiet)
        if (suspended) {
            suspended = false
            call("background", false)
        }
    }

    override fun onStop() {
        super.onStop()
        App.onScreen = false
        App.main.postDelayed(goQuiet, QUIET_AFTER)
    }

    /**
     * In the background the notification connection takes over and the page disconnects, so the
     * person is not shown as online. With an older server (no such connection) the page stays.
     */
    private val goQuiet = object : Runnable {
        override fun run() {
            if (App.onScreen || isDestroyed || web == null) return
            if (PushService.streaming && !App.inCall) {
                if (!suspended) {
                    suspended = true
                    call("background", true)
                }
            } else App.main.postDelayed(this, QUIET_AFTER)
        }
    }

    override fun onDestroy() {
        App.main.removeCallbacks(goQuiet)
        chooser?.onReceiveValue(null)
        chooser = null
        web?.let {
            root.removeView(it)
            it.destroy()
            if (App.inCall) {
                App.inCall = false
                PushService.update(this)
            }
        }
        web = null
        super.onDestroy()
    }

    /** The logo breathes over the empty page until the app inside is ready, then it opens up. */
    private fun showSplash() {
        val size = (96 * resources.displayMetrics.density).toInt()
        val logo = ImageView(this).apply { setImageResource(R.mipmap.ic_launcher) }
        val cover = FrameLayout(this).apply {
            background = AuroraDrawable(context).apply { start() }
            isClickable = true
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
            addView(logo, FrameLayout.LayoutParams(size, size, Gravity.CENTER))
        }
        root.addView(cover, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        splash = cover
        // The page has an opening of its own with the logo; this one shows only when it takes longer.
        logo.alpha = 0f
        logo.animate().alpha(1f).setStartDelay(900).setDuration(300).start()
        if (ValueAnimator.areAnimatorsEnabled()) {
            ObjectAnimator.ofPropertyValuesHolder(
                logo,
                PropertyValuesHolder.ofFloat(View.SCALE_X, 1f, 1.08f),
                PropertyValuesHolder.ofFloat(View.SCALE_Y, 1f, 1.08f),
            ).apply {
                duration = 800
                repeatCount = ValueAnimator.INFINITE
                repeatMode = ValueAnimator.REVERSE
                interpolator = AccelerateDecelerateInterpolator()
                start()
                cover.tag = this
            }
        }
        // Whatever the page does, it is not kept covered for long.
        cover.postDelayed(::hideSplash, 12_000)
    }

    private fun hideSplash() {
        val cover = splash as? FrameLayout ?: return
        splash = null
        (cover.tag as? ObjectAnimator)?.cancel()
        cover.isClickable = false
        // The page starts under the same sky, so the logo opens into it.
        cover.getChildAt(0).animate().scaleX(1.9f).scaleY(1.9f).alpha(0f).setStartDelay(0).setDuration(320).start()
        cover.animate().alpha(0f).setDuration(420).withEndAction { root.removeView(cover) }.start()
    }

    private fun offlineView(): LinearLayout {
        fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()
        fun button(text: Int, action: () -> Unit) = Button(this).apply {
            setText(text)
            isAllCaps = false
            setBackgroundResource(R.drawable.button)
            setTextColor(getColor(android.R.color.white))
            stateListAnimator = null
            setOnClickListener { action() }
        }
        offlineText = TextView(this).apply {
            textSize = 17f
            gravity = Gravity.CENTER
            setTextColor(getColor(R.color.text))
        }
        return LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            visibility = View.GONE
            setPadding(dp(32), dp(32), dp(32), dp(32))
            addView(offlineText, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
            addView(button(R.string.retry) { web?.loadUrl("$origin/") ?: recreate() }, LinearLayout.LayoutParams(MATCH_PARENT, dp(52)).apply { topMargin = dp(24) })
            addView(button(R.string.change_server) { startActivity(Intent(context, ServerActivity::class.java)) }, LinearLayout.LayoutParams(MATCH_PARENT, dp(52)).apply { topMargin = dp(12) })
        }
    }

    private fun showOffline(message: Int) {
        failed = true
        pageReady = false
        hideSplash()
        offlineText.setText(message)
        offline.visibility = View.VISIBLE
        web?.visibility = View.INVISIBLE
    }

    // --- the page ---

    private fun permission(): String = when {
        Notifier.allowed(this) -> "granted"
        Prefs.batteryAsked -> "denied"
        else -> "default"
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createWeb() = WebView(this).apply {
        setBackgroundColor(getColor(R.color.page))
        overScrollMode = View.OVER_SCROLL_NEVER
        settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false // ringtones and calls start without a tap
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setSupportZoom(false)
            textZoom = 100
            userAgentString = "$userAgentString NeoChatAndroid/${packageManager.getPackageInfo(packageName, 0).versionName}"
        }
        val rules = setOf(origin)
        // Messages are accepted from the server's own pages only, and not from frames in them.
        WebViewCompat.addWebMessageListener(this, "NeoNative", rules) { _, message, source, mainFrame, _ ->
            if (mainFrame && Net.sameOrigin(source.toString(), origin)) {
                runCatching { JSONObject(message.data ?: "{}") }.getOrNull()?.let { fromPage(it.optString("t"), it.optJSONObject("d") ?: JSONObject()) }
            }
        }
        val script = assets.open("bridge.js").bufferedReader().use { it.readText() }
        WebViewCompat.addDocumentStartJavaScript(this, "window.__neoPermission='${permission()}';\n$script", rules)
        webViewClient = Client()
        webChromeClient = Chrome()
        setDownloadListener { url, _, disposition, type, _ ->
            when {
                !Net.sameOrigin(url, origin) -> external(Uri.parse(url))
                Build.VERSION.SDK_INT < 29 -> withPermissions(listOf(Manifest.permission.WRITE_EXTERNAL_STORAGE)) { files.download(url, disposition, type) }
                else -> files.download(url, disposition, type)
            }
        }
    }

    private fun call(name: String, arg: Any) {
        web?.evaluateJavascript("window.__neoApp&&window.__neoApp.$name(${if (arg is String) JSONObject.quote(arg) else arg})", null)
    }

    /** Messages of bridge.js; on the main thread. */
    private fun fromPage(type: String, d: JSONObject) {
        when (type) {
            "state" -> {
                pageReady = true
                hideSplash()
                if (Prefs.setState(d.optString("token"), d.optBoolean("notify", true), d.optString("lang"))) PushService.update(this)
                if (Prefs.token.isNotEmpty() && Prefs.notify) offerNotifications()
            }
            "theme" -> runCatching { Color.parseColor(d.optString("color")) }.onSuccess(::paintBars)
            "askNotify" -> askNotifications { call("setPermission", if (Notifier.allowed(this)) "granted" else "denied") }
            // The server's own notifications say the same, so these are for older servers.
            "notify" -> if (!App.onScreen && !PushService.streaming) Notifier.show(this, Note.of(d))
            "ring" -> if (!App.onScreen && !PushService.streaming) {
                Notifier.show(
                    this,
                    Note(d.optString("title"), getString(if (d.optBoolean("video")) R.string.incoming_video else R.string.incoming_call), "call-${d.optLong("chatId")}", d.optLong("chatId"), ring = true),
                )
            }
            "unnotify" -> d.optString("tag").let { if (it.startsWith("call-")) Notifier.stopRinging(this, it) else Notifier.cancel(this, it) }
            "call" -> {
                App.inCall = d.optBoolean("active")
                if (App.inCall) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                PushService.update(this)
            }
            "saveStart" -> {
                if (Build.VERSION.SDK_INT < 29 && !has(Manifest.permission.WRITE_EXTERNAL_STORAGE)) {
                    // The pieces follow at once; the person taps save again after allowing it.
                    withPermissions(listOf(Manifest.permission.WRITE_EXTERNAL_STORAGE)) {}
                } else files.start(d.optString("id"), d.optString("name"), d.optString("type"))
            }
            "saveChunk" -> files.chunk(d.optString("id"), d.optString("data"))
            "saveEnd" -> files.end(d.optString("id"))
            "saveFail" -> files.fail(d.optString("id"))
            "share" -> startActivity(
                Intent.createChooser(
                    Intent(Intent.ACTION_SEND).setType("text/plain")
                        .putExtra(Intent.EXTRA_SUBJECT, d.optString("title"))
                        .putExtra(Intent.EXTRA_TEXT, d.optString("text")),
                    null,
                ),
            )
            "changeServer" -> startActivity(Intent(this, ServerActivity::class.java))
            "exit" -> moveTaskToBack(true)
        }
    }

    private fun paintBars(color: Int) {
        val solid = ColorUtils.setAlphaComponent(color, 255)
        root.setBackgroundColor(solid)
        WindowInsetsControllerCompat(window, root).apply {
            val light = ColorUtils.calculateLuminance(solid) > 0.5
            isAppearanceLightStatusBars = light
            isAppearanceLightNavigationBars = light
        }
    }

    // --- notifications: the permission, and staying connected while the phone sleeps ---

    private var offered = false

    private fun offerNotifications() {
        if (offered) return
        offered = true
        if (Notifier.allowed(this)) offerBattery()
        else if (!Prefs.batteryAsked) askNotifications {
            call("setPermission", if (Notifier.allowed(this)) "granted" else "denied")
            offerBattery()
        }
    }

    private fun askNotifications(then: () -> Unit) {
        if (Build.VERSION.SDK_INT < 33) then() else withPermissions(listOf(Manifest.permission.POST_NOTIFICATIONS), then)
    }

    @SuppressLint("BatteryLife") // messages come over our own connection, there is no push service to wake us
    private fun offerBattery() {
        if (Prefs.batteryAsked || isFinishing) return
        Prefs.batteryAsked = true
        if (getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)) return
        AlertDialog.Builder(this)
            .setTitle(R.string.battery_title)
            .setMessage(R.string.battery_text)
            .setPositiveButton(R.string.allow) { _, _ ->
                try {
                    startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
                } catch (e: ActivityNotFoundException) {
                    Log.w("NeoChat", "no battery settings", e)
                }
            }
            .setNegativeButton(R.string.not_now, null)
            .show()
    }

    // --- links and files ---

    private fun external(u: Uri) {
        if (u.scheme?.lowercase() !in setOf("http", "https", "mailto", "tel", "sms", "geo")) return
        try {
            startActivity(Intent(Intent.ACTION_VIEW, u).addCategory(Intent.CATEGORY_BROWSABLE))
        } catch (e: ActivityNotFoundException) {
            Toast.makeText(this, R.string.no_app, Toast.LENGTH_SHORT).show()
        }
    }

    private fun capture(action: String, ext: String): Intent {
        val dir = File(cacheDir, "captures").apply { mkdirs() }
        // Yesterday's photos were uploaded long ago.
        dir.listFiles()?.filter { System.currentTimeMillis() - it.lastModified() > 24 * 3600_000L }?.forEach { it.delete() }
        val uri = FileProvider.getUriForFile(this, "$packageName.files", File(dir, "camera-${System.currentTimeMillis()}.$ext"))
        captures = captures + uri
        return Intent(action).putExtra(MediaStore.EXTRA_OUTPUT, uri).apply {
            clipData = ClipData.newRawUri("", uri)
            addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
    }

    private fun openChooser(p: WebChromeClient.FileChooserParams) {
        captures = emptyList()
        val types = p.acceptTypes.flatMap { it.split(',') }.map { it.trim() }.filter { it.isNotEmpty() }
            .mapNotNull { if (it.startsWith(".")) android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(it.drop(1)) else it }
        val get = Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE)
            .setType(types.singleOrNull() ?: "*/*")
            .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, p.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE)
        if (types.size > 1) get.putExtra(Intent.EXTRA_MIME_TYPES, types.toTypedArray())
        val camera = buildList {
            if (types.any { it.startsWith("image/") }) add(capture(MediaStore.ACTION_IMAGE_CAPTURE, "jpg"))
            if (types.any { it.startsWith("video/") }) add(capture(MediaStore.ACTION_VIDEO_CAPTURE, "mp4"))
        }
        val launch = {
            // Android refuses the camera app while our own camera permission is declared but off.
            val extra = if (has(Manifest.permission.CAMERA)) camera else emptyList()
            val i = if (p.isCaptureEnabled && extra.isNotEmpty()) extra[0]
            else Intent.createChooser(get, null).putExtra(Intent.EXTRA_INITIAL_INTENTS, extra.toTypedArray())
            try {
                pickFiles.launch(i)
            } catch (e: ActivityNotFoundException) {
                chooser?.onReceiveValue(null)
                chooser = null
                Toast.makeText(this, R.string.no_app, Toast.LENGTH_SHORT).show()
            }
        }
        if (p.isCaptureEnabled && camera.isNotEmpty()) withPermissions(listOf(Manifest.permission.CAMERA), launch) else launch()
    }

    private fun pickedFiles(data: Intent?): Array<Uri>? {
        val clip = data?.clipData
        val list = when {
            clip != null && clip.itemCount > 0 -> (0 until clip.itemCount).mapNotNull { clip.getItemAt(it).uri }
            data?.data != null -> listOf(data.data!!)
            else -> captures.filter { u -> runCatching { contentResolver.openFileDescriptor(u, "r")?.use { it.statSize > 0 } }.getOrNull() == true }
        }
        // Another app must not make us upload our own private files.
        return list.filter { it.scheme == "content" && (it.authority != "$packageName.files" || it in captures) }
            .toTypedArray().takeIf { it.isNotEmpty() }
    }

    private fun leaveFullscreen() {
        val v = fullscreen ?: return
        fullscreen = null
        root.removeView(v)
        web?.visibility = View.VISIBLE
        fullscreenDone?.onCustomViewHidden()
        fullscreenDone = null
        WindowInsetsControllerCompat(window, root).show(WindowInsetsCompat.Type.systemBars())
        ViewCompat.requestApplyInsets(root)
    }

    private inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (Net.sameOrigin(request.url.toString(), origin)) return false
            if (request.isForMainFrame) external(request.url)
            return true
        }

        override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
            failed = false
            pageReady = false
        }

        override fun onPageFinished(view: WebView, url: String?) {
            if (failed) return
            offline.visibility = View.GONE
            if (fullscreen == null) view.visibility = View.VISIBLE
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (request.isForMainFrame && !failed) showOffline(R.string.offline_title)
        }

        /** Goes on only with exactly the certificate the person accepted for this very server. */
        override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
            val leaf = x509(error.certificate)
            if (Prefs.pin.isNotEmpty() && leaf != null && Net.sha256(leaf) == Prefs.pin &&
                Net.sameOrigin(error.url.replaceFirst("wss://", "https://"), origin)
            ) {
                handler.proceed()
                return
            }
            handler.cancel()
            if (Net.sameOrigin(error.url, origin)) showOffline(R.string.offline_cert)
        }

        private fun x509(c: SslCertificate): X509Certificate? {
            if (Build.VERSION.SDK_INT >= 29) return c.x509Certificate
            val bytes = SslCertificate.saveState(c)?.getByteArray("x509-certificate") ?: return null
            return runCatching {
                CertificateFactory.getInstance("X.509").generateCertificate(ByteArrayInputStream(bytes)) as X509Certificate
            }.getOrNull()
        }

        /** Android ended the page's process (memory): start over instead of crashing with it. */
        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            root.removeView(view)
            view.destroy()
            web = null
            App.inCall = false
            PushService.update(this@MainActivity)
            // Once is an accident (the system took its memory); again and again it would only loop
            // over an empty page, so the person is told what helps.
            val now = SystemClock.elapsedRealtime()
            val again = lastCrash != 0L && now - lastCrash < 5 * 60_000
            lastCrash = now
            if (again) showOffline(R.string.webview_crash) else recreate()
            return true
        }
    }

    private inner class Chrome : WebChromeClient() {
        override fun onPermissionRequest(request: PermissionRequest) {
            if (!Net.sameOrigin(request.origin.toString(), origin)) return request.deny()
            val need = mapOf(
                PermissionRequest.RESOURCE_AUDIO_CAPTURE to Manifest.permission.RECORD_AUDIO,
                PermissionRequest.RESOURCE_VIDEO_CAPTURE to Manifest.permission.CAMERA,
            ).filterKeys { it in request.resources }
            withPermissions(need.values.toList()) {
                val ok = need.filterValues(::has).keys
                if (ok.isEmpty()) {
                    request.deny()
                    Toast.makeText(this@MainActivity, R.string.permission_denied, Toast.LENGTH_LONG).show()
                } else request.grant(ok.toTypedArray())
            }
        }

        override fun onGeolocationPermissionsShowPrompt(source: String, callback: GeolocationPermissions.Callback) {
            if (!Net.sameOrigin(source, origin)) return callback.invoke(source, false, false)
            val both = listOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)
            withPermissions(both) { callback.invoke(source, both.any(::has), false) }
        }

        override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
            chooser?.onReceiveValue(null)
            chooser = callback
            openChooser(params)
            return true
        }

        override fun onShowCustomView(view: View, callback: CustomViewCallback) {
            if (fullscreen != null) return callback.onCustomViewHidden()
            fullscreen = view
            fullscreenDone = callback
            web?.visibility = View.INVISIBLE
            root.addView(view, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
            WindowInsetsControllerCompat(window, root).apply {
                systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                hide(WindowInsetsCompat.Type.systemBars())
            }
            root.setPadding(0, 0, 0, 0)
        }

        override fun onHideCustomView() = leaveFullscreen()
    }

    companion object {
        /** When the browser engine last crashed; outlives the screen, which is made anew after it. */
        private var lastCrash = 0L

        const val OPEN = "com.neoaurora.neochat.OPEN"
        const val CHANGE_SERVER = "com.neoaurora.neochat.CHANGE_SERVER"
        const val EXTRA_CHAT = "chatId"
        const val EXTRA_URL = "url"
        const val EXTRA_TAG = "tag"

        /** A quick look at another app does not drop the page's connection. */
        private const val QUIET_AFTER = 20_000L
    }
}
