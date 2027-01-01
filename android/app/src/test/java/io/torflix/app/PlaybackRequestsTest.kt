// SPDX-License-Identifier: MIT OR Apache-2.0
package io.torflix.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PlaybackRequestsTest {
    @Test fun blockedEngineKeepsOnePollAndTheLatestReportWithItsSeek() {
        val sent = mutableListOf<Pair<Int, Boolean>>()
        lateinit var complete: () -> Unit
        val requests = PlaybackRequests<Int> { sample, seek, done ->
            sent.add(sample to seek)
            complete = done
        }
        val stream = Any()
        requests.report(stream, 0, false)
        assertTrue(requests.beginPoll())
        repeat(100_000) { i ->
            requests.report(stream, i + 1, i == 53)
            assertFalse(requests.beginPoll())
        }
        assertEquals(listOf(0 to false), sent)
        complete()
        complete()
        assertEquals(listOf(0 to false, 100_000 to true), sent)
        requests.endPoll()
        assertTrue(requests.beginPoll())
        requests.report(stream, 100_001, false)
        assertEquals(100_001 to false, sent.last())
    }

    @Test fun switchingStreamDropsOldPendingSeekEvenWhenTheIdIsReused() {
        val sent = mutableListOf<Pair<Int, Boolean>>()
        lateinit var complete: () -> Unit
        val requests = PlaybackRequests<Int> { sample, seek, done ->
            sent.add(sample to seek)
            complete = done
        }
        val old = Any()
        val current = Any()
        requests.report(old, 10, false)
        requests.report(old, 150, true)
        requests.report(current, 0, false)
        requests.report(current, 5, false)
        complete()
        assertEquals(listOf(10 to false, 5 to false), sent)
    }

    @Test fun slowRpcAcrossEightSimulatedHoursDrainsToTheLastPosition() {
        var last = -1
        var sent = 0
        var polls = 0
        var outstanding = 0
        lateinit var complete: () -> Unit
        val requests = PlaybackRequests<Int> { sample, _, done ->
            assertEquals(0, outstanding)
            outstanding++
            sent++
            assertTrue(sample > last)
            last = sample
            complete = { outstanding--; done() }
        }
        val stream = Any()
        val duration = 8 * 60 * 60 * 1000
        // 500 ms steps. Stats every 1.5 s and position every 5 s, engine free every 10 s.
        for (time in 0..duration step 500) {
            if (time % 1500 == 0 && requests.beginPoll()) polls++
            if (time % 5000 == 0) requests.report(stream, time, false)
            if (time > 0 && time % 10000 == 0) {
                complete()
                requests.endPoll()
            }
        }
        complete()
        assertEquals(0, outstanding)
        assertEquals(duration, last)
        assertEquals(2881, sent)
        assertEquals(2880, polls)
    }
}
