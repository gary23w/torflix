// SPDX-License-Identifier: MIT OR Apache-2.0
package io.torflix.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PlaybackHealthTest {
    private val health = PlaybackHealth()

    @Test fun twelveHoursOfPlaybackWithShortDropoutsAndStaticScenes() {
        // Same 1.5 s cadence as PlayerActivity. A static scene runs into a 6 s
        // dropout once a minute, followed by recovery and a short pause.
        var position = 0L
        var frames = 0
        repeat(12 * 60 * 40) { tick ->
            val phase = tick % 40
            val active = phase < 38
            if (active && phase !in 20..23) position += 1_500
            if (phase in 24..37) frames += 36
            val counter = if (tick % 13 == 0) null else frames
            assertNull(health.sample(tick * 1_500L, active, false, position, 0, counter))
        }
    }

    @Test fun repeatedOutagesRecoverAndTriggerOnlyOncePerStall() {
        var now = 0L
        var position = 0L
        var frames = 0
        fun tick(playing: Boolean, buffer: Long = 0): PlaybackHealth.Action? {
            if (playing) {
                position += 1_500
                frames += 36
            }
            now += 1_500
            return health.sample(now, true, false, position, buffer, frames)
        }
        repeat(100) {
            repeat(8) { assertNull(tick(true)) }
            // No data even after the first warning. A single burst of packets
            // cannot reset the switch budget and trigger repeated switches.
            val actions = List(16) { tick(false) }.filterNotNull()
            assertEquals(listOf(PlaybackHealth.Action.WARN, PlaybackHealth.Action.SWITCH), actions)
            assertNull(tick(true))
            repeat(16) { assertNull(tick(false)) }
            repeat(8) { assertNull(tick(true)) }
            val buffered = List(24) { tick(false, 10_000) }.filterNotNull()
            assertEquals(listOf(PlaybackHealth.Action.WARN, PlaybackHealth.Action.RETRY,
                PlaybackHealth.Action.WARN, PlaybackHealth.Action.SWITCH), buffered)
        }
    }

    @Test fun intermittentDecoderCountersCannotMaskARealFreeze() {
        assertNull(health.sample(0, true, false, 12_345, 0, 48))
        val actions = (1..14).mapNotNull { tick ->
            health.sample(1_500L * tick, true, false, 12_345, 0, if (tick % 2 == 0) 48 else null)
        }
        assertEquals(listOf(PlaybackHealth.Action.WARN, PlaybackHealth.Action.SWITCH), actions)
    }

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
