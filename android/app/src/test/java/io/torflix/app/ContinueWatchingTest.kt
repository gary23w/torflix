// SPDX-License-Identifier: MIT OR Apache-2.0
package io.torflix.app

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ContinueWatchingTest {
    @Test fun resumeMarginsMatchDesktop() {
        assertFalse(canContinue(9.99, 100.0, false))
        assertTrue(canContinue(10.0, 100.0, false))
        assertTrue(canContinue(90.0, 100.0, false))
        assertFalse(canContinue(90.01, 100.0, false))
    }

    @Test fun requiresARealUnfinishedPosition() {
        assertFalse(canContinue(null, null, false))
        assertFalse(canContinue(Double.NaN, null, false))
        assertFalse(canContinue(32.0, 120.0, true))
        assertTrue(canContinue(32.0, null, false))
    }
}
