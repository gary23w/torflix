// SPDX-License-Identifier: MIT OR Apache-2.0

package io.torflix.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ShellFrameTest {
    @Test fun phonesTabletsAndSplitScreenUseTheInsetWindowInEitherOrientation() {
        // Usable sizes in dp after the system bars and cutout have been excluded.
        val windows = listOf(240 to 500, 320 to 480, 360 to 780, 420 to 860, 600 to 960, 800 to 1280, 560 to 560)
        for ((short, long) in windows) for (dpi in listOf(160, 240, 320, 420, 480, 640)) {
            val density = dpi / 160f
            val w = (short * density).toInt()
            val h = (long * density).toInt()
            val portrait = ShellFrame(w, h, density, false)
            val landscape = ShellFrame(h, w, density, false)
            assertEquals(portrait.width, landscape.height, 0.001f)
            assertEquals(portrait.height, landscape.width, 0.001f)
            assertTrue(portrait.width in 479.99f..720.01f)
            assertEquals(w.toFloat(), portrait.width * portrait.scale, 0.001f)
            assertEquals(h.toFloat(), portrait.height * portrait.scale, 0.001f)
            if (short in 360..540) assertEquals(0.75f * density, portrait.scale, 0.001f)

            // Physical taps 23dp from the centre of a tiny control still reach it.
            for (frame in listOf(portrait, landscape)) {
                fun tap(dp: Int) = frame.tapDistance(100 + dp * density / frame.scale, 100f, 95f, 95f, 105f, 105f)
                assertTrue(tap(23).isFinite())
                assertTrue(tap(25).isInfinite())
            }
        }
    }

    @Test fun exactHitsWinAndMissesPreferTheNearestVisibleButton() {
        val frame = ShellFrame(1080, 2160, 3f, false)
        fun distance(left: Float) = frame.tapDistance(100f, 40f, left, 30f, left + 20f, 50f)
        assertEquals(0f, distance(95f), 0f)
        assertTrue(distance(95f) < distance(101f))
        assertTrue(distance(101f) < distance(70f))
        assertTrue(frame.tapDistance(479f, 40f, 480f, 30f, 490f, 50f).isInfinite())
    }

    @Test fun tvRetainsRemoteCoordinatesAndExactTargetsAcrossDensities() {
        for (height in listOf(720, 1080, 2160)) for (density in listOf(1f, 1.5f, 3f)) {
            val frame = ShellFrame(height * 16 / 9, height, density, true)
            assertEquals(1280f, frame.width, 0f)
            assertEquals(720f, frame.height, 0f)
            assertEquals(0f, frame.tapDistance(80f, 30f, 80f, 20f, 90f, 40f), 0f)
            assertTrue(frame.tapDistance(79f, 30f, 80f, 20f, 90f, 40f).isInfinite())
        }
    }
}
