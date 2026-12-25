// SPDX-License-Identifier: MIT OR Apache-2.0
package io.torflix.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PlaybackHealthTest {
    private val health = PlaybackHealth()

    @Test fun firstFrameAndPause() {
        assertNull(health.sample(0, true, true, 0, 0, null))
        assertEquals(PlaybackHealth.Action.WARN, health.sample(8_000, true, true, 0, 0, null))
        assertNull(health.sample(19_000, false, true, 0, 0, null))
        assertNull(health.sample(30_000, true, true, 0, 0, null))
        assertEquals(PlaybackHealth.Action.SWITCH, health.sample(50_000, true, true, 0, 0, null))
        assertNull(health.sample(80_000, true, true, 0, 0, null))
    }

    @Test fun bufferedStallRetriesOnceAndSeekResetsTheWait() {
        fun tick(now: Long) = health.sample(now, true, false, 40_000, 10_000, 120)
        assertNull(tick(1))
        assertNull(tick(100))
        assertEquals(PlaybackHealth.Action.RETRY, tick(15_100))
        assertNull(tick(16_000))
        health.clearWait()
        assertNull(tick(40_000))
        assertEquals(PlaybackHealth.Action.SWITCH, tick(55_000))
        health.reset()
        assertNull(health.sample(60_000, true, false, 100, 0, null))
        assertNull(health.sample(61_000, true, false, 100, 0, null))
        assertEquals(PlaybackHealth.Action.SWITCH, health.sample(76_000, true, false, 100, 0, null))
    }
}
