// SPDX-License-Identifier: MIT OR Apache-2.0

package io.torflix.app

import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.webkit.ConsoleMessage
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import org.json.JSONObject
import org.json.JSONArray
import java.io.ByteArrayInputStream
import java.io.File
import java.lang.ref.WeakReference

/**
 * The app's window: the same pages as the desktop app, in a full-screen WebView, served by the
 * engine (NodeBackend). The page reaches the app through `window.tpNative` (play a video in the
 * TV's player, stop it, open a link, leave), and hears from it through
 * `window.__tpNativeEmit(name, payloadJson)`: the remote's Back key and the TV player's reports.
 * Each start it also looks for a newer Torflix (Updater), and covers the page while it updates.
 */
class MainActivity : Activity(), NodeBackend.Listener, Updater.Listener {
    companion object {
        private const val TAG = "TorflixPage"
        private const val START_TIMEOUT_MS = 45_000L
        /** The same artwork hosts as on the desktop. */
        private val IMAGE_HOSTS = Regex("""(^|\.)(tvmaze\.com|wikimedia\.org)$|^images\.metahub\.space$""")

        private var current: WeakReference<MainActivity>? = null

        fun phoneCommand(request: JSONObject) {
            val activity = current?.get() ?: return
            val command = request.optString("command")
            if ((command == "playItem" || command == "browse") && PlayerActivity.isInFront()) {
                activity.afterPlayer = request
                PlayerActivity.closeFromApp(null)
                return
            }
            val handled = PlayerActivity.phoneCommand(request)
            if (handled != null || !activity.hasWindowFocus() || Updater.state !is Updater.State.Idle) {
                Rpc.post("phoneRemoteAck", JSONArray().put(request.optString("id")).put(handled == true))
            } else {
                activity.emitToPage("phone-command", request)
            }
        }

        /** Delivers an event to the page, from anywhere in the app. */
        fun emit(name: String, payload: JSONObject?) {
            Handler(Looper.getMainLooper()).post { current?.get()?.emitToPage(name, payload) }
        }
    }

    private val main = Handler(Looper.getMainLooper())
    private val tvLayout by lazy {
        val mode = resources.configuration.uiMode and Configuration.UI_MODE_TYPE_MASK
        mode == Configuration.UI_MODE_TYPE_TELEVISION || packageManager.hasSystemFeature(PackageManager.FEATURE_LEANBACK)
    }
    private var updatePrompt: AlertDialog? = null
    private var promptState: Updater.State? = null
    private var afterPlayer: JSONObject? = null
    private lateinit var web: WebView
    private lateinit var status: TextView
    private lateinit var startupPanel: LinearLayout
    private lateinit var retryButton: Button
    private lateinit var update: UpdateScreen
    private var loadedBridge: NodeBackend.Bridge? = null
    private var pageUrl: String? = null
    private var pageLoad = 0L
    private var failed = false
    private var leaving = false
    private val startTimeout = Runnable {
        showProblem(getString(if (loadedBridge == null) R.string.start_timeout else R.string.engine_page_failed))
    }

    @SuppressLint("SetJavaScriptEnabled", "JavascriptInterface")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (tvLayout) requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE
        current = WeakReference(this)
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        web = WebView(this).apply {
            setBackgroundColor(Color.rgb(11, 11, 15))
            isFocusable = true
            isFocusableInTouchMode = true
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                mediaPlaybackRequiresUserGesture = false
                allowFileAccess = false
                allowContentAccess = false
                javaScriptCanOpenWindowsAutomatically = false
                setSupportMultipleWindows(false)
                setSupportZoom(false)
                cacheMode = WebSettings.LOAD_NO_CACHE
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            }
            webViewClient = PageClient()
            webChromeClient = PageChrome()
            addJavascriptInterface(NativeBridge(), "tpNative")
        }
        status = TextView(this).apply {
            setTextColor(Color.WHITE)
            textSize = 20f
            gravity = Gravity.CENTER
            text = getString(R.string.starting)
        }
        retryButton = Button(this).apply {
            setText(R.string.retry_action)
            visibility = View.GONE
            setOnClickListener {
                loadedBridge = null
                pageUrl = null
                startEngine(restart = true)
            }
        }
        startupPanel = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            val padding = (24 * resources.displayMetrics.density).toInt()
            setPadding(padding, padding, padding, padding)
            setBackgroundColor(Color.rgb(11, 11, 15))
            addView(ScrollView(this@MainActivity).apply {
                isFillViewport = true
                addView(status)
            }, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
            addView(retryButton, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT))
        }
        update = UpdateScreen(this)
        setContentView(FrameLayout(this).apply {
            addView(web, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
            addView(startupPanel, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
            addView(update, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        })
        startEngine()
        // A start of the app, not the window coming back after its page's renderer stopped.
        if (savedInstanceState == null) Updater.check(this)
        if (intent?.action == Updater.ACTION_STATUS) Updater.onStatus(this, intent)
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        if (::web.isInitialized) web.invalidate()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (intent.action == Updater.ACTION_STATUS) Updater.onStatus(this, intent)
    }

    override fun onUpdateState(state: Updater.State) {
        if (promptState == state && updatePrompt?.isShowing == true) return
        updatePrompt?.dismiss()
        updatePrompt = null
        promptState = null
        val details = when (state) {
            is Updater.State.Available -> state.release.version to state.release.notes
            is Updater.State.Notes -> state.version to state.notes
            else -> null
        }
        if (details == null && state !is Updater.State.NeedsPermission) {
            update.show(state)
            return
        }
        update.show(Updater.State.Idle)
        promptState = state
        val builder = AlertDialog.Builder(this)
        if (details != null) {
            val (version, notes) = details
            val detail = when {
                state is Updater.State.Available -> R.string.update_official_build
                version == BuildConfig.VERSION_NAME -> R.string.update_current
                else -> R.string.update_no_package
            }
            builder.setTitle(getString(R.string.update_whats_new, version))
                .setMessage(getString(R.string.update_notes_body, BuildConfig.VERSION_NAME,
                    notes.ifBlank { getString(R.string.update_no_notes) }, getString(detail)))
            if (state is Updater.State.Available) {
                builder.setPositiveButton(R.string.update_download_action) { _, _ -> Updater.ok(this) }
            }
        } else {
            builder.setTitle(R.string.update_install_permission).setMessage(R.string.update_permission)
                .setPositiveButton(R.string.update_open_settings) { _, _ -> Updater.ok(this) }
        }
        val dismiss = if (state is Updater.State.Notes) R.string.update_close_action else R.string.update_later_action
        updatePrompt = builder.setNegativeButton(dismiss) { _, _ -> Updater.later(this) }
            .setOnCancelListener { Updater.later(this) }.show()
        updatePrompt?.getButton(AlertDialog.BUTTON_NEGATIVE)?.requestFocus()
    }

    private fun startEngine(restart: Boolean = false) {
        failed = false
        status.text = getString(R.string.starting)
        retryButton.visibility = View.GONE
        startupPanel.visibility = View.VISIBLE
        main.removeCallbacks(startTimeout)
        main.postDelayed(startTimeout, START_TIMEOUT_MS)
        NodeBackend.addListener(this)
        if (restart) NodeBackend.retry(this) else NodeBackend.start(this)
    }

    override fun onReady(bridge: NodeBackend.Bridge) {
        if (leaving || isDestroyed || loadedBridge === bridge) return
        // A new engine has a new cookie, even when it reuses the previous loopback port.
        loadedBridge = bridge
        val url = "${bridge.origin}/renderer/index.html?load=${++pageLoad}"
        pageUrl = url
        main.removeCallbacks(startTimeout)
        main.postDelayed(startTimeout, START_TIMEOUT_MS)
        failed = false
        retryButton.visibility = View.GONE
        status.text = getString(R.string.starting)
        startupPanel.visibility = View.VISIBLE
        val cookies = CookieManager.getInstance()
        cookies.setCookie(bridge.origin, "tp=${bridge.token}; Path=/; SameSite=Strict") { saved ->
            if (!isCurrentPage(url) || failed) return@setCookie
            if (!saved) {
                showProblem(getString(R.string.engine_page_failed))
                return@setCookie
            }
            cookies.flush()
            web.loadUrl(url)
        }
    }

    private fun isCurrentPage(url: String): Boolean =
        url == pageUrl && loadedBridge != null && loadedBridge === NodeBackend.bridge && !leaving && !isDestroyed

    override fun onFailed(message: String) {
        showProblem(message)
    }

    private fun showProblem(message: String) {
        main.removeCallbacks(startTimeout)
        failed = true
        status.text = message
        startupPanel.visibility = View.VISIBLE
        retryButton.visibility = View.VISIBLE
        retryButton.requestFocus()
    }

    private fun emitToPage(name: String, payload: JSONObject?) {
        val json = payload?.toString() ?: "null"
        web.evaluateJavascript("window.__tpNativeEmit && window.__tpNativeEmit(${JSONObject.quote(name)}, ${JSONObject.quote(json)})", null)
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val key = event.keyCode
        if (Updater.state !is Updater.State.Idle) {
            // The update screen has the remote: OK goes on, Back puts the update off.
            if (event.action == KeyEvent.ACTION_DOWN && update.visibility == View.VISIBLE) {
                when (key) {
                    KeyEvent.KEYCODE_DPAD_UP -> update.scrollPage(View.FOCUS_UP)
                    KeyEvent.KEYCODE_DPAD_DOWN -> update.scrollPage(View.FOCUS_DOWN)
                }
            }
            if (event.action == KeyEvent.ACTION_UP) {
                when (key) {
                    KeyEvent.KEYCODE_BACK -> Updater.later(this)
                    KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> Updater.ok(this)
                }
            }
            return true
        }
        if (key == KeyEvent.KEYCODE_BACK) {
            // The page decides what Back does (close a panel, go back a page, or leave).
            if (event.action == KeyEvent.ACTION_UP) {
                if (startupPanel.visibility == View.VISIBLE) leave() else emitToPage("tv-back", null)
            }
            return true
        }
        return super.dispatchKeyEvent(event)
    }

    private fun leave() {
        leaving = true
        finish()
    }

    override fun onResume() {
        super.onResume()
        web.onResume()
        afterPlayer?.let { if (it.optLong("expires") > System.currentTimeMillis()) emitToPage("phone-command", it) }
        afterPlayer = null
        Updater.attach(this, this)
    }

    override fun onPause() {
        Updater.detach(this)
        web.onPause()
        super.onPause()
    }

    override fun onDestroy() {
        updatePrompt?.dismiss()
        main.removeCallbacks(startTimeout)
        NodeBackend.removeListener(this)
        loadedBridge = null
        val ownsEngine = current?.get() === this
        if (ownsEngine) current = null
        web.destroy()
        // Let a replacement Activity keep using the engine.
        if (leaving && ownsEngine) NodeBackend.stop()
        super.onDestroy()
    }

    private fun allowed(uri: Uri): Boolean {
        val host = uri.host ?: return false
        return when (uri.scheme) {
            "http" -> host == "127.0.0.1"
            "https" -> IMAGE_HOSTS.containsMatchIn(host)
            else -> false
        }
    }

    private inner class PageClient : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            // The page never navigates away from the app.
            val origin = loadedBridge?.origin ?: return true
            return !request.url.toString().startsWith("$origin/")
        }

        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            if (allowed(request.url)) return null
            Log.w(TAG, "blocked ${request.url}")
            return WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", emptyMap(), ByteArrayInputStream(ByteArray(0)))
        }

        override fun onPageFinished(view: WebView, url: String) {
            if (failed || !isCurrentPage(url)) return
            main.removeCallbacks(startTimeout)
            startupPanel.visibility = View.GONE
            web.requestFocus()
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            pageFailed(request)
        }

        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
            pageFailed(request)
        }

        private fun pageFailed(request: WebResourceRequest) {
            if (request.isForMainFrame && isCurrentPage(request.url.toString())) {
                showProblem(getString(R.string.engine_page_failed))
            }
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            Log.e(TAG, "the page's renderer stopped; starting the window again")
            recreate()
            return true
        }
    }

    private inner class PageChrome : WebChromeClient() {
        override fun onConsoleMessage(message: ConsoleMessage): Boolean {
            val line = "${message.message()} (${message.sourceId()}:${message.lineNumber()})"
            when (message.messageLevel()) {
                ConsoleMessage.MessageLevel.ERROR -> Log.e(TAG, line)
                ConsoleMessage.MessageLevel.WARNING -> Log.w(TAG, line)
                else -> Log.i(TAG, line)
            }
            return true
        }

        /** No grey play button over the search page's preview frames. */
        override fun getDefaultVideoPoster(): Bitmap = Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888)
    }

    /** `window.tpNative`. Called on a WebView thread; everything runs on the main thread. */
    private inner class NativeBridge {
        @JavascriptInterface
        fun usesTvLayout(): Boolean = tvLayout

        @JavascriptInterface
        fun checkForUpdates() { runOnUiThread { Updater.check(this@MainActivity, manual = true) } }

        /** Play was pressed: the TV's player opens now and waits for the stream (`play`). */
        @JavascriptInterface
        fun prepare(spec: String) {
            main.post { preparePlayer(spec) }
        }

        @JavascriptInterface
        fun copyNotice(message: String) {
            main.post { Toast.makeText(this@MainActivity, message.take(180), Toast.LENGTH_LONG).show() }
        }

        @JavascriptInterface
        fun play(spec: String) {
            main.post { openPlayer(spec) }
        }

        /** That press came to nothing: its waiting player closes. */
        @JavascriptInterface
        fun cancel(playId: Int) {
            main.post { PlayerActivity.cancelPending(playId) }
        }

        /** A stream stopped: its player closes (not one opening for another video). */
        @JavascriptInterface
        fun stopStream(streamId: Int) {
            main.post { PlayerActivity.closeFromApp(streamId) }
        }

        @JavascriptInterface
        fun stop() {
            main.post { PlayerActivity.closeFromApp(null) }
        }

        @JavascriptInterface
        fun storageVolumes(): String {
            val bridge = NodeBackend.bridge
            return DownloadVolumes.snapshot(applicationContext, bridge?.volumeId, bridge?.downloadDirectory)
        }

        @JavascriptInterface
        fun selectStorageVolume(id: String): Boolean {
            val active = NodeBackend.bridge?.let { DownloadVolumes.Target(it.volumeId, it.downloadDirectory) }
            return DownloadVolumes.select(applicationContext, id, active)
        }

        @JavascriptInterface
        fun requestStorageCache(request: Int, clearId: String, expectedDirectory: String): Boolean = runCatching {
            val bridge = NodeBackend.bridge ?: return false
            val active = DownloadVolumes.Target(bridge.volumeId, bridge.downloadDirectory)
            val targets = DownloadVolumes.cacheTargets(applicationContext, active)
            if (clearId.isNotEmpty() && (0 until targets.length()).none { index ->
                val target = targets.getJSONObject(index)
                target.optString("id") == clearId && target.optString("directory") == expectedDirectory &&
                    target.optBoolean("writable")
            }) return false
            Rpc.storageCache(bridge, JSONArray().put(targets).put(clearId)) { result ->
                if (loadedBridge === bridge && bridge === NodeBackend.bridge && !leaving && !isDestroyed) {
                    emitToPage("storage-cache", JSONObject().put("request", request)
                        .put("result", result ?: JSONObject.NULL))
                }
            }
            true
        }.getOrDefault(false)

        @JavascriptInterface
        fun openLink(url: String) {
            main.post { openExternal(url) }
        }

        @JavascriptInterface
        fun exit() {
            main.post { leave() }
        }
    }

    private fun preparePlayer(spec: String) {
        val request = try {
            JSONObject(spec)
        } catch (e: Exception) {
            Log.w(TAG, "bad prepare request: ${e.message}")
            return
        }
        request.put("pending", true)
        request.put("pressedAt", SystemClock.elapsedRealtime())
        PlayerActivity.expectPreparation(request.optInt("playId", -1))
        startPlayer(request)
    }

    private fun openPlayer(spec: String) {
        val request = try {
            JSONObject(spec)
        } catch (e: Exception) {
            Log.w(TAG, "bad play request: ${e.message}")
            return
        }
        // Only the engine's own stream server.
        val url = request.optString("url")
        if (!url.startsWith("http://127.0.0.1:")) {
            Log.w(TAG, "refused to play $url")
            return
        }
        request.optJSONArray("subtitles")?.let { list ->
            val dir = File(cacheDir, "subtitles")
            for (i in 0 until list.length()) {
                val s = list.optJSONObject(i) ?: continue
                // By address, from the stream server too; or as SRT text, which goes to a file:
                // an Intent carries at most about 1 MB, and a few SRT files are more.
                if (s.has("url")) {
                    if (!s.optString("url").startsWith("http://127.0.0.1:")) s.remove("url")
                    continue
                }
                if (!s.has("srt")) continue
                dir.mkdirs()
                val file = File(dir, "${request.optInt("streamId", -1)}-$i.srt")
                file.writeText(s.optString("srt"))
                s.remove("srt")
                s.put("file", file.path)
            }
        }
        startPlayer(request)
    }

    private fun startPlayer(request: JSONObject) {
        startActivity(
            Intent(this, PlayerActivity::class.java)
                .putExtra(PlayerActivity.EXTRA_SPEC, request.toString())
                // Straight to the picture: no opening animation to wait through.
                .addFlags(Intent.FLAG_ACTIVITY_NO_ANIMATION),
        )
    }

    private fun openExternal(url: String) {
        if (!Regex("^https?://\\S+$", RegexOption.IGNORE_CASE).matches(url)) return
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
        } catch (e: ActivityNotFoundException) {
            Toast.makeText(this, R.string.no_browser, Toast.LENGTH_LONG).show()
        }
    }
}
