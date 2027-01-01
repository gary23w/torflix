// SPDX-License-Identifier: MIT OR Apache-2.0
package io.torflix.app

import kotlin.random.Random
import org.junit.Assert.*
import org.junit.Test

class ListViewportTest {
    @Test fun swipingThenRotatingOrChangingSeasonKeepsSelectionVisible() {
        val viewport = ListViewport()
        viewport.layout(40, 12)
        repeat(10) { viewport.drag(40, true) }
        viewport.focus = 21
        assertTrue(21 in viewport.layout(40, 3))
        assertEquals(21, viewport.focus)
        viewport.focus = 0 // Next season starts at its first episode.
        assertEquals(0..2, viewport.layout(30, 3))
        assertTrue(viewport.layout(0, 0).isEmpty())
    }

    @Test fun tapsCannotActivateReplacedRows() {
        val viewport = ListViewport()
        val items = MutableList(5) { Any() }
        viewport.layout(items.size, 3)
        val pending = items[2]
        items[2] = Any()
        assertFalse(viewport.tap(items, 2, pending))
        assertEquals(0, viewport.focus)
        assertTrue(viewport.tap(items, 2, items[2]))
        assertEquals(2, viewport.focus)
        items.clear()
        assertFalse(viewport.tap(items, 2, pending))
    }

    @Test fun mixedTouchAndRemoteStress() {
        for (seed in listOf(135, 420, 1080, 2160)) {
            val random = Random(seed)
            val viewport = ListViewport()
            var items = List(50) { Any() }
            var rows = 10
            var visible = viewport.layout(items.size, rows)
            repeat(25_000) {
                when (random.nextInt(10)) {
                    0 -> rows = random.nextInt(1, 28) // Rotate or resize.
                    1 -> items = List(random.nextInt(0, 101)) { Any() }
                    2 -> viewport.focus = 0
                    3, 4 -> viewport.drag(items.size, random.nextBoolean())
                    5 -> if (!visible.isEmpty()) {
                        val index = visible.random(random)
                        val drawn = items[index]
                        if (random.nextBoolean()) items = List(random.nextInt(0, 101)) { Any() }
                        val valid = items.getOrNull(index) === drawn
                        assertEquals(valid, viewport.tap(items, index, drawn))
                        if (valid) assertEquals(index, viewport.focus)
                    }
                    else -> {
                        val step = listOf(-8, -6, -1, 1, 6, 8).random(random)
                        val expected = (viewport.focus + step).coerceIn(0, maxOf(0, items.lastIndex))
                        viewport.move(items.size, step)
                        assertEquals(expected, viewport.focus)
                    }
                }
                visible = viewport.layout(items.size, rows)
                assertEquals(minOf(rows, items.size), visible.count())
                if (items.isEmpty()) assertEquals(0, viewport.focus) else {
                    assertTrue(visible.first >= 0 && visible.last in items.indices)
                    assertTrue(viewport.focus in visible)
                }
            }
        }
    }
}
