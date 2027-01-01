// SPDX-License-Identifier: MIT OR Apache-2.0
package io.torflix.app

import org.junit.Assert.*
import org.junit.Test

class ScreenRequestsTest {
    @Test fun cachedSearchCanFinishBeforeItsIdArrives() {
        val updates = SearchUpdates<String>()
        assertNull(updates.receive(8, "partial"))
        assertNull(updates.receive(8, "complete"))
        assertNull(updates.receive(7, "previous search"))
        assertEquals("complete", updates.bind(8))
        assertNull(updates.receive(7, "late"))
    }

    @Test fun uncachedSearchOnlyAcceptsItsOwnUpdates() {
        val updates = SearchUpdates<String>()
        assertNull(updates.receive(1, "old"))
        assertNull(updates.bind(2))
        assertEquals("partial", updates.receive(2, "partial"))
        assertNull(updates.receive(1, "done"))
        assertEquals("done", updates.receive(2, "done"))
    }

    @Test fun repeatedSelectionAndReversedEpisodeReplies() {
        val selection = LatestSelection<Pair<Int, Int>>()
        val first = selection.begin(1 to 1)!!
        assertNull(selection.begin(1 to 1))
        val second = selection.begin(1 to 2)!!
        val latest = selection.begin(1 to 1)!!
        assertTrue(selection.current(latest))
        assertFalse(selection.current(second))
        assertFalse(selection.current(first))
        selection.clear()
        assertFalse(selection.current(latest))
        assertFalse(selection.active)
    }

    @Test fun timeoutAllowsImmediateRetryWithoutAcceptingLateResults() {
        val request = LatestSelection<String>()
        val expired = request.begin("film")!!
        request.clear()
        val retry = request.begin("film")!!
        assertFalse(request.current(expired))
        assertTrue(request.current(retry))
    }
}
