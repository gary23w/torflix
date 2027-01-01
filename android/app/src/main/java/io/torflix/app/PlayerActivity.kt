// SPDX-License-Identifier: MIT OR Apache-2.0

@file:androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)

package io.torflix.app

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.res.Configuration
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
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.TextView
import android.widget.Toast
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.common.Tracks
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.SeekParameters
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.mediacodec.MediaCodecSelector
import androidx.media3.exoplayer.trackselection.DefaultTrackSelector
import androidx.media3.exoplayer.video.MediaCodecVideoDecoderException
import androidx.media3.exoplayer.util.EventLogger
import androidx.media3.ui.PlayerView
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.lang.ref.WeakReference
import java.util.Locale

/**
 * The TV's own player for a Torflix stream. It plays Matroska, HEVC, and Dolby or DTS audio
 * (decoded by the TV, passed through to the receiver, or, on TVs with no decoder an app may use,
 * decoded by FFmpeg's, built by tools/android/build-ffmpeg.sh), reports the position to the
 * engine as the desktop player does, and tells the TV screens (TvShell's PlayerScreen) when the
 * first frame shows, when the video ends, and when the viewer leaves.
 *
 * The request (EXTRA_SPEC), as MainActivity passes on the screens': `{ playId, streamId, url,
 * title, resumePositionSecs, subtitles: [{ label, language, selected, url | file }] }`.
 */
class PlayerActivity : Activity() {
    companion object {
        const val EXTRA_SPEC = "io.torflix.app.SPEC"
        private const val TAG = "TorflixPlayer"
        private const val REPORT_MS = 5_000L
        private const val SKIP_MS = 10_000L
        private const val STATUS_MS = 1_500L
        private const val NOTICE_MS = 10_000L
        private const val CHOOSE_SUBTITLE_FILE = 3001
        /** How long a player opened at a Play press waits for its stream before giving up. */
        private const val PENDING_MS = 90_000L

        private var current: WeakReference<PlayerActivity>? = null
        private val processSession = java.util.UUID.randomUUID().toString()

        fun isInFront() = current?.get()?.resumed == true

        fun phoneCommand(request: JSONObject): Boolean? {
            val activity = current?.get()?.takeIf { it.resumed && !it.isFinishing } ?: return null
            return activity.handlePhone(request)
        }
        private var latestPreparation: Int? = null
        private var preparationCancelled = false

        fun expectPreparation(playId: Int) {
            latestPreparation = playId
            preparationCancelled = false
        }

        /**
         * The screens stopped a stream (another video, or the torrent went away): its player closes,
         * not one already opening for the next video. Null: whatever it shows.
         */
        fun closeFromApp(streamId: Int?) {
            val p = current?.get() ?: return
            if (streamId == null || p.streamId == streamId) p.finish()
        }

        /** The Play press it was opened for came to nothing (the stream could not start). */
        fun cancelPending(playId: Int) {
            if (playId != latestPreparation) return
            preparationCancelled = true
            val p = current?.get() ?: return
            if (p.streamId < 0 && p.playId == playId) p.finish()
        }
    }

    private val main = Handler(Looper.getMainLooper())
    private var resumed = false

    override fun onResume() {
        super.onResume()
        resumed = true
    }

    override fun onPause() {
        resumed = false
        super.onPause()
    }

    private fun handlePhone(request: JSONObject): Boolean {
        val action = request.optString("command")
        val key = when (action) {
            "up" -> KeyEvent.KEYCODE_DPAD_UP
            "down" -> KeyEvent.KEYCODE_DPAD_DOWN
            "left" -> KeyEvent.KEYCODE_DPAD_LEFT
            "right" -> KeyEvent.KEYCODE_DPAD_RIGHT
            "select" -> KeyEvent.KEYCODE_DPAD_CENTER
            "back" -> KeyEvent.KEYCODE_BACK
            else -> null
        }
        if (key != null) {
            if (trackControls.sendRemoteKey(key)) return true
            if (action == "back") { finish(); return true }
            val down = dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, key))
            return dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_UP, key)) || down
        }
        val p = player ?: return false
        if (streamId < 0 || request.optInt("streamId", -1) != streamId) return false
        when (action) {
            "play" -> {
                if (p.playerError != null) p.prepare()
                p.play()
            }
            "pause" -> p.pause()
            "playPause" -> if (p.playerError != null) {
                p.prepare()
                p.play()
            } else if (p.playWhenReady) p.pause() else p.play()
            "rewind10" -> p.seekBack()
            "forward10" -> p.seekForward()
            "seek" -> {
                val seconds = request.optDouble("seconds")
                if (!seconds.isFinite() || seconds < 0) return false
                val limit = p.duration.takeIf { it >= 0 } ?: Long.MAX_VALUE
                p.seekTo((seconds * 1000).toLong().coerceAtMost(limit))
            }
            "volumeUp" -> p.volume = (p.volume + 0.1f).coerceAtMost(1f)
            "setVolume" -> {
                val volume = request.optDouble("volume")
                if (!volume.isFinite()) return false
                p.volume = volume.coerceIn(0.0, 1.0).toFloat()
            }
            "volumeDown" -> p.volume = (p.volume - 0.1f).coerceAtLeast(0f)
            "audioTracks" -> trackControls.showAudio()
            "subtitles" -> trackControls.showSubtitles()
            else -> return false
        }
        report()
        return true
    }
    private val isTv by lazy { TvDevice.isTv(this) }
    private val copyHint get() = if (isTv) "Press Up then OK to change copy." else "Tap Change copy in the player controls."
    private lateinit var layout: PlayerLayout
    private lateinit var view: PlayerView
    private lateinit var trackControls: PlaybackTrackControls
    private var subtitlePickerStream: Any? = null
    private var subtitlePickerWasPlaying = false
    /** What the swarm is doing while the video starts or buffers: the screen that says so is hidden. */
    private lateinit var status: TextView
    /** Something the viewer should know while the video plays, such as sound the TV cannot play. */
    private lateinit var notice: TextView
    private val hideNoticeLater = Runnable { hideNotice() }
    private var player: ExoPlayer? = null
    private var streamId = -1
    private var streamGeneration = Any()
    private var streamBridge: NodeBackend.Bridge? = null
    private var positionReady = false
    private var previousStreamId = -1
    private var previousPositionMs = 0L
    /** The Play press this player is for, and when it was pressed (for the timing in the log). */
    private var playId = -1
    private var pressedAt = 0L
    private val pendingTimeout = Runnable {
        if (streamId < 0 && !isFinishing) {
            emit("error", "Opening took too long. Check your connection or try another copy.")
            finish()
        }
    }
    private var openedAt = 0L
    private var firstFrameMs: Long? = null
    private var seekStartedAt = 0L
    private var lastSeekMs: Long? = null
    private var ended = false
    private var closedSent = false
    private val health = PlaybackHealth()
    private var recovery = PlaybackRecovery()
    @Volatile private var failedVideoDecoder: String? = null
    private var retry: Runnable? = null

    private fun cancelRetry() {
        retry?.let { main.removeCallbacks(it) }
        retry = null
    }

    private fun retryConnection(p: ExoPlayer, error: PlaybackException): Boolean {
        val transient = when (error.errorCode) {
            PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED,
            PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT,
            PlaybackException.ERROR_CODE_TIMEOUT -> true
            else -> false
        }
        val delay = recovery.nextDelay(SystemClock.elapsedRealtime(),
            transient && smartPlayback && !offline && video && resumed && p.playWhenReady && !isFinishing
        ) ?: return false
        showStatus("Connection interrupted. Retrying shortly...")
        val generation = streamGeneration
        val task = Runnable {
            retry = null
            if (generation !== streamGeneration || player !== p || p.playerError !== error || isFinishing) return@Runnable
            if (streamBridge !== NodeBackend.bridge || !resumed || !p.playWhenReady) {
                showStatus("Playback interrupted. Press Play to retry.")
                return@Runnable
            }
            // Media3 retains the media item and position after a network error.
            showStatus("Reconnecting...")
            p.prepare()
        }
        retry = task
        main.postDelayed(task, delay)
        return true
    }
    private var smartPlayback = false
    private var offline = false
    private var video = false
    private val tick = object : Runnable {
        override fun run() {
            report()
            main.postDelayed(this, REPORT_MS)
        }
    }
    private val statusTick = object : Runnable {
        override fun run() {
            pollStatus()
            main.postDelayed(this, STATUS_MS)
        }
    }

    // Keep only in-memory state across activity replacement. A restarted process
    // must never reopen a URL belonging to the old local stream server.
    private class Continuation(val request: Intent, val bridge: NodeBackend.Bridge?,
        val position: Long, val playing: Boolean, val speed: Float, val volume: Float,
        val recovery: PlaybackRecovery, val failedDecoder: String?)

    override fun onRetainNonConfigurationInstance(): Any? {
        val p = player ?: return null
        if (!positionReady || isFinishing || ended) return null
        return Continuation(intent, streamBridge, p.currentPosition, playingBeforeStop,
            p.playbackParameters.speed, p.volume, recovery, failedVideoDecoder)
    }

    private var playingBeforeStop = false

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString("playerSession", processSession)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        current = WeakReference(this)
        // Phones follow the user's rotation preference. Keep TV playback landscape.
        if (isTv) requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        view = PlayerView(this).apply {
            keepScreenOn = true
            controllerShowTimeoutMs = 3_500
            setShowSubtitleButton(false)
            setShowNextButton(false)
            setShowPreviousButton(false)
            setShowBuffering(PlayerView.SHOW_BUFFERING_ALWAYS)
        }
        trackControls = PlaybackTrackControls(this, view, isTv, ::chooseSubtitleFile) { action ->
            report()
            emit(action)
        }
        status = messageView()
        notice = messageView().apply { visibility = View.GONE }
        setContentView(FrameLayout(this).apply {
            if (!isTv) fitPhoneInsets(this)
            addView(view, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
            addView(trackControls.buttons, FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.TOP or Gravity.CENTER_HORIZONTAL))
            addView(status, FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT, Gravity.CENTER))
            addView(notice, FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT, Gravity.TOP))
        })
        trackControls.buttons.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> positionNotice() }
        applyDisplayMetrics()
        val previous = lastNonConfigurationInstance as? Continuation
        if ((savedInstanceState != null && savedInstanceState.getString("playerSession") != processSession) ||
            (previous != null && previous.bridge !== NodeBackend.bridge)) {
            closedSent = true
            finish()
            return
        }
        open(previous?.request ?: intent, previous)
    }

    private fun messageView() = TextView(this).apply {
        setTextColor(Color.WHITE)
        gravity = Gravity.CENTER
    }

    // This activity handles display changes in place so playback and focus survive.
    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        applyDisplayMetrics()
    }

    private fun View.setTopMargin(px: Int) {
        val params = layoutParams as FrameLayout.LayoutParams
        if (params.topMargin == px) return
        params.topMargin = px
        layoutParams = params
    }

    private fun positionNotice() {
        val buttons = trackControls.buttons
        notice.setTopMargin(layout.noticeTop(if (buttons.visibility == View.VISIBLE) buttons.height else 0))
    }

    private fun applyDisplayMetrics() {
        val dp = resources.displayMetrics.density
        layout = PlayerLayout(isTv, dp)
        for (message in listOf(status, notice)) {
            message.textSize = if (isTv) 18f else 16f
            message.setShadowLayer(6f * dp, 0f, 0f, Color.BLACK)
        }
        trackControls.applyDisplayMetrics(layout)
        trackControls.buttons.setTopMargin(layout.controlsTop)
        status.setTopMargin(layout.statusOffset)
        positionNotice()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        open(intent)
    }

    private fun open(intent: Intent, previous: Continuation? = null) {
        val spec = try {
            JSONObject(intent.getStringExtra(EXTRA_SPEC) ?: "{}")
        } catch (e: Exception) {
            Log.w(TAG, "bad request: ${e.message}")
            return finish()
        }
        val pending = spec.optBoolean("pending")
        val press = spec.optInt("playId", -1)
        if (!pending && (spec.optInt("streamId", -1) < 0 || spec.optString("url").isBlank() || spec.isNull("url"))) {
            android.widget.Toast.makeText(this, "Unable to open this video. Try again.", android.widget.Toast.LENGTH_SHORT).show()
            return finish()
        }
        // A fast failure can reach MainActivity before Android delivers its Opening intent.
        if (pending && press != latestPreparation) {
            if (latestPreparation == null) finish()
            return
        }
        if (press == latestPreparation && preparationCancelled) return finish()
        setIntent(intent)
        if (streamId >= 0) {
            previousStreamId = streamId
            previousPositionMs = if (ended) 0L else player?.currentPosition ?: 0L
            report()
            sendClosed()
        }
        cancelRetry()
        hideNotice()
        recovery = previous?.recovery ?: PlaybackRecovery()
        failedVideoDecoder = previous?.failedDecoder
        streamGeneration = Any()
        streamBridge = if (pending) null else NodeBackend.bridge
        positionReady = false
        trackControls.clearControls()
        if (pending) {
            // The previous stream is checkpointed. Keep the player ready for
            // this press, without decoding or loading the previous item behind Opening.
            player?.pause()
            playId = press
            pressedAt = spec.optLong("pressedAt", SystemClock.elapsedRealtime())
            streamId = -1
            player?.clearMediaItems()
            hideNotice()
            closedSent = false
            firstFrameMs = null
            ended = false
            main.removeCallbacks(statusTick)
            main.removeCallbacks(tick)
            showStatus("Opening…")
            if (player == null) player = build()
            main.removeCallbacks(pendingTimeout)
            main.postDelayed(pendingTimeout, PENDING_MS)
            Log.i(TAG, "[timing] play $playId: player open +${SystemClock.elapsedRealtime() - pressedAt} ms, waiting for the stream")
            return
        }
        main.removeCallbacks(pendingTimeout)
        if (press < 0 || press != playId) pressedAt = SystemClock.elapsedRealtime()
        playId = press
        streamId = spec.optInt("streamId", -1)
        Log.i(TAG, "stream $streamId: opening")
        openedAt = SystemClock.elapsedRealtime()
        firstFrameMs = null
        lastSeekMs = null
        seekStartedAt = 0L
        ended = false
        closedSent = false
        health.reset()
        smartPlayback = spec.optBoolean("smartPlayback")
        offline = spec.optBoolean("offlineOnly")
        video = spec.optBoolean("video", true)
        trackControls.copyControls(video, offline, spec.optBoolean("canUndoCopy"))
        showStatus("Opening…")
        main.removeCallbacks(statusTick)
        main.post(statusTick)
        val item = MediaItem.Builder()
            .setUri(spec.getString("url"))
            .setMediaMetadata(MediaMetadata.Builder().setTitle(spec.optString("title")).build())
            .build()
        val p = player ?: build().also { player = it }
        val requestedLanguages = spec.optJSONArray("subtitleLanguages")
        val subtitleLanguages = (0 until (requestedLanguages?.length() ?: 0)).mapNotNull { index ->
            requestedLanguages?.optString(index)?.takeIf { it.isNotBlank() }
        }.ifEmpty { listOf(Locale.getDefault().toLanguageTag()) }
        val audioLanguages = listOf(spec.optString("audioLanguage"), Locale.getDefault().language)
            .filter { it.isNotBlank() }.distinct()
        val media = trackControls.prepareItem(p, item, subtitles(spec.optJSONArray("subtitles")),
            spec.optBoolean("subtitlesByDefault"), subtitleLanguages, audioLanguages)
        val speed = previous?.speed?.toDouble() ?: spec.optDouble("defaultSpeed", 1.0)
        // A second Play on this stream can reach the renderer before the old close event.
        // The activity has the exact prior position even in that ordering.
        val startMs = if (spec.optBoolean("resumeCurrent") && streamId == previousStreamId) {
            previousPositionMs
        } else {
            (spec.optDouble("resumePositionSecs", 0.0) * 1000).toLong().coerceAtLeast(0)
        }
        previousStreamId = -1
        p.setMediaItem(media, previous?.position ?: startMs)
        if (previous != null) p.volume = previous.volume
        p.setPlaybackSpeed(if (speed in 0.5..3.0) speed.toFloat() else 1f)
        positionReady = true
        p.prepare()
        p.playWhenReady = previous?.playing ?: true
        main.removeCallbacks(tick)
        main.postDelayed(tick, REPORT_MS)
    }

    /** Sidecar subtitles from the local stream server. */
    private fun subtitles(list: JSONArray?): List<MediaItem.SubtitleConfiguration> {
        if (list == null) return emptyList()
        return (0 until list.length()).mapNotNull { i ->
            val s = list.optJSONObject(i) ?: return@mapNotNull null
            // From the stream server, which answers at once and sends the text when it is in.
            val uri = s.optString("url").takeIf { it.startsWith("http://127.0.0.1:") }?.let { Uri.parse(it) }
                ?: File(s.optString("file")).takeIf { it.isFile }?.let { Uri.fromFile(it) }
                ?: return@mapNotNull null
            var flags = if (s.optBoolean("selected")) C.SELECTION_FLAG_DEFAULT else 0
            if (s.optBoolean("forced")) flags = flags or C.SELECTION_FLAG_FORCED
            MediaItem.SubtitleConfiguration.Builder(uri)
                .setId("torrent:$i")
                .setMimeType(MimeTypes.APPLICATION_SUBRIP)
                .setLabel(s.optString("label").ifEmpty { null })
                .setLanguage(s.optString("language").ifEmpty { null })
                .setSelectionFlags(flags)
                .build()
        }
    }

    private fun chooseSubtitleFile() {
        val p = player ?: return
        if (streamId < 0) return
        val picker = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            // File providers do not consistently recognise .srt or .ass MIME types.
            type = "*/*"
        }
        try {
            subtitlePickerStream = streamGeneration
            subtitlePickerWasPlaying = p.playWhenReady
            startActivityForResult(picker, CHOOSE_SUBTITLE_FILE)
        } catch (_: ActivityNotFoundException) {
            subtitlePickerStream = null
            Toast.makeText(this, R.string.player_subtitle_picker_unavailable, Toast.LENGTH_LONG).show()
        }
    }

    @Deprecated("The Android document picker delivers its result through Activity")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != CHOOSE_SUBTITLE_FILE) return
        val currentStream = subtitlePickerStream
        subtitlePickerStream = null
        if (currentStream !== streamGeneration || isFinishing) return
        player?.playWhenReady = subtitlePickerWasPlaying
        if (resultCode == RESULT_OK) data?.data?.let(trackControls::importSubtitle)
    }

    private fun build(): ExoPlayer {
        // The stream server answers as pieces arrive from the swarm: a read may wait a while.
        val http = DefaultHttpDataSource.Factory()
            .setUserAgent("Torflix")
            .setConnectTimeoutMs(15_000)
            .setReadTimeoutMs(120_000)
        val sources = DefaultMediaSourceFactory(DefaultDataSource.Factory(this, http))
        val tracks = DefaultTrackSelector(this)
        val audio = AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MOVIE).build()
        // The TV's decoders first; FFmpeg's only for sound they cannot decode.
        val renderers = DefaultRenderersFactory(this)
            .setEnableDecoderFallback(true)
            .setMediaCodecSelector { mime, secure, tunneling ->
                val candidates = MediaCodecSelector.DEFAULT.getDecoderInfos(mime, secure, tunneling)
                val failed = failedVideoDecoder
                if (failed == null || !MimeTypes.isVideo(mime)) candidates
                else candidates.filterNot { it.name == failed }.ifEmpty { candidates }
            }
            .setExtensionRendererMode(DefaultRenderersFactory.EXTENSION_RENDERER_MODE_ON)
        return ExoPlayer.Builder(this, renderers)
            .setMediaSourceFactory(sources)
            .setTrackSelector(tracks)
            .setAudioAttributes(audio, true)
            .setHandleAudioBecomingNoisy(true)
            .setSeekBackIncrementMs(SKIP_MS)
            .setSeekForwardIncrementMs(SKIP_MS)
            // A seek (and Resume) starts at the nearest keyframe: shown at once, not decoded up to.
            .setSeekParameters(SeekParameters.CLOSEST_SYNC)
            .build()
            .also {
                it.addListener(Events())
                // Each track and whether this TV can play it, in logcat.
                if (BuildConfig.DEBUG) it.addAnalyticsListener(EventLogger())
                view.player = it
            }
    }

    private inner class Events : Player.Listener {
        override fun onRenderedFirstFrame() = firstFrame()

        override fun onTracksChanged(tracks: Tracks) {
            trackControls.onTracksChanged(tracks)
            report()
            // A video with sound none of the decoders can play would otherwise play silent, unexplained.
            val audio = tracks.groups.filter { it.type == C.TRACK_TYPE_AUDIO }
            if (audio.isEmpty() || tracks.isTypeSelected(C.TRACK_TYPE_AUDIO)) return hideNotice()
            val kinds = audio.map { soundName(it.getTrackFormat(0).sampleMimeType) }.distinct().joinToString(", ")
            Log.w(TAG, "stream $streamId: no audio track this TV can play ($kinds)")
            showNotice("This copy's sound ($kinds) can't play on this ${TvDevice.noun(this@PlayerActivity)}.")
        }

        override fun onPlaybackStateChanged(state: Int) {
            val p = player ?: return
            if (streamId < 0) return
            Log.i(TAG, "stream $streamId: ${stateName(state)} at ${p.currentPosition / 1000} s, buffered to ${p.bufferedPosition / 1000} s")
            if (state == Player.STATE_READY) {
                if (firstFrameMs != null) hideStatus()
                if (video && p.currentTracks.groups.none { it.type == C.TRACK_TYPE_AUDIO }) {
                    showNotice(if (offline) "No audio track." else "No audio track. $copyHint")
                }
                // Audio alone has no frame to render: ready to play is its first frame.
                if (!p.currentTracks.isTypeSelected(C.TRACK_TYPE_VIDEO)) firstFrame()
                if (seekStartedAt > 0) {
                    lastSeekMs = SystemClock.elapsedRealtime() - seekStartedAt
                    seekStartedAt = 0
                    report()
                }
            } else if (state == Player.STATE_ENDED && !ended) {
                ended = true
                report()
                emit("ended")
                finish()
            }
        }

        override fun onIsPlayingChanged(isPlaying: Boolean) {
            recovery.playing(SystemClock.elapsedRealtime(), isPlaying)
            report()
        }

        override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
            report()
        }

        override fun onPlaybackParametersChanged(playbackParameters: PlaybackParameters) {
            report()
        }

        override fun onVolumeChanged(volume: Float) {
            report()
        }

        override fun onPositionDiscontinuity(oldPosition: Player.PositionInfo, newPosition: Player.PositionInfo, reason: Int) {
            if (reason == Player.DISCONTINUITY_REASON_SEEK) {
                health.clearWait()
                seekStartedAt = SystemClock.elapsedRealtime()
                report(seek = true)
            }
        }

        override fun onPlayerError(error: PlaybackException) {
            if (streamId < 0) return
            Log.w(TAG, "playback failed", error)
            val p = player ?: return
            cancelRetry()
            // Replace the earlier stall warning with a single recovery instruction.
            hideNotice()
            health.clearWait()
            if (retryConnection(p, error)) return
            val format = (error as? androidx.media3.exoplayer.ExoPlaybackException)?.rendererFormat
            // Media3 handles decoder initialisation failures. Some decoders initialise
            // successfully but reject the first sample. Retry once on the same item.
            val failed = (error.cause as? MediaCodecVideoDecoderException)?.codecInfo
            if (smartPlayback && failed != null && resumed && !isFinishing) {
                val names = runCatching {
                    MediaCodecSelector.DEFAULT.getDecoderInfos(failed.mimeType, failed.secure, failed.tunneling).map { it.name }
                }.getOrDefault(emptyList())
                if (recovery.tryOtherDecoder(failed.name, names)) {
                    failedVideoDecoder = failed.name
                    showStatus("Trying another video decoder...")
                    val generation = streamGeneration
                    main.post {
                        if (generation === streamGeneration && player === p && p.playerError === error && !isFinishing) p.prepare()
                    }
                    return
                }
            }
            if (smartPlayback && format != null && MimeTypes.isAudio(format.sampleMimeType) && trackControls.retryAudio(p, format)) {
                showNotice("Trying another audio track…")
                return
            }
            if (video) {
                showStatus(when {
                    offline -> "Cannot read this download. Check the storage device."
                    error.errorCode == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED ||
                        error.errorCode == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT ->
                        "Connection lost. Press Play to retry. $copyHint"
                    else -> "Playback failed. $copyHint"
                })
                view.showController()
                return
            }
            emit("error", "This ${TvDevice.noun(this@PlayerActivity)} could not play this file (${error.errorCodeName}).")
            finish()
        }
    }

    /** Peers, speed and progress from the engine while the video starts or buffers. */
    private fun pollStatus() {
        val p = player ?: return
        if (p.playerError != null || isFinishing || streamId < 0) return
        val starting = firstFrameMs == null
        val active = video && smartPlayback && !offline && hasWindowFocus() && p.playWhenReady &&
            p.playbackSuppressionReason == Player.PLAYBACK_SUPPRESSION_REASON_NONE &&
            (p.playbackState == Player.STATE_BUFFERING || p.playbackState == Player.STATE_READY) &&
            (p.duration == C.TIME_UNSET || p.duration - p.currentPosition > 2_000)
        val frames = p.videoDecoderCounters?.run { ensureUpdated(); renderedOutputBufferCount }
        when (health.sample(SystemClock.elapsedRealtime(), active, starting, p.currentPosition, p.totalBufferedDuration, frames)) {
            PlaybackHealth.Action.WARN -> showNotice("Playback is stuck. $copyHint")
            PlaybackHealth.Action.RETRY -> {
                showNotice("Restarting playback here…")
                val position = p.currentPosition
                p.stop()
                p.seekTo(position)
                p.prepare()
            }
            PlaybackHealth.Action.SWITCH -> {
                report()
                emit("nodata")
            }
            null -> Unit
        }
        if (!starting && p.playbackState != Player.STATE_BUFFERING) return hideStatus()
        val generation = streamGeneration
        val bridge = streamBridge ?: return
        if (bridge !== NodeBackend.bridge) return
        Rpc.stats(bridge, streamId) { s ->
            // A late reply must not replace an error or bring buffering back after playback starts.
            if (generation !== streamGeneration || isFinishing || player !== p || p.playerError != null) return@stats
            if (firstFrameMs != null && p.playbackState != Player.STATE_BUFFERING) return@stats
            val peers = s.optInt("peersLive")
            val rate = rateText(s.optDouble("downloadBps"))
            val peersText = "$peers peer${if (peers == 1) "" else "s"}"
            val offline = s.optBoolean("offlineOnly")
            showStatus(
                when {
                    offline -> if (starting) "Opening downloaded file…" else "Buffering downloaded file…"
                    firstFrameMs == null && s.optLong("fileDownloaded") == 0L ->
                        if (peers > 0) "Connected to $peersText, waiting for data…" else "Finding peers…"
                    else -> "Buffering… · ↓ $rate · $peersText"
                },
            )
        }
    }

    private fun rateText(bps: Double) = if (bps >= 1_000_000) "%.1f MB/s".format(bps / 1_000_000) else "%.0f KB/s".format(bps / 1_000)

    private fun showStatus(text: String) {
        status.text = text
        status.visibility = View.VISIBLE
    }

    private fun hideStatus() {
        status.visibility = View.GONE
    }

    private fun showNotice(text: String) {
        notice.text = text
        notice.visibility = View.VISIBLE
        main.removeCallbacks(hideNoticeLater)
        main.postDelayed(hideNoticeLater, NOTICE_MS)
    }

    private fun hideNotice() {
        main.removeCallbacks(hideNoticeLater)
        notice.visibility = View.GONE
    }

    private fun soundName(mime: String?) = when (mime) {
        MimeTypes.AUDIO_AC3 -> "Dolby Digital"
        MimeTypes.AUDIO_E_AC3, MimeTypes.AUDIO_E_AC3_JOC -> "Dolby Digital Plus"
        MimeTypes.AUDIO_TRUEHD -> "Dolby TrueHD"
        MimeTypes.AUDIO_DTS, MimeTypes.AUDIO_DTS_HD, MimeTypes.AUDIO_DTS_EXPRESS -> "DTS"
        null -> "unknown"
        else -> mime.removePrefix("audio/")
    }

    private fun stateName(state: Int) = when (state) {
        Player.STATE_IDLE -> "idle"
        Player.STATE_BUFFERING -> "buffering"
        Player.STATE_READY -> "ready"
        Player.STATE_ENDED -> "ended"
        else -> "state $state"
    }

    private fun firstFrame() {
        if (streamId < 0 || firstFrameMs != null) return
        firstFrameMs = SystemClock.elapsedRealtime() - openedAt
        Log.i(TAG, "stream $streamId: first frame after $firstFrameMs ms")
        Log.i(TAG, "[timing] play $playId: first frame +${SystemClock.elapsedRealtime() - pressedAt} ms from Play (stream ready +${openedAt - pressedAt} ms)")
        hideStatus()
        report()
        emit("firstFrame")
    }

    /** The position, to the engine (library resume, buffering ahead), as the desktop player reports it. */
    private fun report(seek: Boolean = false) {
        if (!positionReady) return
        val bridge = streamBridge ?: return
        if (bridge !== NodeBackend.bridge) return
        val p = player ?: return
        if (streamId < 0) return
        val audio = p.currentTracks.groups.filter { it.type == C.TRACK_TYPE_AUDIO }
        val supported = audio.sumOf { group -> (0 until group.length).count { group.isTrackSupported(it) } }
        val audioState = when {
            supported > 1 -> "multiple"
            supported == 1 -> "available"
            audio.isNotEmpty() -> "unsupported"
            p.currentTracks.groups.isEmpty() -> "loading"
            else -> "missing"
        }
        val r = JSONObject()
            .put("positionSecs", p.currentPosition / 1000.0)
            .put("durationSecs", durationSecs(p))
            .put("paused", !p.playWhenReady || p.playbackState == Player.STATE_ENDED)
            .put("playing", p.isPlaying)
            .put("playbackRate", p.playbackParameters.speed.toDouble())
            .put("sampledAtMs", SystemClock.elapsedRealtime())
            .put("hasAudioTracks", supported > 0)
            .put("audioState", audioState)
            .put("volume", p.volume.toDouble())
            .put("ended", ended)
        firstFrameMs?.let { r.put("firstFrameMs", it) }
        lastSeekMs?.let { r.put("lastSeekMs", it) }
        Rpc.report(bridge, streamGeneration, streamId, r, seek)
    }

    private fun durationSecs(p: ExoPlayer) = if (p.duration == C.TIME_UNSET || p.duration < 0) 0.0 else p.duration / 1000.0

    private fun emit(type: String, message: String? = null) {
        val p = player
        val payload = JSONObject()
            .put("type", type)
            .put("streamId", streamId)
            .put("playId", playId)
            .put("positionSecs", (p?.currentPosition ?: 0L) / 1000.0)
            .put("durationSecs", p?.let { durationSecs(it) } ?: 0.0)
        if (message != null) payload.put("message", message)
        MainActivity.emit("native-player", payload)
    }

    private fun sendClosed() {
        if (closedSent) return
        closedSent = true
        emit("closed")
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        when (event.keyCode) {
            KeyEvent.KEYCODE_CAPTIONS -> {
                if (event.action == KeyEvent.ACTION_UP) trackControls.showSubtitles()
                return true
            }
            KeyEvent.KEYCODE_MEDIA_AUDIO_TRACK -> {
                if (event.action == KeyEvent.ACTION_UP) trackControls.showAudio()
                return true
            }
        }
        // Up only moves focus. Changing streams always requires a separate OK.
        if (event.keyCode == KeyEvent.KEYCODE_DPAD_UP && event.action == KeyEvent.ACTION_DOWN &&
            event.repeatCount == 0 && player != null && trackControls.focusChangeCopy()) return true
        // With the controls hidden, left and right skip back and ahead, as on most TV players.
        val p = player
        if (p != null && !view.isControllerFullyVisible && event.action == KeyEvent.ACTION_DOWN) {
            when (event.keyCode) {
                KeyEvent.KEYCODE_DPAD_LEFT -> {
                    p.seekBack()
                    return true
                }
                KeyEvent.KEYCODE_DPAD_RIGHT -> {
                    p.seekForward()
                    return true
                }
            }
        }
        return super.dispatchKeyEvent(event)
    }

    override fun finish() {
        if (streamId < 0 && playId == latestPreparation) preparationCancelled = true
        player?.pause()
        report()
        sendClosed()
        super.finish()
    }

    override fun onStop() {
        super.onStop()
        // Home pressed, or the TV went to sleep: pause where it is.
        if (retry != null) {
            cancelRetry()
            showStatus("Playback interrupted. Press Play to retry.")
        }
        playingBeforeStop = player?.playWhenReady == true
        if (!isFinishing) player?.pause()
        report()
    }

    override fun onDestroy() {
        main.removeCallbacks(tick)
        main.removeCallbacks(statusTick)
        cancelRetry()
        main.removeCallbacks(hideNoticeLater)
        main.removeCallbacks(pendingTimeout)
        report()
        if (!isChangingConfigurations) sendClosed()
        view.player = null
        player?.release()
        trackControls.release()
        player = null
        if (current?.get() === this) current = null
        super.onDestroy()
    }
}
