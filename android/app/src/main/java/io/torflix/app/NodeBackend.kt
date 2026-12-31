// SPDX-License-Identifier: MIT OR Apache-2.0

package io.torflix.app

import android.content.Context
import android.net.wifi.WifiManager
import android.os.Build
import android.provider.Settings
import android.os.Handler
import android.os.Looper
import android.os.Process as AndroidProcess
import android.os.SystemClock
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.security.SecureRandom
import java.util.concurrent.TimeUnit
import java.util.concurrent.CopyOnWriteArraySet
import kotlin.concurrent.thread

/**
 * Torflix's engine: Node.js (shipped as libnode.so) running backend.mjs, the same services as
 * the desktop app, which serves its commands, events and pictures to the app's screens
 * (TvEngine) on 127.0.0.1 behind a per-run token. One per app process: it outlives the
 * activities, and starts again if it stops.
 */
object NodeBackend {
    private const val TAG = "TorflixNode"
    private const val READY = "TORFLIX_READY "
    private const val PID = "TORFLIX_PID "
    /** `TORFLIX_MULTICAST on|off`: sharing to TVs started or stopped (share.js). */
    private const val MULTICAST = "TORFLIX_MULTICAST "
    private const val MAX_RESTARTS = 5
    private const val KEPT_LINES = 12
    private const val STOP_WAIT_MS = 4_000L

    /** Where the engine's commands are served, and the token every request must carry. */
    data class Bridge(
        val port: Int, val token: String, val volumeId: String, val downloadDirectory: File,
        internal val storageToken: String,
    ) {
        val origin get() = "http://127.0.0.1:$port"
    }

    interface Listener {
        fun onReady(bridge: Bridge)
        fun onFailed(message: String)
    }

    @Volatile
    var bridge: Bridge? = null
        private set

    private val main = Handler(Looper.getMainLooper())
    private val listeners = CopyOnWriteArraySet<Listener>()
    private val lastLines = ArrayDeque<String>()
    private var process: Process? = null
    private var processPid: Int? = null
    private var sessionVolume: DownloadVolumes.Target? = null
    /** Held while sharing to TVs: without it Android drops the players' searches on Wi-Fi. */
    private var multicastLock: WifiManager.MulticastLock? = null
    private var starting = false
    private var stopping = false
    private var startAfterStop = false
    private var generation = 0L
    private var restarts = 0

    fun addListener(listener: Listener) {
        listeners.add(listener)
        bridge?.let { b -> main.post { if (bridge === b && listener in listeners) listener.onReady(b) } }
    }

    fun removeListener(listener: Listener) {
        listeners.remove(listener)
    }

    /** Starts the engine unless it runs (or is starting) already. */
    @Synchronized
    fun start(context: Context) {
        if (stopping && process != null) {
            startAfterStop = true
            return
        }
        if (process != null || starting) return
        starting = true
        stopping = false
        val app = context.applicationContext
        val run = ++generation
        thread(name = "torflix-node-start") { launch(app, run) }
    }

    /** Retry replaces an unresponsive child before opening a new bridge. */
    @Synchronized
    fun retry(context: Context) {
        restarts = 0
        val stalled = process
        val run = ++generation
        val app = context.applicationContext
        starting = true
        stopping = false
        startAfterStop = false
        bridge = null
        thread(name = "torflix-node-retry") {
            try {
                if (stalled != null) {
                    stalled.destroy()
                    var stopped = waitForExit(stalled)
                    if (!stopped) {
                        killStalledProcess(stalled, run)
                        stopped = waitForExit(stalled)
                    }
                    if (!stopped) return@thread fail(run, app.getString(R.string.engine_stop_timeout))
                }
            } catch (error: Exception) {
                Log.e(TAG, "could not restart", error)
                return@thread fail(run, app.getString(R.string.engine_failed))
            }
            synchronized(this) {
                if (generation != run) return@thread
                process = null
                processPid = null
                multicast(null, false)
            }
            launch(app, run)
        }
    }

    @Synchronized
    private fun killStalledProcess(child: Process, run: Long) {
        if (process !== child || generation != run) return
        try {
            child.exitValue()
            return
        } catch (_: IllegalThreadStateException) {
            // This is still the same live child.
        }
        val pid = processPid
        // Some Android Process implementations send SIGTERM even from destroyForcibly().
        if (pid != null) AndroidProcess.killProcess(pid)
        else if (Build.VERSION.SDK_INT >= 26) child.destroyForcibly()
    }

    /** Older Android releases only supply an untimed Process.waitFor. */
    private fun waitForExit(child: Process): Boolean {
        if (Build.VERSION.SDK_INT >= 26) return child.waitFor(STOP_WAIT_MS, TimeUnit.MILLISECONDS)
        val deadline = SystemClock.elapsedRealtime() + STOP_WAIT_MS
        while (true) {
            try {
                child.exitValue()
                return true
            } catch (_: IllegalThreadStateException) {
                val remaining = deadline - SystemClock.elapsedRealtime()
                if (remaining <= 0) return false
                Thread.sleep(minOf(remaining, 50L))
            }
        }
    }

    /** Stops the engine; it shuts down cleanly on SIGTERM. */
    @Synchronized
    fun stop() {
        generation++
        starting = false
        stopping = true
        startAfterStop = false
        sessionVolume = null
        bridge = null
        process?.destroy()
        multicast(null, false)
    }

    private fun launch(app: Context, run: Long) {
        try {
            val node = File(app.applicationInfo.nativeLibraryDir, "libnode.so")
            if (!node.canExecute()) {
                return fail(run, app.getString(R.string.no_engine, Build.SUPPORTED_ABIS.joinToString()))
            }
            val root = unpack(app)
            val token = randomHex(16)
            val storageToken = randomHex(16)
            val downloads = DownloadVolumes.forLaunch(app, synchronized(this) { sessionVolume })
            val fallback = DownloadVolumes.privateFallback(app)
            // Report the PID before Node starts. exec keeps it the same for the engine,
            // including on Android versions where java.lang.Process has no pid() method.
            val builder = ProcessBuilder(
                "/system/bin/sh", "-c", "echo TORFLIX_PID \$\$; exec \"\$@\"",
                "torflix-node", node.path, File(root, "backend.mjs").path,
            ).directory(root)
            builder.environment().apply {
                put("TORFLIX_TOKEN", token)
                put("TORFLIX_STORAGE_TOKEN", storageToken)
                put("TORFLIX_DATA", File(app.filesDir, "data").path)
                put("TORFLIX_DOWNLOADS", downloads.directory.path)
                put("TORFLIX_VOLUME_ID", downloads.id)
                if (downloads.fallback) put("TORFLIX_DOWNLOADS_FALLBACK", "1")
                fallback?.let { put("TORFLIX_PRIVATE_DOWNLOADS", it.directory.path) }
                put("TORFLIX_STATIC", root.path)
                put("UV_THREADPOOL_SIZE", "16")
                put("HOME", app.filesDir.path)
                put("TMPDIR", app.cacheDir.path)
                // What a TV's player lists this box as: "Torflix on <name>".
                put("TORFLIX_DEVICE_NAME", deviceName(app))
                // Test builds log every stream request and peer to logcat.
                if (BuildConfig.DEBUG) put("TORRENTPLAYER_DEBUG", "1")
            }
            val p = synchronized(this) {
                if (generation != run) return
                builder.start().also {
                    process = it
                    processPid = null
                    sessionVolume = downloads
                    starting = false
                }
            }
            Log.i(TAG, "started ${node.path}")
            read(p.errorStream) { line -> keep(line); Log.w(TAG, line) }
            var firstLine = true
            read(p.inputStream) { line ->
                if (firstLine) {
                    firstLine = false
                    if (line.startsWith(PID)) {
                        val pid = line.removePrefix(PID).toIntOrNull()?.takeIf { it > 1 && it != AndroidProcess.myPid() }
                        synchronized(this) { if (process === p) processPid = pid }
                        return@read
                    }
                }
                if (line.startsWith(READY)) {
                    val ready = JSONObject(line.removePrefix(READY))
                    val target = listOfNotNull(downloads, fallback).firstOrNull {
                        it.id == ready.optString("volumeId", downloads.id) &&
                            it.directory.path == ready.optString("downloadDirectory", downloads.directory.path)
                    } ?: return@read
                    val b = Bridge(ready.getInt("port"), token, target.id, target.directory, storageToken)
                    synchronized(this) {
                        if (generation != run || process !== p) return@read
                        sessionVolume = target
                        bridge = b
                    }
                    main.post { if (bridge === b) listeners.forEach { it.onReady(b) } }
                } else if (line.startsWith("TORFLIX_REMOTE ")) {
                    val request = runCatching { JSONObject(line.substringAfter(' ')) }.getOrNull() ?: return@read
                    main.post {
                        val active = synchronized(this) { generation == run && process === p }
                        if (active && request.optLong("expires") > System.currentTimeMillis()) MainActivity.phoneCommand(request)
                    }
                    return@read // A library command can contain a media source. Keep it out of the logs.
                } else if (line.startsWith(MULTICAST)) {
                    synchronized(this) {
                        if (generation == run && process === p) multicast(app, line.removePrefix(MULTICAST).trim() == "on")
                    }
                } else {
                    keep(line)
                }
                Log.i(TAG, line)
            }
            thread(name = "torflix-node-wait") { exited(app, p, p.waitFor(), run) }
        } catch (e: Exception) {
            Log.e(TAG, "could not start", e)
            fail(run, "${app.getString(R.string.engine_failed)}\n${e.message ?: e}")
        }
    }

    private fun exited(app: Context, p: Process, code: Int, run: Long) {
        val again: Boolean
        synchronized(this) {
            if (process !== p) return
            // Even a child superseded by Retry may exit after the retry timed out.
            process = null
            processPid = null
            bridge = null
            multicast(null, false)
            if (stopping) {
                // The child has finished flushing its catalogue. A new Activity can use it now.
                val restart = startAfterStop
                startAfterStop = false
                if (restart) start(app)
                return
            }
            if (generation != run) return
            again = restarts < MAX_RESTARTS
            if (again) restarts += 1
        }
        Log.w(TAG, "stopped with code $code")
        if (!again) {
            val tail = synchronized(lastLines) { lastLines.joinToString("\n") }
            return fail(run, "${app.getString(R.string.engine_failed)}\n$tail")
        }
        // Back off a little more each time: 1, 2, 4, 8, 16 seconds.
        main.postDelayed({ synchronized(this) { if (generation == run && !stopping) start(app) } }, 1000L shl (restarts - 1))
    }

    private fun fail(run: Long, message: String) {
        synchronized(this) {
            if (generation != run) return
            starting = false
        }
        main.post { if (synchronized(this) { generation == run }) listeners.forEach { it.onFailed(message) } }
    }

    /**
     * Copies the backend and its icon out of the APK the first time, and again after every
     * install of a new build (the files in the APK cannot be run or read as they are).
     */
    private val assetLock = Any()

    private fun unpack(app: Context): File = synchronized(assetLock) {
        val root = File(app.filesDir, "torflix")
        val info = app.packageManager.getPackageInfo(app.packageName, 0)
        val stamp = "${info.lastUpdateTime}"
        val stampFile = File(root, ".stamp")
        if (stampFile.isFile && stampFile.readText() == stamp) return root
        val fresh = File(app.filesDir, "torflix.new")
        fresh.deleteRecursively()
        copyAssets(app, "torflix", fresh)
        File(fresh, ".stamp").writeText(stamp)
        root.deleteRecursively()
        if (!fresh.renameTo(root)) error("could not move the app's files into place")
        root
    }

    private fun copyAssets(app: Context, path: String, to: File) {
        val children = app.assets.list(path) ?: emptyArray()
        if (children.isEmpty()) {
            to.parentFile?.mkdirs()
            app.assets.open(path).use { input -> to.outputStream().use { input.copyTo(it) } }
            return
        }
        to.mkdirs()
        for (child in children) copyAssets(app, "$path/$child", File(to, child))
    }

    private fun read(stream: InputStream, onLine: (String) -> Unit) {
        thread(name = "torflix-node-output", isDaemon = true) {
            try {
                stream.bufferedReader().useLines { lines -> lines.forEach(onLine) }
            } catch (e: IOException) {
                // Stopping the engine (leaving the app) interrupts the read; that is not an error.
            }
        }
    }

    /** Takes or lets go of the multicast lock (`app` is only needed to take it). */
    @Synchronized
    private fun multicast(app: Context?, on: Boolean) {
        if (!on) {
            multicastLock?.takeIf { it.isHeld }?.release()
            multicastLock = null
            return
        }
        if (multicastLock?.isHeld == true || app == null) return
        val wifi = app.getSystemService(Context.WIFI_SERVICE) as? WifiManager ?: return
        multicastLock = wifi.createMulticastLock("torflix-share").apply {
            setReferenceCounted(false)
            acquire()
        }
    }

    /** The name the owner gave this box (Android 7.1 and later), else its model. */
    private fun deviceName(app: Context): String {
        val named = if (Build.VERSION.SDK_INT >= 25) Settings.Global.getString(app.contentResolver, Settings.Global.DEVICE_NAME) else null
        return named?.takeIf { it.isNotBlank() } ?: Build.MODEL
    }

    private fun keep(line: String) {
        synchronized(lastLines) {
            lastLines.addLast(line)
            while (lastLines.size > KEPT_LINES) lastLines.removeFirst()
        }
    }

    private fun randomHex(bytes: Int): String {
        val b = ByteArray(bytes).also { SecureRandom().nextBytes(it) }
        return b.joinToString("") { "%02x".format(it) }
    }
}
