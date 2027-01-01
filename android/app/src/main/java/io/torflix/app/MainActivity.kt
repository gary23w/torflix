// SPDX-License-Identifier: MIT OR Apache-2.0

package io.torflix.app

import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.graphics.Color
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
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import org.json.JSONObject
import java.io.File
import java.lang.ref.WeakReference

/**
 * The app's window: Torflix's TV screens (TvShell, the Raspberry Pi shell's design), drawn by
 * the app and run by the engine (NodeBackend). Videos play in the TV's own player
 * (PlayerActivity), which reports back through `emit`. Each start it also looks for a newer
 * Torflix (Updater), and covers the screens while it updates.
 */
class MainActivity : Activity(), NodeBackend.Listener, Updater.Listener {
    companion object {
        private const val TAG = "TorflixApp"
        private const val REQUEST_LAN = 3002
        private const val START_TIMEOUT_MS = 45_000L

        private var current: WeakReference<MainActivity>? = null

        /** Delivers the TV player's report to the screens, from anywhere in the app. */
        fun phoneCommand(request: JSONObject) {
            val activity = current?.get() ?: return
            val command = request.str("command")
            if ((command == "playItem" || command == "browse") && PlayerActivity.isInFront()) {
                activity.afterPlayer = request
                PlayerActivity.closeFromApp(null)
                return
            }
            val handled = PlayerActivity.phoneCommand(request)
            if (handled != null || !activity.hasWindowFocus() || Updater.state !is Updater.State.Idle) {
                Rpc.post("phoneRemoteAck", org.json.JSONArray().put(request.str("id")).put(handled == true))
            } else activity.shell.phoneCommand(request)
        }

        fun emit(name: String, payload: JSONObject?) {
            Handler(Looper.getMainLooper()).post {
                if (name == "native-player" && payload != null) current?.get()?.shell?.onPlayer(payload)
            }
        }
    }

    private var afterPlayer: JSONObject? = null
    private val main = Handler(Looper.getMainLooper())
    private var updatePrompt: AlertDialog? = null
    private var promptState: Updater.State? = null
    private lateinit var shell: TvShell
    private lateinit var status: TextView
    private lateinit var startupPanel: LinearLayout
    private lateinit var retryButton: Button
    private lateinit var update: UpdateScreen
    private var shownBridge: NodeBackend.Bridge? = null
    private var leaving = false
    private val startTimeout = Runnable { showProblem(getString(R.string.start_timeout)) }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        current = WeakReference(this)
        shell = TvShell(this)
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
                shownBridge = null
                startEngine(restart = true)
            }
        }
        startupPanel = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            val padding = (24 * resources.displayMetrics.density).toInt()
            setPadding(padding, padding, padding, padding)
            setBackgroundColor(BG)
            addView(ScrollView(this@MainActivity).apply {
                isFillViewport = true
                addView(status)
            }, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
            addView(retryButton, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT))
        }
        update = UpdateScreen(this)
        setContentView(FrameLayout(this).apply {
            if (!shell.isTv) fitPhoneInsets(this)
            addView(shell, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
            addView(startupPanel, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
            addView(update, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        })
        if (android.os.Build.VERSION.SDK_INT >= 33) {
            onBackInvokedDispatcher.registerOnBackInvokedCallback(
                android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT
            ) { navigateBack() }
        }
        startEngine()
        // A start of the app, not the window coming back (after a configuration change).
        if (BuildConfig.SELF_UPDATE && savedInstanceState == null) Updater.check(this)
        if (BuildConfig.SELF_UPDATE && intent?.action == Updater.ACTION_STATUS) Updater.onStatus(this, intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (BuildConfig.SELF_UPDATE && intent.action == Updater.ACTION_STATUS) Updater.onStatus(this, intent)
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

    private var afterLanGrant: (() -> Unit)? = null

    fun hasLanAccess() = android.os.Build.VERSION.SDK_INT < 37 ||
        checkSelfPermission(android.Manifest.permission.ACCESS_LOCAL_NETWORK) ==
            android.content.pm.PackageManager.PERMISSION_GRANTED

    fun withLanAccess(action: () -> Unit) {
        if (android.os.Build.VERSION.SDK_INT < 37 || hasLanAccess()) return action()
        if (afterLanGrant != null) return
        afterLanGrant = action
        requestPermissions(arrayOf(android.Manifest.permission.ACCESS_LOCAL_NETWORK), REQUEST_LAN)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != REQUEST_LAN) return
        val next = afterLanGrant ?: return
        afterLanGrant = null
        if (isFinishing || isDestroyed) return
        if (hasLanAccess()) next()
        else android.widget.Toast.makeText(this, R.string.lan_denied, android.widget.Toast.LENGTH_LONG).show()
    }

    private fun startEngine(restart: Boolean = false) {
        status.text = getString(R.string.starting)
        retryButton.visibility = View.GONE
        startupPanel.visibility = View.VISIBLE
        main.removeCallbacks(startTimeout)
        main.postDelayed(startTimeout, START_TIMEOUT_MS)
        NodeBackend.addListener(this)
        if (restart) NodeBackend.retry(this) else NodeBackend.start(this)
    }

    override fun onReady(bridge: NodeBackend.Bridge) {
        if (leaving || isDestroyed || shownBridge === bridge) return
        // A new engine (a retry, or a restart after it stopped): the screens start again on it.
        shownBridge = bridge
        main.removeCallbacks(startTimeout)
        retryButton.visibility = View.GONE
        startupPanel.visibility = View.GONE
        shell.start(bridge)
    }

    override fun onFailed(message: String) {
        showProblem(message)
    }

    private fun showProblem(message: String) {
        main.removeCallbacks(startTimeout)
        status.text = message
        startupPanel.visibility = View.VISIBLE
        retryButton.visibility = View.VISIBLE
        retryButton.requestFocus()
    }

    private fun navigateBack() {
        when {
            Updater.state !is Updater.State.Idle -> Updater.later(this)
            startupPanel.visibility == View.VISIBLE -> leave()
            else -> shell.handleBack()
        }
    }

    // Plain Activity has no dispatcher on API 24-32. Newer Android uses the
    // OnBackInvokedCallback registered in onCreate, including gesture navigation.
    @android.annotation.SuppressLint("GestureBackNavigation")
    @Deprecated("Legacy Android back dispatch through API 32")
    override fun onBackPressed() = navigateBack()

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val key = event.keyCode
        if (Updater.state !is Updater.State.Idle) {
            // Leave Back to Android so system gestures and TV keys use the same callback.
            when (key) {
                KeyEvent.KEYCODE_DPAD_UP, KeyEvent.KEYCODE_DPAD_DOWN -> {
                    if (event.action == KeyEvent.ACTION_DOWN && update.visibility == View.VISIBLE) {
                        update.scrollPage(if (key == KeyEvent.KEYCODE_DPAD_UP) View.FOCUS_UP else View.FOCUS_DOWN)
                    }
                }
                KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> {
                    if (event.action == KeyEvent.ACTION_UP) Updater.ok(this)
                }
                else -> return super.dispatchKeyEvent(event)
            }
            return true
        }
        if (startupPanel.visibility == View.VISIBLE) return super.dispatchKeyEvent(event)
        return shell.handleKey(event) || super.dispatchKeyEvent(event)
    }

    /** Quit: the screens are left (warm-ups cool down, a stream stops) and the engine stops. */
    fun leave() {
        if (leaving) return
        leaving = true
        shell.close()
        finish()
    }

    // ----- the TV's player, for the screens

    /** Play was pressed: the TV's player opens now and waits for the stream (`openPlayer`). */
    fun preparePlayer(request: JSONObject) {
        PlayerActivity.expectPreparation(request.optInt("playId", -1))
        request.put("pending", true)
        request.put("pressedAt", SystemClock.elapsedRealtime())
        startPlayer(request)
    }

    /** The stream is ready: `{ playId, streamId, url, title, resumePositionSecs, subtitles: [{ url, label, language?, selected }] }`. */
    fun openPlayer(request: JSONObject) {
        // Only the engine's own stream server.
        val url = request.optString("url")
        if (!url.startsWith("http://127.0.0.1:")) {
            Log.w(TAG, "refused to play $url")
            return
        }
        request.optJSONArray("subtitles")?.let { list ->
            for (i in 0 until list.length()) {
                val s = list.optJSONObject(i) ?: continue
                if (!s.optString("url").startsWith("http://127.0.0.1:")) s.remove("url")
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

    override fun onStart() {
        super.onStart()
        shell.visible(true)
    }

    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        if (level >= android.content.ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN && ::shell.isInitialized) {
            shell.trimPictures()
        }
    }

    override fun onStop() {
        shell.visible(false)
        super.onStop()
    }

    override fun onResume() {
        super.onResume()
        afterPlayer?.let { request ->
            afterPlayer = null
            shell.post {
                if (request.optLong("expires") > System.currentTimeMillis() && Updater.state is Updater.State.Idle) {
                    shell.phoneCommand(request)
                }
            }
        }
        if (BuildConfig.SELF_UPDATE) Updater.attach(this, this)
    }

    override fun onPause() {
        Updater.detach(this)
        super.onPause()
    }

    override fun onDestroy() {
        updatePrompt?.dismiss()
        main.removeCallbacks(startTimeout)
        NodeBackend.removeListener(this)
        shownBridge = null
        val ownsEngine = current?.get() === this
        if (ownsEngine) current = null
        if (!leaving) shell.detach()
        // Let a replacement Activity keep using the engine.
        if (leaving && ownsEngine) NodeBackend.stop()
        super.onDestroy()
    }
}
