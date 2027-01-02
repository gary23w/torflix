// SPDX-License-Identifier: MIT OR Apache-2.0
package io.torflix.app

/** Measure this player, not traffic from other files in the same torrent. */
internal class PlaybackHealth {
    enum class Action { WARN, RETRY, SWITCH }

    private var since: Long? = null
    private var advancingSince: Long? = null
    private var position = -1L
    private var frames: Int? = null
    private var warned = false
    private var retried = false
    private var reported = false

    fun clearWait() {
        since = null
        advancingSince = null
        warned = false
    }

    fun reset() {
        clearWait()
        retried = false
        reported = false
        frames = null
        position = -1L
    }

    fun sample(now: Long, active: Boolean, starting: Boolean, positionMs: Long, bufferMs: Long, rendered: Int?): Action? {
        val moved = positionMs != position
        val advancing = positionMs > position
        val newFrame = rendered != null && rendered != frames
        position = positionMs
        // A temporarily missing decoder counter must not invent a frame when it returns.
        if (rendered != null) frames = rendered
        if (!active) {
            clearWait()
            return null
        }
        if (starting || !advancing) advancingSince = null
        if (!starting && (newFrame || moved)) {
            // A static picture with advancing audio is still playback. Never charge
            // its elapsed time to a subsequent brief network hiccup.
            since = null
            warned = false
            // Re-arm for a later outage only after sustained progress. A seek or
            // a single decoded frame should not cause a retry loop.
            if (advancing && (retried || reported)) {
                val resumed = advancingSince ?: now.also { advancingSince = it }
                if (now - resumed >= 8_000L) {
                    retried = false
                    reported = false
                    advancingSince = null
                }
            }
            return null
        }
        if (reported) return null
        val elapsed = now - (since ?: now.also { since = it })
        if (elapsed >= (if (starting) 20_000L else 15_000L)) {
            if (bufferMs >= 5_000 && !retried) {
                retried = true
                clearWait()
                return Action.RETRY
            }
            reported = true
            return Action.SWITCH
        }
        if (elapsed >= 8_000 && !warned && !moved) {
            warned = true
            return Action.WARN
        }
        return null
    }
}
