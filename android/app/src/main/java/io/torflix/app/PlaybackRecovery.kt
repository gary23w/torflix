// SPDX-License-Identifier: MIT OR Apache-2.0
package io.torflix.app

/** One budget per outage. A short burst of playback must not start a new retry loop. */
internal class PlaybackRecovery {
    private var attemptedDecoderFallback = false

    fun tryOtherDecoder(failed: String, available: List<String>): Boolean {
        if (attemptedDecoderFallback || failed !in available || available.none { it != failed }) return false
        attemptedDecoderFallback = true
        return true
    }

    private var attempts = 0
    private var playingSince: Long? = null

    fun playing(now: Long, active: Boolean) {
        if (active) {
            if (playingSince == null) playingSince = now
        } else {
            if (now - (playingSince ?: now) >= 30_000L) attempts = 0
            playingSince = null
        }
    }

    fun nextDelay(now: Long, eligible: Boolean): Long? {
        playing(now, false)
        if (!eligible) return null
        return when (attempts) {
            0 -> 1_000L
            1 -> 3_000L
            else -> return null
        }.also { attempts++ }
    }
}
