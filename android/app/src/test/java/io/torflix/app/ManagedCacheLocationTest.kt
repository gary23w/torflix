// SPDX-License-Identifier: MIT OR Apache-2.0

package io.torflix.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.security.MessageDigest

class ManagedCacheLocationTest {
    @get:Rule
    val temporary = TemporaryFolder()

    private val id = "11111111-1111-1111-1111-111111111111"

    private fun register(data: File, directory: File, value: String = id) {
        val key = MessageDigest.getInstance("SHA-256")
            .digest(directory.canonicalPath.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
        val registry = File(data, "cache-roots")
        registry.mkdirs()
        File(registry, key).writeText(value)
    }

    @Test
    fun exposesOnlyTheRegisteredRecoveryCacheWithoutMovingItsDownloads() {
        val data = temporary.newFolder("data")
        val recovery = File(data, "downloads")
        assertNull(ManagedCacheLocation.recoveryDirectory(data))
        val cache = File(recovery, "Torflix-cache-$id")
        cache.mkdirs()
        val saved = File(cache, "saved.mkv").apply { writeText("fixture") }
        assertNull(ManagedCacheLocation.recoveryDirectory(data))
        register(data, recovery)
        assertEquals(recovery, ManagedCacheLocation.recoveryDirectory(data))
        assertEquals(cache.canonicalFile, ManagedCacheLocation.destination(data, recovery))
        assertEquals("fixture", saved.readText())
        register(data, recovery, "invalid")
        assertNull(ManagedCacheLocation.recoveryDirectory(data))
    }

    @Test
    fun checksTheRegisteredCacheBeforeSelectingTheDrive() {
        val data = temporary.newFolder("profile")
        val drive = temporary.newFolder("drive").canonicalFile
        assertEquals(drive, ManagedCacheLocation.destination(data, drive))

        register(data, drive)
        assertNull(ManagedCacheLocation.destination(data, drive))
        val cache = File(drive, "Torflix-cache-$id")
        cache.mkdir()
        assertEquals(cache, ManagedCacheLocation.destination(data, drive))
        cache.delete()
        cache.writeText("not a folder")
        assertNull(ManagedCacheLocation.destination(data, drive))
    }

    @Test
    fun acceptsAValidVolumeMarkerWhenTheCacheWasRemoved() {
        val data = temporary.newFolder("profile")
        val drive = temporary.newFolder("drive").canonicalFile
        register(data, drive)
        val marker = File(drive, ".torflix-volume-$id")
        marker.writeText("different volume")
        assertNull(ManagedCacheLocation.destination(data, drive))
        marker.writeText(id)
        assertEquals(drive, ManagedCacheLocation.destination(data, drive))

        register(data, drive, "invalid")
        assertNull(ManagedCacheLocation.destination(data, drive))
    }
}
