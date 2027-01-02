// SPDX-License-Identifier: MIT OR Apache-2.0
package io.torflix.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class PhoneLayoutTest {
    @Test fun browseAndSearchControlsStaySeparateAfterRotation() {
        for (width in listOf(480f, 540f, 720f, 800f, 899.9f, 900f, 960f, 1280f, 1520f)) {
            val margin = if (width < 900f) 28f else 64f
            val layout = PhoneLayout(width, margin)
            val button = layout.navWidth(4)
            assertTrue(button >= 96)
            val first = layout.navLeft(0, 4)
            if (width < 900) {
                assertTrue(layout.navTop >= 70 && layout.navTop + 60 < 142)
                assertEquals(margin, first, 0.01f)
            } else assertTrue(first >= margin + 170)
            for (i in 1..3) {
                val previousEnd = layout.navLeft(i - 1, 4) + button
                assertTrue(layout.navLeft(i, 4) > previousEnd)
            }
            assertTrue(layout.continueLeft >= margin + 170)
            val end = if (width < 900) width - margin else layout.continueLeft - 8
            assertEquals(end, layout.navLeft(3, 4) + button, 0.01f)
            assertTrue(layout.submitLeft - 12 - margin >= 280)
            assertTrue(width - margin - layout.submitLeft >= 110)
        }
    }

    @Test fun titleActionsFitWithBothLocalAndSyncedResumePoints() {
        for (height in listOf(480f, 540f, 600f, 720f, 800f, 1280f)) {
            for (rows in 1..5) {
                val first = PhoneLayout.actionsTop(height, rows)
                assertTrue(first >= 148)
                val lastBottom = first + (rows - 1) * 64 + 52
                assertTrue(lastBottom <= height - 24)
            }
        }
    }
}
