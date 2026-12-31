// SPDX-License-Identifier: MIT OR Apache-2.0

package io.torflix.app

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WatchPeerTest {
    @Test fun acceptsBlankAndPrivateIPv4() {
        for (address in listOf("", "10.0.0.1", "172.16.0.1", "172.31.255.254", "192.168.1.2")) {
            assertTrue(address, validWatchPeer(address))
        }
    }

    @Test fun rejectsNonPrivateAndMalformedAddresses() {
        for (address in listOf(
            "203.0.113.1", "172.15.0.1", "172.32.0.1", "192.169.0.1", "127.0.0.1",
            "fd00::1", "::ffff:10.0.0.1", "10.0.0", "10.0.0.256", "10.0.0.01", "10.0.+1.1"
        )) {
            assertFalse(address, validWatchPeer(address))
        }
    }
}
