// SPDX-License-Identifier: MIT OR Apache-2.0
package io.torflix.app

import org.junit.Assert.assertEquals
import org.junit.Test

class GenreRefreshTest {
    @Test fun lateDramaMetadataRefreshesAnEmptyResultWithoutReopening() {
        val scheduled = mutableListOf<() -> Unit>()
        var dramaKnown = false
        var results = emptyList<String>()
        lateinit var refresh: GenreRefresh
        refresh = GenreRefresh({ scheduled.add(it) }) {
            refresh.start()
            results = if (dramaKnown) listOf("Drama") else emptyList()
            refresh.finish()
        }
        refresh.start()
        dramaKnown = true
        refresh.metadataChanged()
        refresh.metadataChanged()
        assertEquals(0, scheduled.size)
        refresh.finish()
        refresh.metadataChanged()
        assertEquals(1, scheduled.size)
        scheduled.removeAt(0).invoke()
        assertEquals(listOf("Drama"), results)
        assertEquals(0, scheduled.size)
        refresh.metadataChanged()
        assertEquals(1, scheduled.size)
    }
}
