// SPDX-License-Identifier: MIT OR Apache-2.0
package io.torflix.app

/** Only the newest selection can update a screen, even after A, B, A. */
internal class LatestSelection<K : Any> {
    private var key: K? = null
    private var ticket = 0
    val active get() = key != null

    fun begin(value: K): Int? {
        if (value == key) return null
        key = value
        return ++ticket
    }

    fun current(id: Int) = active && id == ticket
    fun clear() { key = null }
}

/** Search replies and result snapshots travel on separate connections. A cached
 * search may deliver its only snapshot before its command returns the ID. */
internal class SearchUpdates<T : Any> {
    private var id: Int? = null
    private val early = linkedMapOf<Int, T>()

    fun receive(searchId: Int, snapshot: T): T? {
        if (id != null) return snapshot.takeIf { searchId == id }
        // Ignore older searches once the reply arrives. Keep a bounded overlap.
        early[searchId] = snapshot
        if (early.size > 2) early.remove(early.keys.first())
        return null
    }

    fun bind(searchId: Int): T? {
        id = searchId
        return early[searchId].also { early.clear() }
    }
}
