// SPDX-License-Identifier: MIT OR Apache-2.0

package io.torflix.app

import android.app.Activity
import android.app.ActivityOptions
import android.app.PendingIntent
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import android.widget.Toast
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.Executors
import kotlin.concurrent.thread

/**
 * Torflix keeps itself up to date from its GitHub releases. Each time the app starts it asks for
 * the latest release (BuildConfig.UPDATE_FEED); one with a newer version and an APK for this TV's
 * processor (`torflix-<version>-<abi>.apk`, as tools/android/release.mjs names them) opens
 * the release notes. Choosing Download starts an install session. The system only lets the APK
 * replace this app if it is the same app signed with the same key; the download is also checked
 * against the release's size and SHA-256 before it is handed over.
 *
 * Everything here runs on the main thread except the network, which posts back to it. The
 * listener is MainActivity while it is in front (UpdateScreen shows the state).
 */
object Updater {
    private const val TAG = "TorflixUpdate"
    const val ACTION_STATUS = "io.torflix.app.UPDATE_STATUS"
    private const val PREFS = "update"
    private const val PROGRESS_MS = 100L
    private const val FAILED_SHOWN_MS = 8_000L
    private const val LOCAL = "http://127.0.0.1:"
    private const val OFFICIAL_PACKAGE = "io.torflix.app"
    private const val PLAY_INSTALLER = "com.android.vending"

    data class Release(val version: String, val url: String, val size: Long, val sha256: String?, val notes: String)

    sealed class State {
        object Idle : State()
        data class Notes(val version: String, val notes: String) : State()
        data class Available(val release: Release) : State()
        /** Android 8 and later: the viewer has to let Torflix install apps first. */
        data class NeedsPermission(val release: Release) : State()
        data class Downloading(val release: Release, val done: Long, val total: Long, val bytesPerSec: Long) : State()
        /** Handed to the system; `waitingForOk` while it asks the viewer to confirm. */
        data class Installing(val release: Release, val waitingForOk: Boolean) : State()
        data class Failed(val message: String) : State()
    }

    interface Listener {
        fun onUpdateState(state: State)
    }

    private val main = Handler(Looper.getMainLooper())
    private var listener: Listener? = null
    private var checking = false
    private var manualCheck = false
    @Volatile
    private var downloadGeneration = 0L
    private val transfers = Executors.newSingleThreadExecutor { work -> Thread(work, "torflix-update-download") }
    private var sessionId = -1
    /** The system's "install this update?" screen, once it asks for it. */
    private var confirm: Intent? = null
    private var confirmShown = false
    private val dismissFailed = Runnable { if (state is State.Failed) set(State.Idle) }

    var state: State = State.Idle
        private set

    /** MainActivity came to the front: it shows the state, and anything waiting on it goes on. */
    fun attach(activity: Activity, l: Listener) {
        listener = l
        l.onUpdateState(state)
        val s = state
        if (s is State.NeedsPermission && canInstall(activity)) download(activity, s.release)
        showConfirm(activity)
    }

    fun detach(l: Listener) {
        if (listener === l) listener = null
    }

    /** At each start of the app: is there a newer release? Quietly does nothing if not. */
    fun check(context: Context, manual: Boolean = false) {
        if (state !is State.Idle) return
        manualCheck = manualCheck || manual
        if (checking) return
        val app = context.applicationContext
        updated(app)
        checking = true
        thread(name = "torflix-update-check") {
            val result = runCatching { latest(app) }
            main.post {
                checking = false
                val notify = manualCheck
                manualCheck = false
                if (state !is State.Idle) return@post
                result.onSuccess { resultState ->
                    when (resultState) {
                        is State.Available -> set(resultState)
                        is State.Notes -> if (notify || resultState.version != BuildConfig.VERSION_NAME) set(resultState)
                        else -> if (notify) Toast.makeText(app, R.string.update_current, Toast.LENGTH_LONG).show()
                    }
                }.onFailure { error ->
                    Log.i(TAG, "Update check failed: ${error.message}")
                    if (notify) fail(app.getString(R.string.update_check_failed))
                }
            }
        }
    }

    /** OK on the update screen. */
    fun ok(activity: Activity) {
        when (val s = state) {
            is State.Available -> if (canInstall(activity)) download(activity, s.release) else set(State.NeedsPermission(s.release))
            is State.NeedsPermission -> openPermission(activity, s.release)
            is State.Installing -> if (s.waitingForOk) {
                confirmShown = false
                showConfirm(activity)
            }
            is State.Failed -> set(State.Idle)
            else -> Unit
        }
    }

    /** Back on the update screen: this update waits for the next start. */
    fun later(context: Context) {
        when (state) {
            is State.Idle -> return
            is State.Downloading -> downloadGeneration++
            is State.Installing -> abandon(context)
            else -> Unit
        }
        set(State.Idle)
    }

    /** The install session's result, which the system delivers to MainActivity. */
    fun onStatus(activity: Activity, intent: Intent) {
        val context: Context = activity
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        if (intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1) != sessionId) return
        val s = state as? State.Installing ?: return
        Log.i(TAG, "install status $status: ${intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)}")
        when (status) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                confirm = if (Build.VERSION.SDK_INT >= 33) {
                    intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    intent.getParcelableExtra(Intent.EXTRA_INTENT)
                }
                confirmShown = false
                set(s.copy(waitingForOk = true))
                showConfirm(activity)
            }
            // A new version replaces this process, so this is only heard when it did not.
            PackageInstaller.STATUS_SUCCESS -> set(State.Idle)
            else -> {
                sessionId = -1
                confirm = null
                prefs(context).edit().clear().apply()
                fail(context.getString(when (status) {
                    PackageInstaller.STATUS_FAILURE_ABORTED -> R.string.update_cancelled
                    PackageInstaller.STATUS_FAILURE_CONFLICT -> R.string.update_conflict
                    PackageInstaller.STATUS_FAILURE_INCOMPATIBLE -> R.string.update_incompatible
                    PackageInstaller.STATUS_FAILURE_STORAGE -> R.string.update_storage
                    else -> R.string.update_install_failed
                }))
            }
        }
    }

    private fun set(next: State) {
        state = next
        main.removeCallbacks(dismissFailed)
        if (next is State.Failed) main.postDelayed(dismissFailed, FAILED_SHOWN_MS)
        listener?.onUpdateState(next)
    }

    private fun fail(message: String) = set(State.Failed(message))

    private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    /** The first start after an update says so. */
    private fun updated(context: Context) {
        val p = prefs(context)
        val to = p.getString("to", null) ?: return
        p.edit().clear().apply()
        if (to == BuildConfig.VERSION_NAME) Toast.makeText(context, context.getString(R.string.update_done, to), Toast.LENGTH_LONG).show()
    }

    fun canInstall(context: Context) = Build.VERSION.SDK_INT < 26 || context.packageManager.canRequestPackageInstalls()

    private fun openPermission(activity: Activity, release: Release) {
        if (Build.VERSION.SDK_INT < 26) return download(activity, release)
        try {
            activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}")))
        } catch (e: ActivityNotFoundException) {
            // No such page on this TV: the system asks instead when the update installs.
            Log.i(TAG, "no install-permission setting: ${e.message}")
            download(activity, release)
        }
    }

    private fun showConfirm(activity: Activity) {
        val intent = confirm ?: return
        if (confirmShown || (state as? State.Installing)?.waitingForOk != true) return
        confirmShown = true
        try {
            activity.startActivity(intent)
        } catch (e: ActivityNotFoundException) {
            abandon(activity)
            fail(activity.getString(R.string.update_install_failed))
        }
    }

    private fun abandon(context: Context) {
        val id = sessionId
        sessionId = -1
        confirm = null
        prefs(context).edit().clear().apply()
        if (id < 0) return
        try {
            context.packageManager.packageInstaller.abandonSession(id)
        } catch (e: Exception) {
            Log.i(TAG, "could not abandon session $id: ${e.message}")
        }
    }

    private fun open(url: String): HttpURLConnection =
        (URL(url).openConnection() as HttpURLConnection).apply {
            connectTimeout = 10_000
            readTimeout = 20_000
            setRequestProperty("User-Agent", "Torflix/${BuildConfig.VERSION_NAME} (https://github.com/gary23w/torflix; android-tv)")
        }

    /** Play installations get their updates from the same channel that signed them. */
    @Suppress("DEPRECATION")
    private fun usesGitHubPackages(context: Context): Boolean = runCatching {
        val manager = context.packageManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val source = manager.getInstallSourceInfo(context.packageName)
            source.installingPackageName != PLAY_INSTALLER && source.initiatingPackageName != PLAY_INSTALLER
        } else {
            manager.getInstallerPackageName(context.packageName) != PLAY_INSTALLER
        }
    }.getOrDefault(false)

    /** Stable release notes and, for a newer compatible build, its verified package. */
    private fun latest(context: Context): State? {
        val c = open(BuildConfig.UPDATE_FEED)
        c.setRequestProperty("Accept", "application/vnd.github+json")
        try {
            if (c.responseCode != 200) throw IOException("Update feed returned HTTP ${c.responseCode}")
            val r = JSONObject(c.inputStream.use { String(it.readBytes()) })
            val version = r.optString("tag_name").removePrefix("v")
            if (r.optBoolean("draft") || r.optBoolean("prerelease") || !version.matches(Regex("""\d+\.\d+\.\d+"""))) return null
            val notes = r.optString("body").trim().take(24000)
            val details = State.Notes(version, notes)
            if (version == BuildConfig.VERSION_NAME) return details
            if (!newer(version, BuildConfig.VERSION_NAME)) return null
            val official = BuildConfig.APPLICATION_ID == OFFICIAL_PACKAGE
            val testFeed = BuildConfig.UPDATE_FEED.startsWith(LOCAL)
            if (!testFeed && (!official || !usesGitHubPackages(context))) return details
            val assets = r.optJSONArray("assets") ?: return details
            // The TV's preferred processor family first.
            for (abi in Build.SUPPORTED_ABIS) {
                for (i in 0 until assets.length()) {
                    val a = assets.optJSONObject(i) ?: continue
                    val name = "torflix-$version-$abi.apk"
                    if (a.optString("name") != name) continue
                    val url = a.optString("browser_download_url")
                    // Plain HTTP only from a test feed on this device (see app/build.gradle.kts).
                    val localFeed = url.startsWith(LOCAL) && testFeed
                    val tag = r.optString("tag_name")
                    if (!localFeed && (!official || url != "https://github.com/gary23w/torflix/releases/download/$tag/$name")) continue
                    val digest = a.optString("digest")
                    val sha = digest.takeIf { it.matches(Regex("sha256:[0-9a-fA-F]{64}")) }?.substring(7)?.lowercase()
                    val size = a.optLong("size", -1)
                    if (!localFeed && (sha == null || size <= 0)) continue
                    return State.Available(Release(version, url, size, sha, notes))
                }
            }
            Log.i(TAG, "version $version has no APK for ${Build.SUPPORTED_ABIS.joinToString()}")
            return details
        } finally {
            c.disconnect()
        }
    }

    /** `0.10.0` is newer than `0.9.2`; anything after a `-` is ignored. */
    internal fun newer(version: String, than: String): Boolean {
        fun parts(v: String): List<Int>? = v.substringBefore('-').split('.').map { it.toIntOrNull() ?: return null }
        val a = parts(version) ?: return false
        val b = parts(than) ?: return false
        for (i in 0 until maxOf(a.size, b.size)) {
            val x = a.getOrElse(i) { 0 }
            val y = b.getOrElse(i) { 0 }
            if (x != y) return x > y
        }
        return false
    }

    private fun download(context: Context, release: Release) {
        val app = context.applicationContext
        val attempt = ++downloadGeneration
        set(State.Downloading(release, 0, release.size, 0))
        transfers.execute {
            if (attempt != downloadGeneration) return@execute
            val installer = app.packageManager.packageInstaller
            var id = -1
            try {
                // Sessions an earlier run left unfinished.
                for (old in installer.mySessions) {
                    try {
                        installer.abandonSession(old.sessionId)
                    } catch (_: Exception) {
                    }
                }
                val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
                    // Anything but Torflix is refused.
                    setAppPackageName(app.packageName)
                    if (release.size > 0) setSize(release.size)
                    // Android 12 and later let an app update itself without asking.
                    if (Build.VERSION.SDK_INT >= 31) setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
                }
                id = installer.createSession(params)
                installer.openSession(id).use { session ->
                    val c = open(release.url)
                    try {
                        if (c.responseCode != 200) throw IOException("HTTP ${c.responseCode}")
                        val total = if (release.size > 0) release.size else c.contentLengthLong
                        val sha = MessageDigest.getInstance("SHA-256")
                        var done = 0L
                        var lastAt = SystemClock.elapsedRealtime()
                        var lastDone = 0L
                        var rate = 0L
                        session.openWrite("torflix.apk", 0, total).use { out ->
                            c.inputStream.use { input ->
                                val buf = ByteArray(64 * 1024)
                                while (true) {
                                    if (attempt != downloadGeneration) throw IOException("cancelled")
                                    val n = input.read(buf)
                                    if (n < 0) break
                                    if (release.size > 0 && n > release.size - done) throw IOException("APK exceeds its declared size")
                                    sha.update(buf, 0, n)
                                    out.write(buf, 0, n)
                                    done += n
                                    val now = SystemClock.elapsedRealtime()
                                    if (now - lastAt >= PROGRESS_MS) {
                                        val instant = (done - lastDone) * 1000 / (now - lastAt)
                                        rate = if (rate == 0L) instant else (rate * 4 + instant) / 5
                                        lastAt = now
                                        lastDone = done
                                        val progress = State.Downloading(release, done, total, rate)
                                        main.post { if (attempt == downloadGeneration && state is State.Downloading) set(progress) }
                                    }
                                }
                            }
                            session.fsync(out)
                        }
                        if (release.size > 0 && done != release.size) throw IOException("got $done of ${release.size} bytes")
                        val hex = sha.digest().joinToString("") { "%02x".format(it) }
                        if (release.sha256 != null && hex != release.sha256) throw IOException("SHA-256 $hex, expected ${release.sha256}")
                    } finally {
                        c.disconnect()
                    }
                }
                val verified = id
                main.post {
                    if (attempt == downloadGeneration) installVerified(app, installer, verified, release)
                    else runCatching { installer.abandonSession(verified) }
                }
            } catch (e: Exception) {
                if (id >= 0) {
                    try {
                        installer.abandonSession(id)
                    } catch (_: Exception) {
                    }
                }
                Log.w(TAG, "update to ${release.version} stopped: ${e.message}")
                main.post {
                    if (attempt != downloadGeneration) return@post
                    prefs(app).edit().clear().apply()
                    fail(app.getString(R.string.update_download_failed))
                }
            }
        }
    }

    /** Serialised with Later and new attempts on the main thread after verification finishes. */
    private fun installVerified(app: Context, installer: PackageInstaller, id: Int, release: Release) {
        sessionId = id
        confirm = null
        set(State.Installing(release, waitingForOk = false))
        try {
            val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
            val status = Intent(app, MainActivity::class.java).setAction(ACTION_STATUS)
            val options = if (Build.VERSION.SDK_INT >= 34) {
                val mode = if (Build.VERSION.SDK_INT >= 36) {
                    ActivityOptions.MODE_BACKGROUND_ACTIVITY_START_ALLOW_IF_VISIBLE
                } else {
                    @Suppress("DEPRECATION")
                    ActivityOptions.MODE_BACKGROUND_ACTIVITY_START_ALLOWED
                }
                ActivityOptions.makeBasic().setPendingIntentCreatorBackgroundActivityStartMode(mode).toBundle()
            } else null
            val result = PendingIntent.getActivity(app, id, status, flags, options)
            prefs(app).edit().putString("to", release.version).apply()
            installer.openSession(id).use { it.commit(result.intentSender) }
        } catch (e: Exception) {
            Log.w(TAG, "could not hand verified package to Android: ${e.message}")
            abandon(app)
            fail(app.getString(R.string.update_install_failed))
        }
    }
}
