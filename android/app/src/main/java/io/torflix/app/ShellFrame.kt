// SPDX-License-Identifier: MIT OR Apache-2.0

package io.torflix.app

import kotlin.math.min

/** The same transform drives canvas drawing, bitmap sizing, tap positions and swipe distances.
 * The window has already been inset. Its usable size can differ from the display in split screen. */
internal class ShellFrame(widthPx: Int, heightPx: Int, density: Float, tv: Boolean) {
    private val shortSide = min(widthPx, heightPx).coerceAtLeast(1).toFloat()
    private val logicalSide = if (tv) 720f else (shortSide / (0.75f * density)).coerceIn(480f, 720f)
    val scale = shortSide / logicalSide
    val width = widthPx / scale
    val height = heightPx / scale
    private val minimumTarget = if (tv) 0f else 48f * density / scale

    /** Distance to the actual button inside its 48 dp touch area. An exact hit always wins.
     * Ignore controls drawn wholly beyond the clip, such as the next poster in a row. */
    fun tapDistance(x: Float, y: Float, left: Float, top: Float, right: Float, bottom: Float): Float {
        if (left >= width || top >= height || right <= 0 || bottom <= 0 ||
            x < 0 || y < 0 || x >= width || y >= height) return Float.POSITIVE_INFINITY
        if (x >= left && y >= top && x < right && y < bottom) return 0f
        val padX = ((minimumTarget - (right - left)) / 2).coerceAtLeast(0f)
        val padY = ((minimumTarget - (bottom - top)) / 2).coerceAtLeast(0f)
        if (x < left - padX || x >= right + padX || y < top - padY || y >= bottom + padY)
            return Float.POSITIVE_INFINITY
        val dx = maxOf(left - x, x - right, 0f)
        val dy = maxOf(top - y, y - bottom, 0f)
        return dx * dx + dy * dy + 1f
    }
}
