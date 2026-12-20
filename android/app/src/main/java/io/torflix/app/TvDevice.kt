// SPDX-License-Identifier: MIT OR Apache-2.0

package io.torflix.app

import android.app.UiModeManager
import android.content.Context
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.media.MediaCodecInfo
import android.media.MediaCodecInfo.CodecProfileLevel
import android.media.MediaCodecList
import android.media.MediaFormat
import android.os.Build
import android.util.Log
import org.json.JSONObject

/**
 * What this TV plays, found once from its own video decoders: the Android side of the Raspberry
 * Pi shell's `pi_plays` (pi/torflix-tv.py), where the answer is fixed (H.264 up to 1080p). The
 * screens use it to pick the copy to play, to mark copies that may not play, and to hide the 4K
 * row on a TV that cannot show it.
 */
object TvDevice {
    /** Standard picture heights, tallest first, with the width each comes at. */
    private val SIZES = listOf(2160 to 3840, 1440 to 2560, 1080 to 1920, 720 to 1280, 480 to 854)

    /** The tallest standard picture this TV's hardware decoders play, per codec; 0 when it has none. */
    val avcHeight by lazy { tallest(MediaFormat.MIMETYPE_VIDEO_AVC) }
    val hevcHeight by lazy { tallest(MediaFormat.MIMETYPE_VIDEO_HEVC) }
    val vp9Height by lazy { tallest(MediaFormat.MIMETYPE_VIDEO_VP9) }
    val av1Height by lazy { tallest("video/av01") }
    /** MPEG-4 Part 2, which Xvid and DivX copies are. */
    val mpeg4Height by lazy { tallest(MediaFormat.MIMETYPE_VIDEO_MPEG4) }

    /** Whether a hardware HEVC decoder takes 10-bit (Main 10) video, which HDR and Dolby Vision copies are. */
    val hevcTenBit by lazy {
        decoders(MediaFormat.MIMETYPE_VIDEO_HEVC).any { info ->
            info.getCapabilitiesForType(MediaFormat.MIMETYPE_VIDEO_HEVC).profileLevels.any {
                it.profile == CodecProfileLevel.HEVCProfileMain10 || it.profile == CodecProfileLevel.HEVCProfileMain10HDR10
            }
        }
    }

    /** A TV, or a box with no touch screen: the Pi's frame, the remote's hints, the on-screen keyboard. */
    fun isTv(context: Context): Boolean {
        val packages = context.packageManager
        return context.getSystemService(UiModeManager::class.java)?.currentModeType == Configuration.UI_MODE_TYPE_TELEVISION ||
            packages.hasSystemFeature(PackageManager.FEATURE_LEANBACK) ||
            !packages.hasSystemFeature(PackageManager.FEATURE_TOUCHSCREEN)
    }

    /** What messages call this device: "TV" on a TV or box, else "device". */
    fun noun(context: Context) = if (isTv(context)) "TV" else "device"

    /** Whether to show the "4K films" row at all. */
    val shows4k by lazy { plays(JSONObject().put("resolution", "2160p").put("codec", "x265")) }

    /** Looks at the decoders now, off the main thread, so the first screen does not wait on it. */
    fun warmUp() {
        Thread({
            Log.i(
                "TorflixTv",
                "decoders: H.264 ${avcHeight}p, HEVC ${hevcHeight}p${if (hevcTenBit) " 10-bit" else ""}, " +
                    "VP9 ${vp9Height}p, AV1 ${av1Height}p, MPEG-4 ${mpeg4Height}p",
            )
        }, "TorflixDecoders").apply { isDaemon = true }.start()
    }

    /**
     * Whether this TV plays a copy, from its `quality` as the engine parsed it from the copy's
     * name (src/shared/quality.js): `resolution` ("2160p", "1080p", "720p", "480p" or null),
     * `codec` ("x264", "x265", "AV1", "VP9", "Xvid" or null) and `hdr` (true or false).
     * Null fields mean the name did not say.
     */
    fun plays(quality: JSONObject?): Boolean {
        // A box that shows no hardware decoder at all (some hide theirs, and the name check
        // before Android 10 can miss them) tells nothing either way: let every copy through.
        if (avcHeight == 0) return true
        val height = quality.str("resolution")?.removeSuffix("p")?.toIntOrNull() ?: 0
        val codec = quality.str("codec")
        // 4K that names no codec is HEVC in practice (the web app reckons the same).
        val hevc = codec == "x265" || (codec == null && height >= 2160)
        val tallest = when {
            hevc -> hevcHeight
            codec == "AV1" -> av1Height
            codec == "VP9" -> vp9Height
            codec == "Xvid" -> mpeg4Height
            else -> avcHeight
        }
        // No hardware decoder for the codec, or none that tall.
        if (tallest == 0 || height > tallest) return false
        // HDR is 10-bit: an 8-bit HEVC decoder shows nothing or a broken picture.
        return !(quality.yes("hdr") && hevc && !hevcTenBit)
    }

    private fun tallest(mime: String): Int = try {
        decoders(mime).maxOfOrNull { info ->
            val video = info.getCapabilitiesForType(mime).videoCapabilities
            SIZES.firstOrNull { (h, w) -> video?.isSizeSupported(w, h) == true }?.first ?: 0
        } ?: 0
    } catch (e: Exception) {
        Log.w("TorflixTv", "decoders for $mime: ${e.message}")
        0
    }

    /** This TV's hardware decoders for `mime`. */
    private fun decoders(mime: String): List<MediaCodecInfo> = try {
        MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos
            .filter { !it.isEncoder && hardware(it) && it.supportedTypes.any { type -> type.equals(mime, ignoreCase = true) } }
    } catch (e: Exception) {
        Log.w("TorflixTv", "decoders for $mime: ${e.message}")
        emptyList()
    }

    /** Software decoders are left out: on a TV box they cannot keep up with a film. */
    private fun hardware(info: MediaCodecInfo): Boolean =
        if (Build.VERSION.SDK_INT >= 29) info.isHardwareAccelerated
        else !info.name.startsWith("OMX.google.") && !info.name.startsWith("c2.android.")
}
