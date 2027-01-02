// SPDX-License-Identifier: MIT OR Apache-2.0
package io.torflix.app

/** Same ten-second margins as resumePosition in src/shared/watch.js. */
internal fun canContinue(position: Double?, duration: Double?, finished: Boolean): Boolean =
    !finished && position != null && position.isFinite() && position >= 10 &&
        (duration == null || duration <= 0 || position <= duration - 10)
