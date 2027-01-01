// SPDX-License-Identifier: MIT OR Apache-2.0
package io.torflix.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class PlayerLayoutTest {
    @Test fun phoneControlsClearNoticesAcrossDensitiesAndFontSizes() {
        for (density in listOf(1f, 1.5f, 2f, 2.625f, 3f, 3.5f, 4f)) {
            val layout = PlayerLayout(false, density)
            assertTrue(layout.touchTarget >= 48 * density)
            for (height in listOf(layout.touchTarget, (80 * density).toInt())) {
                assertTrue(layout.noticeTop(height) >= layout.controlsTop + height + (8 * density).toInt())
            }
            assertEquals(layout.noticeTop(layout.touchTarget), layout.noticeTop(0))
        }
    }

    @Test fun televisionKeepsRemoteSpacingAndThemeSizing() {
        val layout = PlayerLayout(true, 2f)
        assertEquals(0, layout.touchTarget)
        assertEquals(40, layout.controlsTop)
        assertEquals(168, layout.noticeTop(0))
        assertEquals(220, layout.statusOffset)
        assertEquals(32, layout.buttonPadding)
    }
}
