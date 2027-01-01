// SPDX-License-Identifier: MIT OR Apache-2.0
package io.torflix.app

/** Geometry in the same logical pixels used for drawing and hit testing. */
internal class PhoneLayout(private val width: Float, private val margin: Float) {
    private val start = if (width < 900f) margin else margin + 190
    val navTop = if (width < 900f) 76f else 12f
    val submitLeft = width - margin - 116

    fun navWidth(count: Int) = (width - margin - start - 8 * (count - 1)) / count

    fun navLeft(index: Int, count: Int) = start + index * (navWidth(count) + 8)

    companion object {
        // Each wrapped row is 52 high with a 12-unit gap. Leave a 24-unit bottom margin.
        fun actionsTop(height: Float, rows: Int) = minOf(520f, height - 12 - 64 * rows.coerceAtLeast(1))
    }
}
