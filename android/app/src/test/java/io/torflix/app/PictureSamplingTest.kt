// SPDX-License-Identifier: MIT OR Apache-2.0
package io.torflix.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PictureSamplingTest {
    private val budget = 16L shl 20

    @Test fun ordinaryPostersKeepDetail() {
        assertEquals(2, PictureSampling.sample(800, 1200, 400, 600, budget))
        assertEquals(1, PictureSampling.sample(500, 800, 400, 600, budget))
    }

    @Test fun panoramicSourcesCannotExhaustMemory() {
        assertEquals(8, PictureSampling.sample(80_000, 800, 400, 600, budget))
        assertEquals(8, PictureSampling.sample(800, 80_000, 400, 600, budget))
    }

    @Test fun badSizesAndOversizedDestinationsAreRejected() {
        assertNull(PictureSampling.sample(0, 1, 1, 1, budget))
        assertNull(PictureSampling.sample(1, 1, Int.MAX_VALUE, Int.MAX_VALUE, budget))
    }
}
