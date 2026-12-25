// SPDX-License-Identifier: MIT OR Apache-2.0
package io.torflix.app

/** Coalesce late metadata without losing updates that race an in-flight result request. */
internal class GenreRefresh(private val schedule: (() -> Unit) -> Unit, private val request: () -> Unit) {
    private var pending = false
    private var scheduled = false
    private var busy = false

    fun metadataChanged() {
        pending = true
        refreshIfReady()
    }

    fun start() {
        busy = true
        pending = false
    }

    fun finish() {
        busy = false
        refreshIfReady()
    }

    private fun refreshIfReady() {
        if (busy || scheduled || !pending) return
        scheduled = true
        schedule {
            scheduled = false
            if (pending && !busy) request()
        }
    }
}
