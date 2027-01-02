// SPDX-License-Identifier: MIT OR Apache-2.0
@file:androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)

package io.torflix.app

import android.app.Activity
import android.app.Instrumentation
import android.content.Intent
import android.os.Bundle
import android.os.SystemClock
import android.view.View
import android.view.ViewGroup
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.ui.PlayerView
import org.json.JSONObject

/**
 * Run on a disposable emulator with a synthetic MP4 served over adb reverse.
 * am instrument -w -e port 8765 -e seconds 300 io.torflix.app.test/io.torflix.app.PlaybackStress
 * The fixture must be longer than the test. No indexes or real playback history are used.
 * Add -e recreate true to replace the activity after 12 seconds of progress.
 * For -e expectRetry true, start with the port unmapped and enable adb reverse
 * just after the first TorflixPlayer playback failure. Allow at least 90 seconds.
 */
class PlaybackStress : Instrumentation() {
    private var seconds = 300
    private var port = 8765
    private var expectRetry = false
    private var recreate = false
    private var audioRequired = false
    private var live = false
    @Volatile private var current: Activity? = null

    override fun callActivityOnResume(activity: Activity) {
        super.callActivityOnResume(activity)
        if (activity is PlayerActivity) current = activity
    }

    override fun onCreate(arguments: Bundle?) {
        super.onCreate(arguments)
        seconds = arguments?.getString("seconds")?.toIntOrNull()?.coerceIn(10, 86400) ?: seconds
        port = arguments?.getString("port")?.toIntOrNull()?.coerceIn(1, 65535) ?: port
        expectRetry = arguments?.getString("expectRetry") == "true"
        recreate = arguments?.getString("recreate") == "true"
        audioRequired = arguments?.getString("audio") == "true"
        live = arguments?.getString("live") == "true"
        start()
    }

    private fun playerIn(view: View): ExoPlayer? {
        if (view is PlayerView) return view.player as? ExoPlayer
        if (view is ViewGroup) for (i in 0 until view.childCount) {
            playerIn(view.getChildAt(i))?.let { return it }
        }
        return null
    }

    override fun onStart() {
        val result = Bundle()
        var activity: Activity? = null
        val run = runCatching {
            val path = if (live) "live.mp4" else "fixture.mp4"
            val spec = JSONObject().put("streamId", 1).put("playId", 1)
                .put("url", "http://127.0.0.1:$port/$path").put("smartPlayback", true)
            val screen = startActivitySync(Intent(targetContext, PlayerActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK).putExtra(PlayerActivity.EXTRA_SPEC, spec.toString()))
            activity = screen
            val start = SystemClock.elapsedRealtime()
            var position = 0L
            var lastSample = start
            var playedMs = 0L
            var timelineResets = 0
            var frames = 0
            var audioBuffers = 0
            var lastAudio = start
            var worstAudioGap = 0L
            var peakHeap = 0L
            var nextProgress = start + 60_000L
            var lastAdvance = start
            var worstGap = 0L
            var problem: String? = null
            var sawFailure = false
            var requestedRecreation = false
            while (SystemClock.elapsedRealtime() - start < seconds * 1000L) {
                SystemClock.sleep(1000)
                runOnMainSync {
                    val visible = current ?: screen
                    if (visible.isChangingConfigurations) return@runOnMainSync
                    val player = playerIn(visible.window.decorView)
                    if (player == null || visible.isFinishing) problem = "Player closed"
                    else {
                        player.playerError?.let {
                            sawFailure = true
                            if (!expectRetry) problem = it.errorCodeName
                        }
                        if (recreate && !requestedRecreation && player.currentPosition > 12_000) {
                            requestedRecreation = true
                            visible.recreate()
                            return@runOnMainSync
                        }
                        if (visible !== screen && player.currentPosition < 8_000) problem = "Position lost on recreation"
                        val count = player.videoDecoderCounters?.renderedOutputBufferCount ?: 0
                        val now = SystemClock.elapsedRealtime()
                        val runtime = Runtime.getRuntime()
                        peakHeap = maxOf(peakHeap, runtime.totalMemory() - runtime.freeMemory())
                        if (audioRequired) {
                            val decoded = player.audioDecoderCounters?.run { ensureUpdated(); renderedOutputBufferCount } ?: 0
                            worstAudioGap = maxOf(worstAudioGap, now - lastAudio)
                            if (decoded > audioBuffers) lastAudio = now
                            audioBuffers = decoded
                        }
                        worstGap = maxOf(worstGap, now - lastAdvance)
                        val next = player.currentPosition
                        // A new live connection starts its own timestamps at zero.
                        // Count only rendered progress, never a forward seek or a stall.
                        if (live && next < position) timelineResets++
                        if (count > frames && next > position) {
                            playedMs += minOf(next - position, now - lastSample)
                            lastAdvance = now
                        }
                        lastSample = now
                        frames = count
                        position = next
                    }
                }
                check(problem == null) { problem.orEmpty() }
                if (SystemClock.elapsedRealtime() >= nextProgress) {
                    sendStatus(1, Bundle().apply {
                        putLong("playbackMs", position)
                        putLong("renderedProgressMs", playedMs)
                        putLong("peakHeapBytes", peakHeap)
                    })
                    nextProgress += 60_000L
                }
                check(worstAudioGap < 45_000) { "No audio progress for 45 seconds" }
                check(worstGap < 45_000) { "No playback progress for 45 seconds" }
            }
            check(SystemClock.elapsedRealtime() - lastAdvance < 10_000) { "Playback stopped near the end" }
            if (expectRetry) check(sawFailure) { "No network error observed" }
            if (recreate) check(requestedRecreation && current !== screen) { "No replacement activity" }
            if (audioRequired) {
                check(audioBuffers > 0 && SystemClock.elapsedRealtime() - lastAudio < 10_000) { "Audio stopped" }
                result.putInt("audioBuffers", audioBuffers)
                result.putLong("longestAudioGapMs", worstAudioGap)
            }
            result.putLong("peakHeapBytes", peakHeap)
            result.putLong("positionMs", position)
            result.putInt("frames", frames)
            result.putLong("longestSampleGapMs", worstGap)
            result.putLong("renderedProgressMs", playedMs)
            result.putInt("timelineResets", timelineResets)
            val progress = if (live) playedMs else position
            check(frames > 0 && progress >= seconds * 700L) { "Insufficient playback progress" }
        }
        runOnMainSync { (current ?: activity)?.finish() }
        run.exceptionOrNull()?.let { result.putString("error", it.toString()) }
        finish(if (run.isSuccess) Activity.RESULT_OK else Activity.RESULT_CANCELED, result)
    }
}
