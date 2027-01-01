// SPDX-License-Identifier: MIT OR Apache-2.0

package io.torflix.app

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Rect
import android.os.Handler
import android.os.Looper
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * The engine (NodeBackend) as the TV screens (TvShell) talk to it, over the loopback bridge the
 * Raspberry Pi's shell uses too (pi/torflix-tv.py, `Backend`): commands, the event stream, and
 * pictures the engine fetches and keeps (src/android/images.js).
 */
class TvEngine(private val bridge: NodeBackend.Bridge) {
    /** A command the engine refused or could not run: its kind, and a message for the viewer. */
    class Failure(val kind: String, message: String) : Exception(message)

    private val main = Handler(Looper.getMainLooper())
    /** One thread a command, as on the Pi: a title page or a search may take a while. */
    private val calls: ExecutorService = Executors.newCachedThreadPool()
    // The backend has one interactive search. Preserve start/cancel order even
    // when the user leaves Search and immediately opens it again.
    private val searches = Executors.newSingleThreadExecutor()
    @Volatile private var closed = false
    @Volatile private var eventsConnection: HttpURLConnection? = null

    /** Events from the engine, on the main thread: `(name, payload)`. */
    var onEvent: ((String, Any?) -> Unit)? = null

    /** Runs a command off the main thread. Its value or failure comes back on the main thread. */
    fun call(name: String, args: List<Any?>, then: ((Any?) -> Unit)? = null, fail: ((Failure) -> Unit)? = null) {
        if (closed) return
        val searchCommand = name == "searchTorrents" || name == "cancelSearch"
        val executor = if (searchCommand) searches else calls
        executor.execute {
            var value: Any? = null
            var failure: Failure? = null
            try {
                value = rpc(name, args, searchCommand)
            } catch (e: Failure) {
                failure = e
            } catch (e: Exception) {
                failure = Failure("bridge", e.message ?: "The engine did not answer.")
            }
            val result = value
            val error = failure
            main.post {
                if (closed) return@post
                // A broken callback must not end the app.
                try {
                    if (error == null) then?.invoke(result)
                    else {
                        Log.w(TAG, "$name failed: ${error.message}")
                        fail?.invoke(error)
                    }
                } catch (e: Exception) {
                    Log.e(TAG, "$name: callback failed", e)
                }
            }
        }
    }

    private fun rpc(name: String, args: List<Any?>, searchCommand: Boolean): Any? {
        val c = open("/rpc/$name")
        c.requestMethod = "POST"
        c.doOutput = true
        // Starting a search returns its ID immediately. Results arrive separately.
        c.readTimeout = if (searchCommand) 10_000 else 180_000
        c.setRequestProperty("Content-Type", "application/json")
        try {
            c.outputStream.use { it.write(JSONArray(args.map { it ?: JSONObject.NULL }).toString().toByteArray()) }
            if (c.responseCode != 200) throw Failure("bridge", "The engine answered ${c.responseCode}.")
            val out = JSONObject(c.inputStream.use { String(it.readBytes(), Charsets.UTF_8) })
            if (!out.optBoolean("ok")) {
                val error = out.optJSONObject("error")
                throw Failure(error.str("kind") ?: "internal", error.str("message") ?: "Something went wrong.")
            }
            return out.opt("value").takeUnless { it == JSONObject.NULL }
        } finally {
            c.disconnect()
        }
    }

    /** Listens to the engine's events until `close`, reconnecting after a second if it drops. */
    fun listen() {
        Thread({
            while (!closed) {
                try {
                    readEvents()
                } catch (e: Exception) {
                    if (!closed) Log.w(TAG, "events: ${e.message}")
                }
                if (!closed) {
                    try {
                        Thread.sleep(1_000)
                    } catch (_: InterruptedException) {
                        return@Thread
                    }
                }
            }
        }, "TorflixEvents").apply { isDaemon = true }.start()
    }

    private fun readEvents() {
        val c = open("/events")
        // The engine sends a heartbeat every 25 s.
        c.readTimeout = 90_000
        eventsConnection = c
        try {
            if (c.responseCode != 200) throw Failure("bridge", "events: ${c.responseCode}")
            BufferedReader(InputStreamReader(c.inputStream, Charsets.UTF_8)).use { reader ->
                val data = StringBuilder()
                while (!closed) {
                    val line = reader.readLine() ?: return
                    if (line.isEmpty()) {
                        if (data.isNotEmpty()) deliver(data.toString())
                        data.setLength(0)
                    } else if (line.startsWith("data: ")) {
                        if (data.isNotEmpty()) data.append('\n')
                        data.append(line, 6, line.length)
                    }
                }
            }
        } finally {
            eventsConnection = null
            c.disconnect()
        }
    }

    private fun deliver(json: String) {
        val message = try {
            JSONObject(json)
        } catch (e: Exception) {
            return
        }
        val name = message.optString("name")
        val payload = message.opt("payload").takeUnless { it == JSONObject.NULL }
        main.post {
            if (closed) return@post
            try {
                onEvent?.invoke(name, payload)
            } catch (e: Exception) {
                Log.e(TAG, "event $name: handler failed", e)
            }
        }
    }

    /** A picture's bytes, from the engine's copy (it fetches it the first time); null if it cannot be had. */
    fun image(url: String): ByteArray? {
        if (closed) return null
        val c = open("/image?url=" + URLEncoder.encode(url, "UTF-8"))
        c.readTimeout = 60_000
        return try {
            if (c.responseCode == 200) c.inputStream.use { it.readBytes() } else null
        } finally {
            c.disconnect()
        }
    }

    private fun open(path: String): HttpURLConnection =
        (URL(bridge.origin + path).openConnection() as HttpURLConnection).apply {
            connectTimeout = 5_000
            useCaches = false
            setRequestProperty("Cookie", "tp=${bridge.token}")
        }

    fun close() {
        closed = true
        searches.shutdownNow()
        calls.shutdown()
        eventsConnection?.disconnect()
    }

    companion object {
        private const val TAG = "TorflixTv"
    }
}

/**
 * Posters and backdrops through the engine, decoded, cropped to their size and kept, on two
 * worker threads (pi/torflix-tv.py, `Pictures`). Sizes are in the screen's pixels.
 */
class TvPictures(private val engine: TvEngine, private val onLoaded: () -> Unit) {
    private data class Key(val url: String, val width: Int, val height: Int)

    private val main = Handler(Looper.getMainLooper())
    private val workers = Executors.newFixedThreadPool(2)
    /** Least recently drawn first. Null: a picture that could not be had. */
    private val cache = LinkedHashMap<Key, Bitmap?>(64, 0.75f, true)
    private val pending = HashSet<Key>()
    private val retryAt = HashMap<Key, Long>()
    @Volatile private var generation = 0L
    private var bytes = 0L
    /** A TV box has little memory: older pictures go once these add up past this. */
    private val budget = min(48L shl 20, Runtime.getRuntime().maxMemory() / 4)
    @Volatile private var closed = false

    /** The picture filling this size, or null until it has loaded (`onLoaded` says when). Main thread. */
    fun get(url: String?, width: Int, height: Int): Bitmap? {
        if (url.isNullOrEmpty() || width <= 0 || height <= 0 || closed) return null
        val key = Key(url, width, height)
        if (cache.containsKey(key)) {
            val until = retryAt[key]
            if (until == null || android.os.SystemClock.elapsedRealtime() < until) return cache[key]
            cache.remove(key)
            retryAt.remove(key)
        }
        // Scrolling through large rows must not build an unbounded download queue.
        val ticket = generation
        if (pending.size < 24 && pending.add(key)) workers.execute {
            if (generation == ticket) load(key, ticket)
        }
        return null
    }

    private fun load(key: Key, ticket: Long) {
        val bitmap = try {
            engine.image(key.url)?.takeIf { generation == ticket }?.let { decode(it, key.width, key.height) }
        } catch (e: Exception) {
            // A picture that fails is left out.
            Log.w("TorflixTv", "picture ${key.url}: ${e.message}")
            null
        }
        main.post { if (generation == ticket) loaded(key, bitmap) }
    }

    private fun loaded(key: Key, bitmap: Bitmap?) {
        pending.remove(key)
        if (closed) return
        if (bitmap == null) retryAt[key] = android.os.SystemClock.elapsedRealtime() + 30_000L
        cache[key] = bitmap
        bytes += bitmap?.byteCount ?: 0
        // Not recycled: the frame being drawn may still hold one.
        val entries = cache.entries.iterator()
        while ((bytes > budget || cache.size > MAX_PICTURES) && entries.hasNext()) {
            val entry = entries.next()
            if (entry.key == key) continue
            bytes -= entry.value?.byteCount ?: 0
            retryAt.remove(entry.key)
            entries.remove()
        }
        onLoaded()
    }

    /** The picture scaled to fill `width` × `height`, its middle kept (sampled down while decoding). */
    private fun decode(data: ByteArray, width: Int, height: Int): Bitmap? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(data, 0, data.size, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        val sample = PictureSampling.sample(bounds.outWidth, bounds.outHeight, width, height, budget) ?: return null
        val options = BitmapFactory.Options().apply {
            inSampleSize = sample
            inPreferredConfig = Bitmap.Config.RGB_565
        }
        val src = BitmapFactory.decodeByteArray(data, 0, data.size, options) ?: return null
        val scale = max(width.toFloat() / src.width, height.toFloat() / src.height)
        val cropW = min(src.width, (width / scale).roundToInt())
        val cropH = min(src.height, (height / scale).roundToInt())
        val left = (src.width - cropW) / 2
        val top = (src.height - cropH) / 2
        val out = Bitmap.createBitmap(width, height, Bitmap.Config.RGB_565)
        Canvas(out).drawBitmap(src, Rect(left, top, left + cropW, top + cropH), Rect(0, 0, width, height), Paint(Paint.FILTER_BITMAP_FLAG))
        src.recycle()
        return out
    }

    fun trim() {
        generation++
        pending.clear()
        cache.clear()
        retryAt.clear()
        bytes = 0
    }

    fun close() {
        closed = true
        workers.shutdownNow()
        trim()
    }

    companion object {
        private const val MAX_PICTURES = 300
    }
}

// What the engine sends is JSON; these read it the way the Pi shell reads Python dicts.

fun JSONObject?.str(key: String): String? = this?.opt(key)?.takeUnless { it == JSONObject.NULL }?.toString()
fun JSONObject?.obj(key: String): JSONObject? = this?.opt(key) as? JSONObject
fun JSONObject?.arr(key: String): JSONArray? = this?.opt(key) as? JSONArray
fun JSONObject?.num(key: String): Double? = (this?.opt(key) as? Number)?.toDouble()
fun JSONObject?.int(key: String): Int? = (this?.opt(key) as? Number)?.toInt()
fun JSONObject?.yes(key: String): Boolean = this?.opt(key) == true
fun JSONArray?.objects(): List<JSONObject> = if (this == null) emptyList() else (0 until length()).mapNotNull { optJSONObject(it) }
