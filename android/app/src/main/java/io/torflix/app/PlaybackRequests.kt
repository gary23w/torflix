// SPDX-License-Identifier: MIT OR Apache-2.0
package io.torflix.app

/**
 * Main-thread flow control for the player. A slow engine must not build up minutes
 * of old positions, or put a fresh command behind every missed status poll.
 */
internal class PlaybackRequests<T>(private val send: (T, Boolean, () -> Unit) -> Unit) {
    private class Pending<T>(val stream: Any, val value: T, val seek: Boolean)

    private var reporting = false
    private var pending: Pending<T>? = null
    private var polling = false

    /** The newest position wins. Preserve an unsent seek only on that same stream. */
    fun report(stream: Any, value: T, seek: Boolean) {
        val previous = pending
        pending = Pending(stream, value, seek || (previous != null && previous.stream === stream && previous.seek))
        if (!reporting) drain()
    }

    private fun drain() {
        val next = pending
        pending = null
        reporting = next != null
        if (next != null) send(next.value, next.seek, ::drain)
    }

    fun beginPoll(): Boolean {
        if (polling) return false
        polling = true
        return true
    }

    fun endPoll() { polling = false }
}
