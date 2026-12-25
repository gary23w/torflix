// SPDX-License-Identifier: MIT OR Apache-2.0

package io.torflix.app

import java.io.File
import java.security.MessageDigest

/** The destination the backend will inspect for this app-specific folder. */
internal object ManagedCacheLocation {
    private val cacheId = Regex("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")

    /** Older engines recovered from a failed storage open into TORFLIX_DATA/downloads.
     * Keep the registered root in place because offline items refer to its exact cache path. */
    fun recoveryDirectory(dataDir: File): File? = runCatching {
        val directory = File(dataDir, "downloads")
        val root = File(dataDir.canonicalFile, "downloads")
        if (!directory.isDirectory || directory.canonicalFile != root) return@runCatching null
        val cache = destination(dataDir, directory) ?: return@runCatching null
        directory.takeIf { cache.parentFile == root }
    }.getOrNull()

    fun destination(dataDir: File, directory: File): File? = runCatching {
        val root = directory.canonicalFile
        val key = MessageDigest.getInstance("SHA-256")
            .digest(root.path.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
        val record = File(dataDir, "cache-roots/$key")
        if (!record.exists()) return@runCatching root
        val id = record.readText()
        if (!cacheId.matches(id)) return@runCatching null

        val cache = File(root, "Torflix-cache-$id")
        if (cache.canonicalFile != cache.absoluteFile) return@runCatching null
        if (cache.exists()) return@runCatching cache.takeIf { it.isDirectory && it.canWrite() }

        // The backend can recreate a removed cache when its volume marker remains.
        val marker = File(root, ".torflix-volume-$id")
        if (marker.isFile && marker.canonicalFile == marker.absoluteFile && marker.readText() == id) root else null
    }.getOrNull()
}
