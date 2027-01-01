// SPDX-License-Identifier: MIT OR Apache-2.0
package io.torflix.app

/** Shared by search results, settings and action lists. After a swipe, preserve the
 * scroll offset as far as possible without hiding the selected row on resize. */
internal class ListViewport {
    var focus = 0
    private var first = 0
    private var capacity = 1
    private var follow = true

    fun layout(count: Int, rows: Int): IntRange {
        capacity = rows.coerceAtLeast(1)
        focus = focus.coerceIn(0, (count - 1).coerceAtLeast(0))
        val lastStart = (count - capacity).coerceAtLeast(0)
        first = if (follow) (focus - capacity / 2).coerceIn(0, lastStart)
            else first.coerceIn(maxOf(0, focus - capacity + 1), minOf(focus, lastStart))
        return first until minOf(count, first + capacity)
    }

    fun move(count: Int, step: Int) {
        follow = true
        focus = (focus + step).coerceIn(0, (count - 1).coerceAtLeast(0))
    }

    fun drag(count: Int, forward: Boolean) {
        if (count == 0) return
        follow = false
        first = (first + if (forward) 1 else -1).coerceIn(0, (count - capacity).coerceAtLeast(0))
        focus = focus.coerceIn(first, minOf(count, first + capacity) - 1)
    }

    /** A list can be rebuilt between drawing a target and lifting the finger. */
    fun <T : Any> tap(items: List<T>, index: Int, drawn: T): Boolean {
        if (items.getOrNull(index) !== drawn) return false
        focus = index
        return true
    }
}
