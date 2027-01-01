// SPDX-License-Identifier: MIT OR Apache-2.0
package io.torflix.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PlaybackRecoveryTest {
    private val recovery = PlaybackRecovery()

    @Test fun decoderFallbackNeedsADifferentDecoderAndNeverCycles() {
        assertEquals(false, recovery.tryOtherDecoder("first", listOf("first")))
        assertEquals(false, recovery.tryOtherDecoder("unknown", listOf("first", "second")))
        assertEquals(true, recovery.tryOtherDecoder("first", listOf("first", "second")))
        assertEquals(false, recovery.tryOtherDecoder("second", listOf("first", "second")))
    }

    @Test fun repeatedFailuresDoNotLoopEvenWithBriefPlayback() {
        assertEquals(1_000L, recovery.nextDelay(0, true))
        recovery.playing(1000, true)
        assertEquals(3_000L, recovery.nextDelay(30_999, true))
        repeat(1000) {
            val now = 35_000L + it * 10_000L
            recovery.playing(now, true)
            assertNull(recovery.nextDelay(now + 5000, true))
        }
    }

    @Test fun backgroundTimeDoesNotRefillBudgetButStablePlaybackDoes() {
        assertEquals(1_000L, recovery.nextDelay(0, true))
        recovery.playing(1000, true)
        recovery.playing(2000, false)
        assertEquals(3_000L, recovery.nextDelay(100_000, true))
        recovery.playing(103_000, true)
        recovery.playing(133_000, false)
        assertEquals(1_000L, recovery.nextDelay(133_001, true))
    }

    @Test fun ineligibleErrorsNeverSpendRetries() {
        repeat(10) { assertNull(recovery.nextDelay(it.toLong(), false)) }
        assertEquals(1_000L, recovery.nextDelay(20, true))
    }
}
