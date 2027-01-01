// SPDX-License-Identifier: MIT OR Apache-2.0

package io.torflix.app

import android.os.Handler
import android.os.Looper
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

/**
 * Commands to the engine from the app itself (the TV player's position reports and status), in
 * order, off the main thread.
 */
object Rpc {
    private const val TAG = "TorflixRpc"
    private val queue = Executors.newSingleThreadExecutor()
    private val storageQueue = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())

    private class Report(val bridge: NodeBackend.Bridge, val streamId: Int, val sample: JSONObject)
    private val playback = PlaybackRequests<Report> { report, seek, done ->
        val args = JSONArray().put(report.streamId).put(report.sample.put("seek", seek))
        call(report.bridge, "reportPlayback", args, { done() })
    }

    /** Player requests are made on the main thread. Completion includes failed or stale calls. */
    fun report(bridge: NodeBackend.Bridge, stream: Any, id: Int, sample: JSONObject, seek: Boolean) {
        playback.report(stream, Report(bridge, id, sample), seek)
    }

    fun stats(bridge: NodeBackend.Bridge, id: Int, receive: (JSONObject) -> Unit) {
        if (!playback.beginPoll()) return
        call(bridge, "streamStats", JSONArray().put(id), { value ->
            playback.endPoll()
            if (value is JSONObject) receive(value)
        })
    }

    fun post(command: String, args: JSONArray) = call(command, args, null)

    /** Runs a command; `onValue` gets its value on the main thread, or null if it failed. */
    fun call(command: String, args: JSONArray, onValue: ((Any?) -> Unit)?) {
        val bridge = NodeBackend.bridge
        if (bridge == null) {
            if (onValue != null) main.post { onValue(null) }
            return
        }
        call(bridge, command, args, onValue)
    }

    fun storageCache(bridge: NodeBackend.Bridge, args: JSONArray, onValue: (Any?) -> Unit) {
        call(bridge, "storageCache", args, onValue, bridge.storageToken)
    }

    private fun call(
        bridge: NodeBackend.Bridge, command: String, args: JSONArray, onValue: ((Any?) -> Unit)?,
        storageToken: String? = null,
    ) {
        val executor = if (storageToken == null) queue else storageQueue
        executor.execute {
            if (NodeBackend.bridge !== bridge) {
                if (onValue != null) main.post { onValue(null) }
                return@execute
            }
            var connection: HttpURLConnection? = null
            val value = try {
                val c = URL("${bridge.origin}/rpc/$command").openConnection() as HttpURLConnection
                connection = c
                c.requestMethod = "POST"
                c.doOutput = true
                c.connectTimeout = 5_000
                c.readTimeout = if (storageToken == null) 10_000 else 60_000
                c.setRequestProperty("Content-Type", "application/json")
                c.setRequestProperty("Cookie", "tp=${bridge.token}")
                if (storageToken != null) c.setRequestProperty("X-Torflix-Storage", storageToken)
                c.outputStream.use { it.write(args.toString().toByteArray()) }
                if (c.responseCode != 200) Log.w(TAG, "$command: HTTP ${c.responseCode}")
                val body = c.inputStream.use { String(it.readBytes()) }
                val r = JSONObject(body)
                if (r.optBoolean("ok")) r.opt("value") else null
            } catch (e: Exception) {
                Log.w(TAG, "$command failed: ${e.message}")
                null
            } finally {
                connection?.disconnect()
            }
            if (onValue != null) main.post { onValue(value.takeIf { NodeBackend.bridge === bridge }) }
        }
    }
}
