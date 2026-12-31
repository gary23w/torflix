// SPDX-License-Identifier: MIT OR Apache-2.0
package io.torflix.app

/** Measure this player, not traffic from other files in the same torrent. */
internal class PlaybackHealth {
    enum class Action { WARN, RETRY, SWITCH }

    private var since: Long? = null
    private var position = -1L
    private var frames: Int? = null
    private var warned = false
    private var retried = false
    private var reported = false

    fun clearWait() {
        since = null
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
        val newFrame = rendered != null && rendered != frames
        position = positionMs
        frames = rendered
        if (!active || (!starting && (newFrame || (moved && rendered == null)))) {
            clearWait()
            return null
        }
        if (reported) return null
        val elapsed = now - (since ?: now.also { since = it })
        if (elapsed >= (if (starting) 20_000L else 15_000L)) {
            // A static image while audio advances is not proof of a failed decoder.
            if (moved && !starting) return null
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
