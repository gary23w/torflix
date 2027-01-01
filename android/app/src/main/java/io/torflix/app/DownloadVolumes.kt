// SPDX-License-Identifier: MIT OR Apache-2.0

package io.torflix.app

import android.content.Context
import android.os.Build
import android.os.Environment
import android.os.StatFs
import android.os.storage.StorageManager
import android.os.storage.StorageVolume
import android.system.Os
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.util.UUID

internal object DownloadVolumes {
    private const val PRIMARY = "primary"
    private const val PRIVATE = "private"
    private const val PREFERRED = "preferred"
    data class Target(val id: String, val directory: File, val fallback: Boolean = false)

    private data class Drive(
        val id: String, val label: String, val base: File, val writable: Boolean, val legacyId: String? = null,
        val appScoped: Boolean = true, val folder: String = "Torflix",
    ) {
        val target get() = Target(id, File(base, folder))
        fun matches(id: String?) = this.id == id || (id != null && legacyId == id)
    }

    private fun preferences(app: Context) = app.getSharedPreferences("download-volume", Context.MODE_PRIVATE)

    private fun writableDirectory(file: File) = file.isDirectory && file.canWrite()

    private fun canUse(base: File, allowCreationIn: File? = null, folder: String = "Torflix"): Boolean {
        val target = File(base, folder)
        val baseWritable = writableDirectory(base) || (!base.exists() && allowCreationIn?.let(::writableDirectory) == true)
        if (!baseWritable || (target.exists() && !writableDirectory(target))) return false
        return runCatching {
            val canonicalBase = base.canonicalFile
            (allowCreationIn == null || canonicalBase.parentFile == allowCreationIn.canonicalFile) &&
                target.canonicalFile == File(canonicalBase, folder)
        }.getOrDefault(false)
    }

    private fun privateDrive(app: Context): Drive {
        val base = File(app.filesDir, "downloads")
        return Drive(PRIVATE, app.getString(R.string.storage_app), base, canUse(base, app.filesDir))
    }

    fun privateFallback(app: Context): Target? = privateDrive(app).takeIf { it.writable }?.target

    private fun fallbackId(directory: File) = UUID.nameUUIDFromBytes(directory.absolutePath.toByteArray()).toString()

    private fun id(volume: StorageVolume, directory: File): String {
        val root = if (Build.VERSION.SDK_INT >= 30) volume.directory ?: directory else directory
        return volume.uuid ?: fallbackId(root)
    }

    private fun displayed(volume: StorageVolume) =
        volume.state == Environment.MEDIA_MOUNTED || volume.state == Environment.MEDIA_MOUNTED_READ_ONLY

    private fun drives(app: Context, primaryInUse: File? = null): List<Drive> {
        val manager = app.getSystemService(StorageManager::class.java)
        val directories = runCatching { app.getExternalFilesDirs(null) }.getOrDefault(emptyArray())
        val primary = (primaryInUse?.parentFile ?: directories.firstOrNull())?.let { base ->
            val volume = runCatching { manager?.getStorageVolume(base) }.getOrNull()
            val mounted = volume?.let { it.state == Environment.MEDIA_MOUNTED } ?: true
            Drive(PRIMARY, app.getString(R.string.storage_internal), base, mounted && canUse(base))
        }
        val result = listOfNotNull(primary, privateDrive(app)).toMutableList()
        val dataDir = File(app.filesDir, "data")
        ManagedCacheLocation.recoveryDirectory(dataDir)?.let { directory ->
            result += Drive("recovery", app.getString(R.string.storage_recovery), dataDir,
                canUse(dataDir, folder = directory.name), folder = directory.name)
        }
        if (manager == null) return result
        for (dir in directories.drop(1).filterNotNull()) {
            val volume = runCatching { manager.getStorageVolume(dir) }.getOrNull() ?: continue
            if (volume.isPrimary || !displayed(volume)) continue
            val drive = Drive(id(volume, dir), volume.getDescription(app), dir,
                volume.state == Environment.MEDIA_MOUNTED && canUse(dir),
                if (volume.uuid == null) fallbackId(dir) else null)
            val at = result.indexOfFirst { it.id == drive.id }
            if (at < 0) result += drive
            else if (!result[at].writable && drive.writable) result[at] = drive
        }
        // Some firmware permits a portable USB volume only for reading. List it when
        // Android exposes the mount location, without offering it as a destination.
        if (Build.VERSION.SDK_INT >= 30) {
            for (volume in runCatching { manager.storageVolumes }.getOrDefault(emptyList())) {
                if (volume.isPrimary || !displayed(volume)) continue
                val root = volume.directory ?: continue
                val id = id(volume, root)
                if (result.none { it.id == id }) result += Drive(id, volume.getDescription(app), root, false, appScoped = false)
            }
        }
        return result
    }

    @Synchronized
    fun forLaunch(app: Context, current: Target?): Target {
        val available = drives(app, current?.takeIf { it.id == PRIMARY }?.directory)
        val preferred = preferences(app).getString(PREFERRED, PRIMARY)
        val wanted = current?.id ?: preferred
        val selected = available.firstOrNull { it.matches(wanted) }
        val candidates = (listOfNotNull(selected) + available.filter { it.id == PRIMARY || it.id == PRIVATE })
            .distinctBy { it.base }
        for (drive in candidates) {
            if (current?.id == drive.id && current.directory != drive.target.directory) continue
            val target = prepare(app, drive) ?: continue
            return target.copy(fallback = !drive.matches(preferred))
        }
        throw IOException("No writable Torflix download folder was available.")
    }

    private fun prepare(app: Context, drive: Drive): Target? {
        if (!drive.writable) return null
        val target = drive.target
        val directory = target.directory
        if (!directory.isDirectory) directory.mkdirs()
        return target.takeIf {
            writableDirectory(directory) && canUse(drive.base, folder = drive.folder) &&
                ManagedCacheLocation.destination(File(app.filesDir, "data"), directory) != null
        }
    }

    /** Check the destination itself before changing the saved volume. */
    @Synchronized
    fun select(app: Context, id: String, active: Target?): Boolean = runCatching {
        val drive = drives(app, active?.takeIf { it.id == PRIMARY }?.directory).firstOrNull { it.matches(id) }
            ?: return false
        if (active?.id == drive.id && active.directory != drive.target.directory) return false
        val target = prepare(app, drive) ?: return false
        val destination = ManagedCacheLocation.destination(File(app.filesDir, "data"), target.directory) ?: return false
        val probe = File.createTempFile(".torflix-write-", ".tmp", destination)
        try {
            probe.outputStream().use { it.write(0x54) }
            if (!probe.inputStream().use { it.read() == 0x54 && it.read() == -1 }) return false
        } finally {
            if (!probe.delete() && probe.exists()) throw IOException("Could not remove the storage test file.")
        }
        val prefs = preferences(app)
        val previous = prefs.getString(PREFERRED, PRIMARY) ?: PRIMARY
        if (prefs.edit().putString(PREFERRED, drive.id).commit()) return true
        // commit() changes the process's preference before it writes the file.
        // select runs on a worker. Report a failed rollback without logging drive paths.
        if (!prefs.edit().putString(PREFERRED, previous).commit()) {
            android.util.Log.w("TorflixStorage", "Could not persist the previous download volume")
        }
        false
    }.getOrDefault(false)

    /** App-specific folders only. A volume exposed just for capacity has no cache target. */
    @Synchronized
    fun cacheTargets(app: Context, active: Target): JSONArray {
        val rows = JSONArray()
        val activePath = active.directory.canonicalFile
        for (drive in drives(app, active.takeIf { it.id == PRIMARY }?.directory)) {
            if (!drive.appScoped || drive.id == active.id) continue
            val directory = drive.target.directory
            val canonical = runCatching { directory.canonicalFile }.getOrNull() ?: continue
            val expected = runCatching { File(drive.base.canonicalFile, drive.folder) }.getOrNull()
            if (canonical != expected || canonical == activePath || !directory.isDirectory) continue
            val identity = runCatching { Os.stat(canonical.path) }.getOrNull() ?: continue
            rows.put(JSONObject().put("id", drive.id).put("directory", directory.path)
                .put("canonical", canonical.path).put("writable", drive.writable)
                .put("device", identity.st_dev.toString()).put("inode", identity.st_ino.toString()))
        }
        return rows
    }

    @Synchronized
    fun snapshot(app: Context, activeId: String?, activeDirectory: File?): String {
        val saved = preferences(app).getString(PREFERRED, PRIMARY) ?: PRIMARY
        val discovered = drives(app, activeDirectory?.takeIf { activeId == PRIMARY })
        val available = discovered.filter { drive ->
            drive.id != PRIVATE || drive.id == activeId || drive.matches(saved) ||
                drive.target.directory.isDirectory ||
                discovered.none { it.id == PRIMARY && it.writable }
        }
        val preferred = available.firstOrNull { it.matches(saved) }?.id ?: saved
        val rows = JSONArray()
        for (drive in available) {
            val duplicate = available.count { it.label == drive.label } > 1
            val label = if (duplicate) drive.label + " · " + drive.id.takeLast(8) else drive.label
            val activePath = activeDirectory?.takeIf { drive.id == activeId }
            val directory = when {
                activePath != null -> activePath.takeIf { it.isDirectory }
                drive.base.isDirectory -> drive.base
                drive.id == PRIVATE -> app.filesDir
                else -> null
            }
            val writable = drive.writable && (activePath == null || activePath == drive.target.directory) &&
                ManagedCacheLocation.destination(File(app.filesDir, "data"), drive.target.directory) != null
            val row = JSONObject().put("id", drive.id).put("label", label).put("writable", writable)
            if (writable || activePath != null || (drive.appScoped && drive.target.directory.isDirectory)) {
                row.put("directory", (activePath ?: drive.target.directory).path)
            }
            val stats = directory?.let { runCatching { StatFs(it.path) }.getOrNull() }
            val total = stats?.totalBytes ?: 0L
            if (stats != null && total > 0) {
                val free = stats.freeBytes.coerceIn(0L, total)
                row.put("total", total).put("free", stats.availableBytes.coerceIn(0L, free)).put("used", total - free)
            }
            rows.put(row)
        }
        return JSONObject().put("drives", rows).put("active", activeId ?: JSONObject.NULL).put("preferred", preferred).toString()
    }
}
