// SPDX-License-Identifier: MIT OR Apache-2.0

package io.torflix.app

// Mirror privateAddress in watch-sync.js. Blank lets the first paired computer supply the address.
internal fun validWatchPeer(address: String): Boolean {
    if (address.isEmpty()) return true
    val parts = address.split('.')
    if (parts.size != 4) return false
    val octets = parts.map { part ->
        val value = part.toIntOrNull() ?: return false
        if (value !in 0..255 || value.toString() != part) return false
        value
    }
    return octets[0] == 10 ||
        (octets[0] == 172 && octets[1] in 16..31) ||
        (octets[0] == 192 && octets[1] == 168)
}
