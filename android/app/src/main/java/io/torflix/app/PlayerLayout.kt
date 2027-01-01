// SPDX-License-Identifier: MIT OR Apache-2.0
package io.torflix.app

import kotlin.math.ceil

/** Offsets are relative to the area inside the system bars and cutout. */
internal class PlayerLayout(isTv: Boolean, density: Float) {
    val controlsTop = ((if (isTv) 20 else 8) * density).toInt()
    val statusOffset = ((if (isTv) 110 else 56) * density).toInt()
    val buttonPadding = ((if (isTv) 16 else 10) * density).toInt()
    private val minRowHeight = ceil(48 * density).toInt()
    val touchTarget = if (isTv) 0 else minRowHeight
    private val gap = ((if (isTv) 16 else 8) * density).toInt()

    fun noticeTop(rowHeight: Int) = controlsTop + maxOf(rowHeight, minRowHeight) + gap
}
