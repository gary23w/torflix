// SPDX-License-Identifier: MIT OR Apache-2.0
package io.torflix.app

/** Allow for two concurrent decoders and four bytes per source pixel, even for alpha images. */
internal object PictureSampling {
    fun sample(w: Int, h: Int, width: Int, height: Int, budget: Long): Int? {
        if (w <= 0 || h <= 0 || width <= 0 || height <= 0 || width.toLong() * height > budget / 2) return null
        var step = 1
        val maxPixels = budget / 8
        while (step < (1 shl 30)) {
            val sw = (w.toLong() + step - 1) / step
            val sh = (h.toLong() + step - 1) / step
            if (sw * sh <= maxPixels && (sw < width * 2L || sh < height * 2L)) return step
            step *= 2
        }
        return null
    }
}
