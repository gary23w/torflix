// SPDX-License-Identifier: MIT OR Apache-2.0
package io.torflix.app

import android.content.Context
import android.os.Build
import android.os.Environment
import android.os.StatFs
import android.os.storage.StorageManager
import android.os.storage.StorageVolume
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.util.UUID

internal object DownloadVolumes {
    private const val PRIMARY = "primary"
    private const val PREFERRED = "preferred"

    data class Target(val id: String, val directory: File)

    private data class Drive(
        val id: String, val label: String, val base: File, val writable: Boolean, val legacyId: String? = null,
    ) {
        val target get() = Target(id, File(base, "Torflix"))
        fun matches(id: String?) = this.id == id || (id != null && legacyId == id)
    }

    private fun preferences(app: Context) = app.getSharedPreferences("download-volume", Context.MODE_PRIVATE)

    private fun writableDirectory(file: File) = file.isDirectory && file.canWrite()

    private fun canUse(base: File, allowCreationIn: File? = null): Boolean {
        val target = File(base, "Torflix")
        val baseWritable = writableDirectory(base) || (!base.exists() && allowCreationIn?.let(::writableDirectory) == true)
        if (!baseWritable || (target.exists() && !writableDirectory(target))) return false
        return runCatching {
            val canonicalBase = base.canonicalFile
            (allowCreationIn == null || canonicalBase.parentFile == allowCreationIn.canonicalFile) &&
                target.canonicalFile == File(canonicalBase, "Torflix")
        }.getOrDefault(false)
    }

    private fun privateDrive(app: Context): Drive {
        val base = File(app.filesDir, "downloads")
        return Drive(PRIMARY, "TV storage", base, canUse(base, app.filesDir))
    }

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
        val primary = (primaryInUse?.parentFile ?: directories.firstOrNull())?.takeIf { canUse(it) }
        val result = mutableListOf(primary?.let { Drive(PRIMARY, "TV storage", it, true) } ?: privateDrive(app))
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
                if (result.none { it.id == id }) result += Drive(id, volume.getDescription(app), root, false)
            }
        }
        return result
    }

    fun forLaunch(app: Context, current: Target?): Target {
        val available = drives(app, current?.takeIf { it.id == PRIMARY }?.directory)
        val wanted = current?.id ?: preferences(app).getString(PREFERRED, PRIMARY)
        val selected = available.firstOrNull { it.matches(wanted) }
        val candidates = listOfNotNull(selected, available.first(), privateDrive(app)).distinctBy { it.base }
        for (drive in candidates) {
            if (!drive.writable) continue
            val target = drive.target
            val directory = target.directory
            if (!directory.isDirectory) directory.mkdirs()
            if (writableDirectory(directory) && canUse(drive.base)) return target
        }
        throw IOException("No writable Torflix download folder was available.")
    }

    fun select(app: Context, id: String): Boolean {
        val drive = drives(app).firstOrNull { it.matches(id) && it.writable } ?: return false
        return preferences(app).edit().putString(PREFERRED, drive.id).commit()
    }

    fun snapshot(app: Context, activeId: String?, activeDirectory: File?): String {
        val saved = preferences(app).getString(PREFERRED, PRIMARY) ?: PRIMARY
        val available = drives(app, activeDirectory?.takeIf { activeId == PRIMARY })
        val preferred = available.firstOrNull { it.matches(saved) }?.id ?: saved
        val rows = JSONArray()
        for (drive in available) {
            val duplicate = available.count { it.label == drive.label } > 1
            val label = if (duplicate) drive.label + " · " + drive.id.takeLast(8) else drive.label
            val directory = activeDirectory?.takeIf { drive.id == activeId && it.isDirectory }
                ?: drive.base.takeIf { it.isDirectory }
                ?: app.filesDir.takeIf { drive.id == PRIMARY }
            val row = JSONObject().put("id", drive.id).put("label", label).put("writable", drive.writable)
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
