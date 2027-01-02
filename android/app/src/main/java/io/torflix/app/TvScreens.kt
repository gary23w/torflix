// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The screens (TvShell), ported one for one from the Raspberry Pi shell (pi/torflix-tv.py): on a
// TV the same layout on a 1280×720 frame, the same colours, the same engine commands. Where the
// two differ it is for the device: the remote's OK and Back in the hints, TvDevice in place of
// the Pi's fixed decoder, PlayerActivity (ExoPlayer) in place of omxplayer, and on a phone a frame
// of the phone's own shape (taller than wide when held upright), taps and drags, and the phone's
// keyboard.

package io.torflix.app

import android.app.AlertDialog
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.drawable.GradientDrawable
import android.os.SystemClock
import android.text.InputType
import android.widget.EditText
import org.json.JSONObject
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min

// Torflix's colours (src/renderer/styles.css), as on the Pi.
internal val BG = Color.rgb(20, 20, 20)
internal val SURFACE = Color.rgb(31, 31, 31)
internal val SURFACE_2 = Color.rgb(38, 38, 38)
internal val SURFACE_3 = Color.rgb(48, 48, 48)
internal val TEXT = Color.WHITE
internal val MUTED = Color.rgb(179, 179, 179)
internal val DIM = Color.rgb(128, 128, 128)
internal val ACCENT = Color.rgb(229, 9, 20)
internal val GREEN = Color.rgb(70, 211, 105)
internal val YELLOW = Color.rgb(230, 184, 0)
internal val BLACK = Color.BLACK
/** A focused list entry's second line. */
internal val ON_FOCUS_DETAIL = Color.rgb(60, 60, 60)
/** The veil over a backdrop, and under a dialog. */
internal val VEIL = Color.argb(200, 20, 20, 20)

private const val POSTER_W = 144f
private const val POSTER_H = 216f
private const val CARD_GAP = 18f
/** The remote's buttons, as the hints name them. */
private const val OK = "OK"
private const val BACK = "Back"

/** The Pi's margin; a phone held upright has less room to spare. */
private val TvShell.margin: Float get() = if (narrow) 28f else 64f
private val TvShell.full: RectF get() = RectF(0f, 0f, w, h)
private val TvShell.mayNotPlay: String get() = "  ·  may not play on this $device"

// ---------------------------------------------------------------- helpers

internal fun fmtTime(value: Double?): String {
    val secs = max(0.0, value ?: 0.0).toInt()
    return if (secs >= 3600) "%d:%02d:%02d".format(secs / 3600, secs / 60 % 60, secs % 60) else "%d:%02d".format(secs / 60, secs % 60)
}

internal fun fmtSize(value: Double?): String {
    val n = value ?: 0.0
    return if (n >= 1e9) "%.1f GB".format(n / 1e9) else "%d MB".format((n / 1e6).toInt())
}

/** The first of these that says something (Python's `a or b`). */
private fun pick(vararg values: String?): String? = values.firstOrNull { !it.isNullOrEmpty() }

/** The copy to play from a title page: the engine's best, or the best this device plays. */
internal fun pickCopy(page: JSONObject): JSONObject? {
    val best = page.obj("best")
    if (best != null && TvDevice.plays(best.obj("quality"))) return best
    return page.arr("torrents").objects().firstOrNull { TvDevice.plays(it.obj("quality")) } ?: best
}

internal fun copyLine(t: JSONObject): String {
    val parts = mutableListOf(pick(t.obj("quality").str("label")) ?: "Video", "${t.int("seeders") ?: 0} seeders")
    t.num("sizeBytes")?.takeIf { it > 0 }?.let { parts.add(fmtSize(it)) }
    return parts.joinToString(" · ")
}

/** `{ season, episode }` of a copy or a saved place, or null if it is not one episode. */
private fun episodeOf(t: JSONObject?): JSONObject? {
    val season = t.int("season") ?: return null
    val episode = t.int("episode") ?: return null
    return JSONObject().put("season", season).put("episode", episode)
}

internal fun episodeLabel(t: JSONObject?): String = episodeOf(t)?.let { "S${it.getInt("season")} E${it.getInt("episode")}" } ?: ""

/** A copy of `o` without its nulls, as the Pi sends a play request. */
private fun withoutNulls(o: JSONObject): JSONObject = JSONObject().apply {
    for (key in o.keys()) o.opt(key)?.takeUnless { it == JSONObject.NULL }?.let { put(key, it) }
}

private fun TvShell.header(c: Canvas, crumb: String = "") {
    text(c, "TORFLIX", margin, 26f, 30, ACCENT, bold = true)
    val screen = stack.lastOrNull()
    val back = touch && stack.size > 1 && screen != null
    val space = w - 2 * margin - 170 - if (back) 116 else 0
    if (crumb.isNotEmpty()) text(c, fonts.fit(crumb, 20, space), margin + 170, 34f, 20, MUTED)
    if (back) {
        val box = RectF(w - margin - 104, 12f, w - margin, 70f)
        rect(c, box, SURFACE_3)
        text(c, "Back", box.centerX(), 28f, 21, TEXT, bold = true, center = true)
        target(box) { if (stack.lastOrNull() === screen) screen?.onAction("b") }
    }
}

/** The keys that work here, right-aligned: a badge for the key, then what it does. None while the viewer uses touch. */
private fun TvShell.hints(c: Canvas, hints: List<Pair<String, String>>, top: Float? = null) {
    if (touch) return
    val y = top ?: (h - 40f)
    var x = w - margin
    for ((key, label) in hints.asReversed()) {
        x -= fonts.width(label, 16)
        text(c, label, x, y, 16, MUTED)
        val bw = fonts.width(key, 15, true) + 14
        x -= bw + 8
        rect(c, RectF(x, y - 3, x + bw, y + 21), SURFACE_3)
        text(c, key, x + 7, y - 1, 15, TEXT, bold = true)
        x -= 26
    }
}

private fun TvShell.buttonWidth(label: String) = fonts.width(label, 22, true) + 48

private fun TvShell.progressLine(c: Canvas, x: Float, y: Float, width: Float, fraction: Float, focused: Boolean = false) {
    rect(c, RectF(x, y, x + width, y + 3), if (focused) Color.LTGRAY else SURFACE_3)
    rect(c, RectF(x, y, x + width * fraction.coerceIn(0f, 1f), y + 3), ACCENT)
}

/** A button; returns where it is. */
private fun TvShell.button(c: Canvas, x: Float, y: Float, label: String, focused: Boolean, primary: Boolean = false): RectF {
    val r = RectF(x, y, x + buttonWidth(label), y + 52)
    rect(c, r, if (focused) TEXT else if (primary) ACCENT else SURFACE_3)
    text(c, label, x + 24, y + 13, 22, if (focused) BLACK else TEXT, bold = true)
    return r
}

/** How many rows `labels` take as buttons from `x`, each row ending before `right`. */
private fun TvShell.buttonRows(labels: List<String>, x: Float, right: Float): Int {
    var rows = if (labels.isEmpty()) 0 else 1
    var bx = x
    for (label in labels) {
        val width = buttonWidth(label)
        if (bx > x && bx + width > right) {
            rows++
            bx = x
        }
        bx += width + 16
    }
    return rows
}

/** Buttons side by side from (x, y), onto a new row when the next would pass `right`; returns their bottom. */
private fun TvShell.buttons(c: Canvas, x: Float, y: Float, right: Float, labels: List<String>, focus: Int, onTap: (Int) -> Unit): Float {
    var bx = x
    var by = y
    for ((i, label) in labels.withIndex()) {
        if (bx > x && bx + buttonWidth(label) > right) {
            bx = x
            by += 64
        }
        val r = button(c, bx, by, label, i == focus && !touch, i == 0)
        target(r) { onTap(i) }
        bx = r.right + 16
    }
    return by + 52
}

// ---------------------------------------------------------------- screens

/** One page of the app (pi: Screen). Answers to `call` reach it only while it is open. */
abstract class TvScreen(val app: TvShell) {
    var closed = false
    open val textInput: Boolean get() = false
    /** The text a text screen holds, which the phone's keyboard edits. */
    open val typedText: String? get() = null

    open fun enter() {}
    open fun resume() {}
    /** Another screen opened on top of this one. */
    open fun cover() {}
    open fun leave() {}

    open fun onAction(action: String) {
        if (action == "b") app.pop()
    }

    open fun onText(char: Char) {}
    /** The phone's keyboard changed the text to `text`. */
    open fun onTyped(text: String) {}
    open fun onEvent(name: String, payload: Any?) {}

    /** How far a finger goes (in logical pixels) for one step of a drag `across` or down the page; 0 when a drag does nothing. */
    open fun dragStep(across: Boolean): Float = 0f
    /** Where a drag began, before its first step. */
    open fun onDragStart(x: Float, y: Float) {}

    /** One step of a drag; `forward` brings in what comes later (the finger moved left, or up). */
    open fun onDrag(across: Boolean, forward: Boolean) {
        onAction(if (across) (if (forward) "right" else "left") else (if (forward) "down" else "up"))
    }

    abstract fun draw(c: Canvas)

    fun call(name: String, args: List<Any?>, then: ((Any?) -> Unit)? = null, fail: ((TvEngine.Failure) -> Unit)? = null) {
        app.call(name, args, { if (!closed) then?.invoke(it) }, { if (!closed) fail?.invoke(it) })
    }
}

/** Rows of what performs best on the swarm, with the focused title shown large above them. */
class BrowseScreen(app: TvShell) : TvScreen(app) {
    private class Row(val id: String, val title: String, val items: List<JSONObject>)

    private var rows: List<Row> = emptyList()
    /** The focused row; -1 is the bar at the top (Search, Continue watching, Settings). */
    private var row = 0
    private val cols = HashMap<String, Int>()
    /** The first card shown in each row a finger moved; a row the keys move follows its focus, as on the Pi. */
    private val scrolled = HashMap<String, Int>()
    private val nav: List<Pair<String, () -> Unit>> = listOf(
        "Continue watching" to { app.push(LibraryScreen(app, continuing = true)) },
        "Search" to { app.push(SearchScreen(app)) },
        "Filters" to { app.push(FilterScreen(app)) },
        "Library" to { app.push(LibraryScreen(app)) },
        "Settings" to { app.push(SettingsScreen(app)) },
    )
    private var navCol = 0
    private var loading = true
    private var error: String? = null
    private var needsSettings = false
    private var refreshOnReturn = false
    private var rowsRequest = 0
    private var browseSettings: Pair<String, String>? = null
    // From the last frame: where each row was, how many cards fit, and how far apart cards and rows are.
    private val shownRows = ArrayList<Pair<Int, RectF>>()
    private var visibleCards = 7
    private var cardPitch = POSTER_W + CARD_GAP
    private var rowPitch = 270f
    private var dragRow = 0

    override fun enter() = load()

    override fun resume() {
        if (refreshOnReturn) load() else call("browseVisible", listOf(true))
    }

    private fun recover() {
        if (needsSettings) app.push(SearchOptionsScreen(app)) else load(refresh = true)
    }

    // After an error the engine asks the indexes again only while Browse is on screen.
    override fun cover() = call("browseVisible", listOf(false))

    override fun leave() = app.call("browseVisible", listOf(false))

    private fun load(refresh: Boolean = false) {
        loading = true
        refreshOnReturn = false
        requestRows(refresh)
        call("browseVisible", listOf(true))
    }

    private fun requestRows(refresh: Boolean) {
        val request = ++rowsRequest
        call("browseRows", listOf(JSONObject().put("refresh", refresh)),
            { if (request == rowsRequest) gotRows(it) },
            { if (request == rowsRequest) failed(it) })
    }

    private fun failed(e: TvEngine.Failure) {
        loading = false
        needsSettings = false
        error = e.message
        app.redraw()
    }

    private fun gotRows(value: Any?) {
        val v = value as? JSONObject ?: return
        val focused = focused()
        val focusedRow = rows.getOrNull(row)?.id
        // Rows this device cannot play: a 4K row without a 4K decoder.
        val hidden = if (TvDevice.shows4k) emptySet() else setOf("films-4k")
        rows = v.arr("rows").objects()
            .map { Row(it.str("id") ?: "", it.str("title") ?: "", it.arr("items").objects()) }
            .filter { it.id !in hidden && it.items.isNotEmpty() }
        loading = false
        // With rows, an error means they could not be brought up to date (the engine keeps trying).
        needsSettings = v.yes("disabled") || v.yes("noIndexes")
        error = when {
            v.yes("disabled") -> "Browse is turned off in Settings."
            v.yes("noIndexes") -> "No search indexes are enabled."
            rows.isEmpty() -> v.str("error").orEmpty().ifBlank { "No titles available." }
            else -> v.str("error")
        }
        // Keep the focus on the same title when rows are rebuilt: in the same row if it is still
        // there (a film can be in several rows), else in the first row that has it.
        val key = focused.str("key")
        if (key != null) {
            val order = rows.indices.sortedBy { if (rows[it].id == focusedRow) 0 else 1 }
            found@ for (ri in order) for ((ci, item) in rows[ri].items.withIndex()) {
                if (item.str("key") == key) {
                    row = ri
                    cols[rows[ri].id] = ci
                    break@found
                }
            }
        }
        row = if (rows.isEmpty()) 0 else min(row, rows.size - 1)
        app.redraw()
    }

    override fun onEvent(name: String, payload: Any?) {
        if (name == "settings-changed") {
            // Initial settings arrive alongside the first rows. A later change can
            // arrive after Back, or twice via the command and event connections.
            val previous = browseSettings
            val current = app.settings.obj("browse").toString() to app.settings.obj("search").toString()
            browseSettings = current
            if (previous == current || (previous == null && !needsSettings && !refreshOnReturn)) return
            if (app.stack.lastOrNull() === this) requestRows(false) else refreshOnReturn = true
        } else if (name == "browse-rows" && payload is JSONObject) {
            ++rowsRequest
            gotRows(payload)
        } else if (name == "title-meta" && payload is JSONObject) {
            val key = payload.str("key")
            for (r in rows) for (item in r.items) if (item.str("key") == key) item.put("meta", payload.opt("meta"))
            app.redraw()
        }
    }

    private fun col(r: Int = row): Int {
        if (rows.isEmpty() || r < 0) return 0
        return min(cols[rows[r].id] ?: 0, rows[r].items.size - 1)
    }

    private fun focused(): JSONObject? = if (row < 0 || rows.isEmpty()) null else rows[row].items[col()]

    private fun shown(): JSONObject? {
        if (rows.isEmpty()) return null
        val r = max(row, 0)
        return rows[r].items[col(r)]
    }

    /** The first card shown in row `ri`, with `visible` cards across. */
    private fun firstCard(ri: Int, visible: Int): Int {
        val r = rows[ri]
        scrolled[r.id]?.let { return it.coerceIn(0, max(0, r.items.size - visible)) }
        return if (ri == row) max(0, min(col(ri) - 2, r.items.size - visible)) else 0
    }

    /** In a row a finger moved, the focus stays on a card it shows. */
    private fun keepInView() {
        if (row < 0 || row >= rows.size) return
        val r = rows[row]
        if (r.id !in scrolled) return
        // A live refresh can shorten the row, and resizing changes how many cards fit.
        val first = firstCard(row, visibleCards)
        cols[r.id] = col().coerceIn(first, min(r.items.size - 1, first + visibleCards - 1))
    }

    override fun onAction(action: String) {
        val step = mapOf("left" to -1, "right" to 1, "pageup" to -6, "pagedown" to 6)[action]
        when {
            action == "b" -> app.push(QuitScreen(app))
            action == "start" -> app.push(SettingsScreen(app))
            action == "x" -> app.push(SearchScreen(app))
            row < 0 -> when {
                action == "left" -> navCol = max(0, navCol - 1)
                action == "right" -> navCol = min(nav.size - 1, navCol + 1)
                action == "down" && (rows.isNotEmpty() || !loading) -> row = 0
                action == "a" -> nav[navCol].second()
            }
            action == "up" -> {
                row -= 1
                keepInView()
            }
            action == "down" -> {
                row = min(rows.size - 1, row + 1)
                keepInView()
            }
            step != null && rows.isNotEmpty() -> {
                val r = rows[row]
                cols[r.id] = (col() + step).coerceIn(0, r.items.size - 1)
                scrolled.remove(r.id)
            }
            action == "a" && focused() != null -> app.push(TitleScreen(app, focused()!!))
            action == "a" && rows.isEmpty() && !loading -> recover()
        }
    }

    override fun dragStep(across: Boolean) = if (rows.isEmpty()) 0f else if (across) cardPitch else rowPitch

    override fun onDragStart(x: Float, y: Float) {
        dragRow = shownRows.firstOrNull { it.second.contains(x, y) }?.first ?: max(row, 0)
    }

    /** Across, the row under the finger moves a card at a time; down the page, a row at a time. */
    override fun onDrag(across: Boolean, forward: Boolean) {
        // Down the page a finger stops at the first row: the bar above is for taps.
        if (!across) {
            if (forward) onAction("down") else if (row > 0) onAction("up")
            return
        }
        if (rows.isEmpty()) return
        val ri = dragRow.coerceIn(0, rows.size - 1)
        val r = rows[ri]
        scrolled[r.id] = (firstCard(ri, visibleCards) + if (forward) 1 else -1).coerceIn(0, max(0, r.items.size - visibleCards))
        if (ri == row) keepInView()
    }

    override fun draw(c: Canvas) {
        shownRows.clear()
        // Stack the artwork above the rows only if a whole card fits below the title.
        val bottom = app.w * 9 / 16
        val stackedRowsTop = bottom - 24 + 214
        val narrow = app.narrow && app.h >= app.w && app.h >= stackedRowsTop + 36 + 180
        val m = app.margin
        val item = shown()
        val meta = item.obj("meta")
        // Where the focused title's lines start, where the rows start, and the cards' height.
        val infoTop: Float
        val rowsTop: Float
        val cardH: Float
        if (narrow) {
            // Held upright: the picture across the top, the title under it, the rows below.
            if (app.backdrop(c, meta, RectF(0f, 0f, app.w, bottom))) app.fadeBackdrop(c, 0f, bottom, side = false)
            app.fadeTop(c)
            infoTop = bottom - 24
            rowsTop = stackedRowsTop
            cardH = 180f
        } else {
            // The focused title, large, with its picture behind the right side.
            if (app.backdrop(c, meta, RectF(app.w - 860f, 0f, app.w, 400f))) app.fadeBackdrop(c, app.w - 860f, 400f)
            infoTop = if (app.touch && app.narrow) 142f else 104f
            rowsTop = (app.h - 330f).coerceIn(236f, 390f)
            cardH = min(POSTER_H, app.h - rowsTop - 60).coerceAtLeast(120f)
        }
        app.header(c)
        drawNav(c, app.narrow)
        if (item != null) {
            val title = pick(meta.str("title"), item.str("title")) ?: ""
            val facts = mutableListOf(pick(meta.str("year"), item.str("year")) ?: "")
            facts.add(if (item.str("kind") == "tv") "Series" else "Film")
            meta.arr("genres")?.let { g -> for (i in 0 until min(3, g.length())) facts.add(g.optString(i)) }
            meta.num("rating")?.takeIf { it > 0 }?.let { facts.add("★ ${meta.str("rating")}") }
            val factLine = facts.filter { it.isNotEmpty() }.joinToString("  ·  ")
            var line = "${item.int("seeders") ?: 0} seeders"
            pick(item.obj("best").obj("quality").str("label"))?.let { line = "$it  ·  $line" }
            if (narrow) {
                val width = app.w - 2 * m
                app.text(c, app.fonts.fit(title, 32, width, true), m, infoTop, 32, TEXT, bold = true)
                app.text(c, app.fonts.fit(factLine, 18, width), m, infoTop + 46, 18, MUTED)
                app.text(c, app.fonts.fit(line, 18, width), m, infoTop + 72, 18, GREEN)
                for ((i, t) in app.fonts.wrap(meta.str("overview"), 19, width, 3).withIndex()) app.text(c, t, m, infoTop + 104 + i * 26, 19, TEXT)
            } else {
                val width = min(640f, app.w - 2 * m)
                val size = if (app.touch && app.narrow) 28 else 40
                app.text(c, app.fonts.fit(title, size, width, true), m, infoTop, size, TEXT, bold = true)
                app.text(c, if (app.narrow) app.fonts.fit(factLine, 20, width) else factLine, m, max(160f, infoTop + 36), 20, MUTED)
                app.text(c, line, m, max(192f, infoTop + 62), 20, GREEN)
                val lines = ((rowsTop - 30 - 236) / 28).toInt().coerceIn(0, 4)
                for ((i, t) in app.fonts.wrap(meta.str("overview"), 20, 600f, lines).withIndex()) app.text(c, t, m, 236f + i * 28, 20, TEXT)
            }
        }
        val problem = error
        val messageTop = rowsTop + 80
        if (loading && rows.isEmpty()) {
            app.spinner(c, app.w / 2, messageTop + 50)
            app.text(c, "Finding what the swarm has…", app.w / 2, messageTop + 90, 20, MUTED, center = true)
        } else if (!problem.isNullOrEmpty() && rows.isEmpty()) {
            for ((i, t) in app.fonts.wrap(problem, 20, min(900f, app.w - 2 * m), 3).withIndex()) app.text(c, t, m, messageTop + i * 28, 20, YELLOW)
            val action = if (needsSettings) "open Search settings" else "try again"
            app.text(c, if (app.touch) "Tap to $action." else "Press $OK to $action.", m, messageTop + 90, 20, MUTED)
            app.target(RectF(m, messageTop - 10, app.w - m, messageTop + 130)) { if (!loading && rows.isEmpty()) recover() }
        } else if (!problem.isNullOrEmpty()) {
            app.text(c, app.fonts.fit(problem, 16, app.w - 2 * m), m, if (narrow) infoTop + 186 else rowsTop - 34, 16, YELLOW)
        }
        // The focused row, then as many of the next as the frame holds (on a TV, the top of one more).
        cardPitch = cardH * 2 / 3 + CARD_GAP
        rowPitch = 36 + cardH + if (narrow) 20f else 18f
        var y = rowsTop
        var ri = max(row, 0)
        while (ri < rows.size && y < app.h) {
            drawRow(c, ri, y, cardH)
            y += rowPitch
            ri++
        }
        app.hints(c, listOf(OK to "Open", BACK to "Quit"), top = if (app.w < 1200) null else 36f)
    }

    /** Search, Continue watching and Settings: beside the name, or under it on a phone held upright. */
    private fun drawNav(c: Canvas, narrow: Boolean) {
        if (app.touch) {
            // Give the longer label its own space beside the logo on portrait phones.
            val layout = PhoneLayout(app.w, app.margin)
            val right = app.w - app.margin
            val resume = RectF(layout.continueLeft, 12f, right, 72f)
            app.rect(c, resume, SURFACE_2)
            app.text(c, nav.first().first, resume.centerX(), 30f, 20, TEXT, center = true)
            app.target(resume) { nav.first().second() }
            for (i in 1 until nav.size) {
                val entry = nav[i]
                val x = layout.navLeft(i - 1, nav.size - 1)
                val width = layout.navWidth(nav.size - 1)
                val box = RectF(x, layout.navTop, x + width, layout.navTop + 60)
                app.rect(c, box, SURFACE_2)
                app.text(c, app.fonts.fit(entry.first, 20, width - 8), box.centerX(), box.top + 18, 20, TEXT, center = true)
                app.target(box) { entry.second() }
            }
            return
        }
        var x = if (narrow) app.margin + 14 else app.margin + 220
        val y = if (narrow) 76f else 33f
        for ((i, entry) in nav.withIndex()) {
            // Only the keys' focus lights a pill; a tap opens it and leaves the focus where it was.
            val on = row < 0 && i == navCol && !app.touch
            val label = if (i == 0 && app.w < 640) "Continue" else entry.first
            val size = if (app.w < 640) 16 else 20
            val width = app.fonts.width(label, size, on)
            val pill = RectF(x - 14, y - 7, x + width + 14, y + 29)
            if (on) app.rect(c, pill, TEXT)
            app.text(c, label, x, y, size, if (on) BLACK else MUTED, bold = on)
            app.target(pill) { entry.second() }
            x += width + if (app.w < 640) 28 else if (app.w < 1100) 30 else 44
        }
    }

    private fun drawRow(c: Canvas, ri: Int, y: Float, cardH: Float) {
        val m = app.margin
        val r = rows[ri]
        val cardW = cardH * 2 / 3
        app.text(c, r.title, m, y, 22, TEXT, bold = true)
        val col = col(ri)
        val visible = max(1, ((app.w - m) / (cardW + CARD_GAP)).toInt())
        visibleCards = visible
        var first = firstCard(ri, visible)
        if (ri == row && r.id in scrolled) {
            // A resize or refresh may have put the focused title outside the swiped window.
            first = first.coerceIn(col - visible + 1, col)
            scrolled[r.id] = first
        }
        var x = m
        for (ci in first until min(r.items.size, first + visible + 1)) {
            val item = r.items[ci]
            val rect = RectF(x, y + 36, x + cardW, y + 36 + cardH)
            val meta = item.obj("meta")
            if (!app.picture(c, pick(meta.str("poster"), meta.str("image")), rect)) {
                app.rect(c, rect, SURFACE_2)
                val lines = app.fonts.wrap(pick(meta.str("title"), item.str("title")), 17, cardW - 20, min(5, ((cardH - 28) / 22).toInt()), true)
                for ((i, t) in lines.withIndex()) app.text(c, t, x + 10, y + 50 + i * 22, 17, TEXT, bold = true)
            }
            if (ri == row && ci == col) app.focus(c, rect)
            app.target(rect) {
                // A refresh between draw and tap must never open the replacement at this index.
                if (rows.getOrNull(ri) === r) {
                    row = ri
                    cols[r.id] = ci
                    onAction("a")
                }
            }
            x += cardW + CARD_GAP
        }
        shownRows.add(ri to RectF(0f, y, app.w, y + 36 + cardH))
    }
}

private class FilterScreen(app: TvShell) : ListScreen(app) {
    override val crumb = "Browse filters"
    private val filters = JSONObject()
    private val kinds = linkedMapOf("All titles" to "", "Films" to "movie", "Series" to "tv")
    private val genres = linkedMapOf("All genres" to "")
    private val years = linkedMapOf("All years" to "")
    private var category = "All titles"
    private var genre = "All genres"
    private var year = "All years"

    override fun enter() {
        loading = true
        call("tvFilters", emptyList(), { value ->
            loading = false
            val options = value as? JSONObject
            options.arr("categories")?.let { list ->
                for (i in 0 until list.length()) {
                    val pair = list.optJSONArray(i) ?: continue
                    kinds[pair.getString(1)] = pair.getInt(0).toString()
                }
            }
            options.arr("genres")?.let { list ->
                for (i in 0 until list.length()) genres[list.getString(i)] = list.getString(i)
            }
            val now = java.util.Calendar.getInstance().get(java.util.Calendar.YEAR)
            for (y in now + 1 downTo (options.int("firstYear") ?: 1888)) years[y.toString()] = y.toString()
            build()
        }, { loading = false; message = it.message; app.redraw() })
    }

    private fun choose(label: String, choices: Map<String, String>, selected: String, set: (String) -> Unit) {
        entries.add(Entry(label, selected, null) {
            app.push(object : ListScreen(app) {
                override val crumb = label
                init {
                    for (choice in choices.keys) {
                        if (selected == choice) focus = entries.size
                        entries.add(Entry(choice, if (choice == selected) "Selected" else "", null) {
                            set(choice)
                            app.pop()
                            build()
                        })
                    }
                }
            })
        })
    }

    private fun build() {
        entries.clear()
        choose("Category", kinds, category) { category = it }
        choose("Genre", genres, genre) { genre = it }
        choose("Release year", years, year) { year = it }
        entries.add(Entry("Show titles", "Most seeded first", "ok") {
            val kind = kinds[category] ?: ""
            val index = kind.toIntOrNull()
            filters.put("year", years[year]).put("genre", genres[genre])
                .put("kind", if (index == null) kind else "").put("category", index ?: 0)
            app.push(ResultsScreen(app, JSONObject(filters.toString())))
        })
        app.redraw()
    }
}

private class ResultsScreen(app: TvShell, private val request: JSONObject) : ListScreen(app) {
    override val crumb = "Filtered titles"
    override val empty = "No matching titles."
    private val id = java.util.UUID.randomUUID().toString()
    private var page = 0

    override fun leave() {
        app.call("browseCatalogue", listOf(JSONObject().put("cancel", id)))
    }

    private val seen = HashSet<String>()

    override fun enter() {
        if (loading) return
        loading = true
        message = null
        request.put("id", id).put("page", page).put("prefetch", true)
        call("browseCatalogue", listOf(request), { value ->
            loading = false
            val result = value as? JSONObject
            for (item in result.arr("items").objects()) {
                val key = item.str("key") ?: continue
                if (!seen.add(key)) continue
                val title = item.obj("meta").str("title") ?: item.str("title") ?: key
                val label = listOfNotNull(item.str("year"), item.str("kind"), item.str("seeders")?.plus(" seeders")).joinToString(" · ")
                entries.add(Entry(title, label, null) { app.push(TitleScreen(app, item)) })
            }
            if (result.yes("partial")) {
                message = "Some results are missing. Retry this page."
            } else {
                page++
                request.put("cursor", result?.opt("cursor"))
            }
            if (result.yes("partial") || result.yes("hasMore")) {
                entries.add(Entry(if (result.yes("partial")) "Retry page" else "Load more", "", null) {
                    if (!loading) {
                        entries.removeAt(entries.lastIndex)
                        focus = max(0, entries.size - 1)
                        enter()
                    }
                })
            }
            app.redraw()
        }, {
            loading = false
            message = it.message
            entries.add(Entry("Retry", "", null) { entries.removeAt(entries.lastIndex); enter() })
            app.redraw()
        })
    }
}

private fun TvScreen.changeSetting(section: String, key: String, value: Any) {
    val patch = JSONObject().put(section, JSONObject().put(key, value))
    call("updateSettings", listOf(patch), { app.gotSettingsUpdate(it as? JSONObject) }, {
        android.widget.Toast.makeText(app.context, it.message, android.widget.Toast.LENGTH_LONG).show()
    })
}

private fun TvScreen.offerVideo(req: JSONObject, title: String, copies: List<JSONObject>) {
    if (req.yes("offlineOnly")) return app.push(PlayerScreen(app, req, title, "Offline"))
    app.push(object : ListScreen(app) {
        override val crumb = title
        init {
            entries.add(Entry("Play", "Stream this copy", null) {
                if (!loading) app.push(PlayerScreen(app, req, title, "", copies))
            })
            entries.add(Entry("Download", "Save for offline playback", null) {
                if (!loading) {
                    loading = true
                    call("downloadOffline", listOf(withoutNulls(req).put("title", title)), {
                        loading = false
                        app.pop()
                        app.push(DownloadsScreen(app))
                    }, {
                        loading = false
                        message = it.message
                        app.redraw()
                    })
                }
            })
        }
    })
}

private class SearchOptionsScreen(app: TvShell) : ListScreen(app, settingsList = true) {
    override val crumb = "Search"
    private var options: JSONObject? = null
    override fun enter() {
        message = "Enabled providers receive search terms and your IP address. Language filtering keeps unknown audio."
        entries.clear()
        call("tvSearchOptions", emptyList(), { options = it as? JSONObject; build() }, {
            message = it.message
            entries.add(Entry("Retry", "Load Search settings again", null) { enter() })
            app.redraw()
        })
    }

    override fun onEvent(name: String, payload: Any?) {
        if (name == "settings-changed") build()
    }

    private fun build() {
        val search = app.settings.obj("search")
        val languages = options.arr("languages") ?: return
        val choices = linkedMapOf("" to "Any language")
        for (i in 0 until languages.length()) {
            val pair = languages.getJSONArray(i)
            choices[pair.getString(0)] = pair.getString(1)
        }
        entries.clear()
        val enabled = app.settings.obj("browse")?.opt("enabled") != false
        entries.add(Entry("Browse", "Show titles from your selected indexes on the home screen.", null, if (enabled) "On" else "Off") {
            changeSetting("browse", "enabled", !enabled)
        })
        val selected = search.str("audioLanguage") ?: ""
        entries.add(Entry(if (app.touch) "Audio language" else "Preferred audio language", "Choose which audio languages to include in Search.", null, choices[selected] ?: selected, submenu = true) {
            app.push(object : ListScreen(app, settingsList = true) {
                override val crumb = "Preferred audio language"
                init {
                    for ((code, name) in choices) {
                        if (code == selected) focus = entries.size
                        entries.add(Entry(name, if (code == selected) "Selected" else "", null) {
                            app.pop()
                            this@SearchOptionsScreen.changeSetting("search", "audioLanguage", code)
                        })
                    }
                }
            })
        })
        for (provider in options.arr("providers").objects()) {
            val key = provider.str("key") ?: continue
            val enabled = search.yes(key)
            val label = provider.str("name") ?: key
            entries.add(Entry(label, provider.str("location") ?: "", null, if (enabled) "On" else "Off") { changeSetting("search", key, !enabled) })
        }
        app.redraw()
    }
}

private fun TvScreen.editSetting(title: String, value: String, hint: String, numeric: Boolean, confirm: String = "Save", save: (String) -> Boolean) {
    val density = app.resources.displayMetrics.density
    val space = (20 * density).toInt()
    val field = EditText(app.context).apply {
        setSingleLine()
        setPadding(space, space / 2, space, space / 2)
        background = GradientDrawable().apply {
            cornerRadius = 10 * density
            setColor(BG)
            setStroke(max(2, (2 * density).toInt()), ACCENT)
        }
        inputType = if (numeric) InputType.TYPE_CLASS_NUMBER else InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD
        setText(value)
        selectAll()
        this.hint = hint
        setTextColor(TEXT)
        setHintTextColor(MUTED)
    }
    val dialog = AlertDialog.Builder(app.context, android.R.style.Theme_Material_Dialog_Alert)
        .setTitle(title)
        .setMessage(hint)
        .setView(android.widget.FrameLayout(app.context).apply {
            setPadding(space, space / 2, space, 0)
            addView(field)
        })
        .setNegativeButton("Cancel", null)
        .setPositiveButton(confirm, null)
        .create()
    dialog.show()
    dialog.window?.setBackgroundDrawable(GradientDrawable().apply {
        setColor(SURFACE)
        cornerRadius = 16 * density
    })
    for (id in listOf(AlertDialog.BUTTON_NEGATIVE, AlertDialog.BUTTON_POSITIVE)) {
        dialog.getButton(id).apply {
            isAllCaps = false
            setTextColor(TEXT)
            background = android.graphics.drawable.StateListDrawable().apply {
                for (state in listOf(intArrayOf(android.R.attr.state_focused), intArrayOf(android.R.attr.state_pressed), intArrayOf())) {
                    addState(state, GradientDrawable().apply {
                        setColor(if (state.isEmpty()) SURFACE_2 else ACCENT)
                        cornerRadius = 8 * density
                    })
                }
            }
        }
    }
    dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
        if (save(field.text.toString().trim())) {
            dialog.dismiss()
            enter()
        } else {
            field.error = hint
        }
    }
}

private class SyncScreen(app: TvShell) : ListScreen(app, settingsList = true) {
    override val crumb = "Continue watching sync"
    private var port = 0
    private var peer = ""

    override fun enter() = call("watchSyncStatus", emptyList(), ::build, ::failed)

    override fun onEvent(name: String, payload: Any?) {
        if (name == "watch-sync-status") build(payload)
    }

    private fun failed(error: TvEngine.Failure) {
        loading = false
        message = error.message
        app.redraw()
    }

    private fun build(value: Any?) {
        val status = value as? JSONObject ?: return
        val codes = status.obj("invite").arr("codes")
        val paired = status.yes("paired")
        loading = false
        message = status.str("issue")
        entries.clear()
        if (codes != null) {
            message = "In Torflix on your computer, enter one of these codes in Settings. Expires in five minutes."
            for (i in 0 until codes.length()) entries.add(Entry(codes.getString(i), "", null) {})
        }
        if (paired || codes != null) {
            if (!app.hasLanAccess()) {
                entries.add(Entry("Allow local network", "Restore access to the paired computer.", null) {
                    app.withLanAccess(this) { enter() }
                })
            }
            val mode = if (status.yes("routed")) "Trusted subnets" else "Same subnet"
            val address = status.optString("peer").takeUnless { status.isNull("peer") } ?: ""
            entries.add(Entry("$mode · TCP ${status.optInt("port")}", address, null) {})
            val state = if (!paired) "Stop showing this code" else if (status.yes("online")) "Connected" else "Waiting for the other device"
            entries.add(Entry(if (paired) "Disconnect" else "Cancel pairing", state, null) {
                call("watchSyncDisconnect", emptyList(), ::build, ::failed)
            })
        } else {
            fun invite(title: String, detail: String, routed: Boolean) {
                entries.add(Entry(title, detail, null) {
                    if (!loading) app.withLanAccess(this) {
                        loading = true
                        val allowed = peer.takeIf { routed && it.isNotBlank() }
                        call("watchSyncInvite", listOf(routed, port, allowed), ::build, ::failed)
                    }
                })
            }
            invite("Pair with computer", "Share titles and watch progress on the same subnet.", false)
            invite("Pair across trusted subnets", "Enable on both devices. Allow the computer to reach this TV on the sync port.", true)
            val selected = if (port == 0) "" else port.toString()
            entries.add(Entry("TCP port", "Keep the same port while paired. Only allow connections from your private network.", null, selected.ifEmpty { "Automatic" }) {
                editSetting("Sync port", selected, "1024–65535 or blank for automatic", true) { text ->
                    val number = if (text.isBlank()) 0 else text.toIntOrNull() ?: return@editSetting false
                    if (number != 0 && number !in 1024..65535) return@editSetting false
                    port = number
                    true
                }
            })
            entries.add(Entry("Allowed computer", "For trusted subnets only. Leave blank to remember the first authenticated computer.", null, peer.ifEmpty { "First to pair" }) {
                editSetting("Computer IPv4 address", peer, "Private IPv4 address or blank", false) { text ->
                    if (!validWatchPeer(text)) return@editSetting false
                    peer = text
                    true
                }
            })
        }
        focus = min(focus, entries.lastIndex)
        app.redraw()
    }
}

private class RemoteScreen(app: TvShell) : ListScreen(app, settingsList = true) {
    override val crumb = "Phone remote"
    override fun enter() = call("phoneRemoteStatus", emptyList(), ::build, ::failed)

    override fun onEvent(name: String, payload: Any?) {
        if (name == "phone-remote-status") build(payload)
        if (name == "settings-changed") enter()
    }

    private fun failed(error: TvEngine.Failure) {
        message = error.message
        app.redraw()
    }

    private fun build(value: Any?) {
        val status = value as? JSONObject ?: return
        val enabled = app.settings.obj("network").yes("phoneRemote")
        message = status.str("error")
        entries.clear()
        entries.add(Entry("Phone remote",
            "Use only on trusted Wi-Fi. Commands and keys travel over plain HTTP.", null, if (enabled) "On" else "Off") {
            if (enabled) changeSetting("network", "phoneRemote", false)
            else app.withLanAccess(this) { changeSetting("network", "phoneRemote", true) }
        })
        if (enabled && !app.hasLanAccess()) {
            entries.add(Entry("Allow local network", "Restore access for paired phones.", null) {
                app.withLanAccess(this) { enter() }
            })
        } else if (status.yes("running")) {
            val code = status.obj("pairing").str("code")
            val urls = status.arr("urls")
            entries.add(Entry(if (code == null) "Pair a phone" else "Pairing code · $code",
                urls?.optString(0) ?: "Connect to Wi-Fi", null) {
                app.withLanAccess(this) { call("phoneRemotePair", emptyList(), ::build, ::failed) }
            })
        }
        for (remote in status.arr("remotes").objects()) {
            val id = remote.str("id") ?: continue
            fun date(key: String) = remote.num(key)?.let {
                java.text.DateFormat.getDateTimeInstance().format(java.util.Date(it.toLong()))
            } ?: "unknown"
            val detail = "Paired " + date("pairedAt") + " · Last used " + date("lastUsedAt")
            entries.add(Entry("Remote " + id.take(8), detail, null) {
                app.push(object : ListScreen(app) {
                    override val crumb = "Remote " + id.take(8)
                    init {
                        entries.add(Entry("Forget this remote", detail, "warn") {
                            app.pop()
                            this@RemoteScreen.call("phoneRemoteForget", listOf(id), ::build, ::failed)
                        })
                    }
                })
            })
        }
        focus = min(focus, entries.lastIndex)
        app.redraw()
    }
}

private class StorageScreen(app: TvShell) : ListScreen(app, settingsList = true) {
    override val crumb = "Download storage"
    private val context = app.context.applicationContext

    override fun enter() {
        val bridge = NodeBackend.bridge ?: return
        val active = DownloadVolumes.Target(bridge.volumeId, bridge.downloadDirectory)
        loading = true
        Thread {
            val snapshot = runCatching { JSONObject(DownloadVolumes.snapshot(context, active.id, active.directory)) }.getOrNull()
            val targets = runCatching { DownloadVolumes.cacheTargets(context, active) }.getOrNull()
            app.post {
                if (closed || bridge !== NodeBackend.bridge) return@post
                if (snapshot == null || targets == null) return@post failed()
                Rpc.storageCache(bridge, org.json.JSONArray().put(targets).put("")) { result ->
                    if (closed || bridge !== NodeBackend.bridge) return@storageCache
                    val volumes = (result as? JSONObject).arr("volumes").objects()
                    call("cacheUsage", emptyList(), { usage ->
                        loading = false
                        entries.clear()
                        for (drive in snapshot.arr("drives").objects()) {
                            val id = drive.str("id") ?: continue
                            val label = drive.str("label") ?: id
                            val directory = drive.str("directory") ?: continue
                            val current = id == active.id
                            val state = when {
                                current -> " · active"
                                id == snapshot.str("preferred") -> " · preferred"
                                else -> ""
                            }
                            val space = fmtSize(drive.num("used")) + " used · " + fmtSize(drive.num("free")) + " free"
                            entries.add(Entry(label + state, "$space · $directory", if (current) "ok" else null) {
                                if (!loading && drive.yes("writable")) {
                                    loading = true
                                    Thread {
                                        val ok = DownloadVolumes.select(context, id, active)
                                        app.post {
                                            if (!closed) {
                                                message = if (!ok) "Drive verification failed." else if (current) "Drive verified." else "Verified. Restart to use $label."
                                                enter()
                                            }
                                        }
                                    }.start()
                                }
                            })
                            val cache = if (current) usage as? JSONObject else volumes.firstOrNull {
                                it.str("id") == id && it.str("directory") == directory
                            }.obj("usage")
                            if (cache == null) continue
                            val size = fmtSize(cache.num("bytes"))
                            val canClear = cache.num("reclaimableBytes") ?: 0.0
                            entries.add(Entry("Torflix cache · $size", "Clear " + fmtSize(canClear) + " on " + label, null) {
                                if (canClear > 0 && !loading) confirm(label) {
                                    if (current) call("clearCache", emptyList(), { enter() }, { failed() })
                                    else clearOther(bridge, active, id, directory)
                                }
                            })
                        }
                        focus = min(focus, max(0, entries.size - 1))
                        app.redraw()
                    }, { failed() })
                }
            }
        }.start()
    }

    private fun failed() {
        loading = false
        message = "Could not verify storage. Check the drive and try again."
        app.redraw()
    }

    private fun confirm(label: String, clear: () -> Unit) {
        app.push(object : ListScreen(app) {
            override val crumb = label
            init {
                entries.add(Entry("Cancel", "Keep cached videos", null) { app.pop() })
                entries.add(Entry("Clear cache", "Remove eligible videos from $label", "warn") {
                    app.pop()
                    this@StorageScreen.loading = true
                    clear()
                })
            }
        })
    }

    /** Re-read the mount after confirmation. The engine checks its identity again before removal. */
    private fun clearOther(bridge: NodeBackend.Bridge, active: DownloadVolumes.Target, id: String, directory: String) {
        Thread {
            val targets = runCatching { DownloadVolumes.cacheTargets(context, active) }.getOrNull()
            app.post {
                if (closed || bridge !== NodeBackend.bridge) return@post
                if (targets.objects().none { it.str("id") == id && it.str("directory") == directory && it.yes("writable") }) return@post failed()
                Rpc.storageCache(bridge, org.json.JSONArray().put(targets).put(id)) { result ->
                    if (!closed && bridge === NodeBackend.bridge) {
                        if ((result as? JSONObject).obj("cleared") == null) failed() else enter()
                    }
                }
            }
        }.start()
    }
}

private class DownloadsScreen(app: TvShell) : ListScreen(app) {
    override val crumb = "Library · Downloads"
    override val empty = "No downloads."
    private val refresh = Runnable { enter() }
    private var revision = 0

    override fun enter() {
        app.removeCallbacks(refresh)
        val ticket = ++revision
        call("offlineItems", emptyList(), { value ->
            if (ticket != revision || app.stack.lastOrNull() !== this) return@call
            message = null
            entries.clear()
            val items = (value as? org.json.JSONArray).objects()
            for ((index, item) in items.withIndex()) {
                val progress = item.obj("progress")
                val ready = progress.str("state") == "complete"
                val title = item.str("title") ?: item.str("fileName") ?: "Video"
                val state = progress.str("state") ?: "Queued"
                val detail = if (ready) "Ready offline" else state + " · " + fmtSize(progress.num("downloaded"))
                entries.add(Entry(title, detail, if (ready) "ok" else null) {
                    app.push(object : ListScreen(app) {
                        override val crumb = title
                        init {
                            if (ready) entries.add(Entry("Play offline", title, "ok") {
                                if (!loading) app.push(PlayerScreen(app, withoutNulls(item).put("offlineOnly", true), title, "Offline"))
                            })
                            val rest = items.drop(index + 1).filter { it.obj("progress").str("state") == "complete" }
                            if (ready && rest.isNotEmpty()) entries.add(Entry("Play all from here", "Ready downloads in list order", null) {
                                if (!loading) app.push(PlayerScreen(app, withoutNulls(item).put("offlineOnly", true), title, "Offline", queue = rest))
                            })
                            entries.add(Entry("Remove download", title, "warn") {
                                if (!loading) {
                                    loading = true
                                    call("removeOffline", listOf(item.str("id")), { app.pop() }, {
                                        loading = false
                                        message = it.message
                                        app.redraw()
                                    })
                                }
                            })
                        }
                    })
                })
            }
            focus = focus.coerceAtMost(max(0, entries.size - 1))
            app.redraw()
            if (items.isNotEmpty()) app.postDelayed(refresh, 2000)
        }, {
            if (ticket != revision || app.stack.lastOrNull() !== this) return@call
            message = "Downloads unavailable. Retrying..."
            app.redraw()
            app.postDelayed(refresh, 5_000)
        })
    }

    override fun resume() = enter()
    override fun cover() { app.removeCallbacks(refresh) }
    override fun leave() = cover()
}

private fun episodeIdentity(req: JSONObject, season: Int, episode: Int, title: String? = req.str("title")) =
    JSONObject().put("series", title).put("seriesKey", req.opt("key")).put("tvmazeId", req.opt("tvmazeId"))
        .put("year", req.opt("year")).put("season", season).put("episode", episode)

/** A film or series: its picture, facts and overview; Play, Episodes and other copies. */
class TitleScreen(app: TvShell, private val item: JSONObject) : TvScreen(app) {
    private val req = JSONObject()
        .put("key", item.opt("key"))
        .put("kind", item.str("kind") ?: "movie")
        .put("title", item.opt("title"))
        .put("tvmazeId", item.opt("tvmazeId"))
        .put("year", item.opt("year") ?: JSONObject.NULL)
    private var page: JSONObject? = null
    private var error: String? = null
    private val buttons = ArrayList<Pair<String, () -> Unit>>()
    private var focus = 0
    private var warm = false

    override fun enter() {
        call("titlePage", listOf(req), { value ->
            gotPage(value)
            if (app.settings.obj("browse").yes("fetchInfo")) {
                call("titleInfo", listOf(req), details@{ update ->
                    val details = update as? JSONObject ?: return@details
                    details.obj("info")?.let { page?.put("info", it) }
                    details.arr("episodes")?.let { page?.put("episodes", it) }
                    gotPage(page)
                })
            }
            if (page.arr("torrents").objects().isEmpty()) {
                call("titleCopies", listOf(req), details@{ update ->
                    val copies = update as? JSONObject ?: return@details
                    page?.put("torrents", copies.arr("torrents"))?.put("best", copies.obj("best"))
                    gotPage(page)
                })
            }
        }, ::failed)
    }

    // Back from playing: the resume point and watched state have changed.
    override fun resume() = call("titlePage", listOf(req), { value ->
        page?.put("progress", (value as? JSONObject).obj("progress"))
        gotPage(page ?: value)
    })

    override fun leave() {
        if (warm) app.call("coolDownTitle", listOf(req.opt("key")))
    }

    private fun failed(e: TvEngine.Failure) {
        error = e.message
        app.redraw()
    }

    private fun gotPage(value: Any?) {
        val p = value as? JSONObject ?: return
        page = p
        buttons.clear()
        val progress = p.obj("progress")
        val resume = progress.obj("resume") ?: progress.obj("last")
        val synced = item.num("syncedPosition")
        if (synced != null && synced > 0 && item.str("kind") == "tv") {
            val season = item.int("season")
            val episode = item.int("episode")
            if (season != null && episode != null) buttons.add(("Resume S$season E$episode · " + fmtTime(synced)) to {
                call("titleEpisode", listOf(req, season, episode), { value ->
                    val spec = value as? JSONObject
                    if (spec == null) android.widget.Toast.makeText(app.context, "No matching episode found.", android.widget.Toast.LENGTH_SHORT).show()
                    else {
                        spec.put("episode", episodeIdentity(req, season, episode))
                        item.remove("syncedPosition")
                        app.push(PlayerScreen(app, spec.put("positionSecs", synced), titleText(), "S$season E$episode", p.arr("torrents").objects()))
                    }
                }, ::failed)
            })
        }
        val copy = pickCopy(p)
        if (resume != null && !resume.str("source").isNullOrEmpty() && (resume.num("resumeSecs") ?: 0.0) > 0) {
            var label = "Resume ${fmtTime(resume.num("positionSecs"))}"
            if (episodeLabel(resume).isNotEmpty()) label += " · " + episodeLabel(resume)
            buttons.add(label to { playRequest(resume, resume.str("title")) })
        }
        if (copy != null && synced != null && synced > 0 && item.str("kind") == "movie") {
            buttons.add(("Resume " + fmtTime(synced)) to {
                val spec = JSONObject().put("source", copy.opt("link")).put("infoHash", copy.opt("infoHash")).put("positionSecs", synced)
                item.remove("syncedPosition")
                app.push(PlayerScreen(app, spec, titleText(), copyLine(copy), p.arr("torrents").objects()))
            })
        }
        if (copy != null) {
            val episode = episodeLabel(copy)
            buttons.add((if (episode.isEmpty()) "Play" else "Play $episode") to { playCopy(copy) })
        }
        if (p.str("kind") == "tv" && (p.obj("info").arr("seasons")?.length() ?: 0) > 0) {
            buttons.add("Episodes" to { app.push(EpisodesScreen(app, req, p)) })
        }
        if ((p.arr("torrents")?.length() ?: 0) > 0) buttons.add("Copies & downloads" to { app.push(CopiesScreen(app, p)) })
        focus = min(focus, max(0, buttons.size - 1))
        // Get the copy ready while the viewer reads, as the other apps do (Settings → Playback).
        val warmUp = app.settings.obj("playback").yes("prebufferTitles")
        if (copy != null && !warm && warmUp) {
            warm = true
            val ask = JSONObject()
                .put("title", req)
                .put("link", copy.opt("link") ?: JSONObject.NULL)
                .put("infoHash", copy.opt("infoHash") ?: JSONObject.NULL)
                .put("pick", episodeOf(copy) ?: JSONObject.NULL)
            call("warmUpTitle", listOf(ask))
        }
        app.redraw()
    }

    private fun playCopy(copy: JSONObject) {
        val r = JSONObject().put("source", copy.opt("link")).put("infoHash", copy.opt("infoHash"))
        episodeOf(copy)?.let { r.put("pick", it) }
        app.push(PlayerScreen(app, r, titleText(), copyLine(copy), page.arr("torrents").objects()))
    }

    private fun playRequest(saved: JSONObject, name: String?) {
        val r = JSONObject().put("source", saved.opt("source")).put("infoHash", saved.opt("infoHash")).put("fileIndex", saved.opt("fileIndex"))
        r.put("positionSecs", saved.num("resumeSecs")).put("offlineOnly", saved.yes("offlineOnly"))
        app.push(PlayerScreen(app, r, titleText(), name ?: "", page.arr("torrents").objects()))
    }

    private fun titleText(): String = pick(page.obj("info").str("title"), item.str("title")) ?: ""

    override fun onAction(action: String) {
        when {
            action == "b" -> app.pop()
            action == "left" -> focus = max(0, focus - 1)
            action == "right" && buttons.isNotEmpty() -> focus = min(buttons.size - 1, focus + 1)
            action == "a" -> buttons.getOrNull(focus)?.second?.invoke()
        }
    }

    private fun facts(info: JSONObject?): String {
        val facts = mutableListOf(pick(info.str("year"), item.str("year")) ?: "")
        info.num("runtimeMins")?.takeIf { it > 0 }?.let { facts.add("${it.toInt()} min") }
        info.arr("genres")?.let { g -> for (i in 0 until min(3, g.length())) facts.add(g.optString(i)) }
        info.num("rating")?.takeIf { it > 0 }?.let { facts.add("★ ${info.str("rating")}") }
        pick(info.str("network"))?.let { facts.add(it) }
        return facts.filter { it.isNotEmpty() }.joinToString("  ·  ")
    }

    /** The copy that Play plays, and whether this device plays it. */
    private fun copyText(p: JSONObject): Pair<String, Int> {
        val copy = pickCopy(p) ?: return "No copy found on the swarm right now." to YELLOW
        val plays = TvDevice.plays(copy.obj("quality"))
        return copyLine(copy) + (if (plays) "" else app.mayNotPlay) to (if (plays) GREEN else YELLOW)
    }

    private fun cast(info: JSONObject?) = info.arr("cast").objects().take(5).mapNotNull { pick(it.str("name")) }.joinToString(", ")

    private fun drawButtons(c: Canvas, x: Float, y: Float): Float {
        val labels = buttons.map { it.first }
        return app.buttons(c, x, y, app.w - app.margin, labels, focus) { i ->
            if (buttons.getOrNull(i)?.first == labels[i]) {
                focus = i
                onAction("a")
            }
        }
    }

    override fun draw(c: Canvas) {
        val info = page.obj("info") ?: item.obj("meta")
        val full = app.full
        if (app.backdrop(c, info, full)) app.rect(c, full, VEIL)
        app.header(c, if (req.str("kind") == "tv") "Series" else "Film")
        if (app.touch && app.narrow && app.h < 840f) drawCompact(c, info)
        else if (app.narrow) drawUpright(c, info) else drawSideways(c, info)
    }

    /** Short phone windows need the full width for wrapped actions, even with two resume points. */
    private fun drawCompact(c: Canvas, info: JSONObject?) {
        val m = app.margin
        val width = app.w - 2 * m
        val rows = app.buttonRows(buttons.map { it.first }, m, app.w - m)
        val top = PhoneLayout.actionsTop(app.h, rows)
        app.text(c, app.fonts.fit(titleText(), 30, width, true), m, 88f, 30, TEXT, bold = true)
        val p = page
        if (p == null && error == null) app.spinner(c, m + 20, 162f)
        if (top >= 198) app.text(c, app.fonts.fit(facts(info), 18, width), m, 138f, 18, MUTED)
        val (line, color) = error?.let { it to YELLOW } ?: p?.let { copyText(it) } ?: return
        app.text(c, app.fonts.fit(line, 19, width), m, if (top >= 198) 166f else 124f, 19, color)
        val lines = ((top - 218) / 28).toInt().coerceAtLeast(0)
        for ((i, t) in app.fonts.wrap(pick(info.str("overview"), info.str("description")), 20, width, lines).withIndex()) {
            app.text(c, t, m, 208f + i * 28, 20, TEXT)
        }
        drawButtons(c, m, top)
    }

    /** The poster at the left, everything else beside it (the Pi's layout). */
    private fun drawSideways(c: Canvas, info: JSONObject?) {
        val m = app.margin
        val posterH = min(390f, app.h - 134)
        val poster = RectF(m, 110f, m + posterH * 2 / 3, 110 + posterH)
        val x = poster.right + 40
        val buttonsTop = if (app.touch) {
            val rows = app.buttonRows(buttons.map { it.first }, x, app.w - m)
            PhoneLayout.actionsTop(app.h, rows)
        } else min(520f, app.h - 52 - 76f)
        if (app.touch && buttonsTop < 246f) return drawCompact(c, info)
        if (!app.picture(c, pick(info.str("poster"), info.str("image")), poster)) app.rect(c, poster, SURFACE_2)
        val width = app.w - x - m
        app.text(c, app.fonts.fit(pick(info.str("title"), item.str("title")), 40, width, true), x, 110f, 40, TEXT, bold = true)
        app.text(c, app.fonts.fit(facts(info), 20, width), x, 166f, 20, MUTED)
        error?.let { app.text(c, it, x, 220f, 20, YELLOW) }
        val p = page
        if (p == null) {
            // Still loading, or it failed: there is no copy to show yet.
            if (error == null) app.spinner(c, x + 20, 240f)
            app.hints(c, listOf(BACK to "Back"))
            return
        }
        val (line, color) = copyText(p)
        app.text(c, app.fonts.fit(line, 20, width), x, 200f, 20, color)
        val lines = ((buttonsTop - 20 - 246) / 30).toInt().coerceIn(0, 7)
        for ((i, t) in app.fonts.wrap(pick(info.str("overview"), info.str("description")), 21, width, lines).withIndex()) {
            app.text(c, t, x, 246f + i * 30, 21, TEXT)
        }
        val bottom = drawButtons(c, x, buttonsTop)
        val cast = cast(info)
        if (cast.isNotEmpty() && bottom + 52 <= app.h - if (app.touch) 8f else 50f) {
            app.text(c, app.fonts.fit("With $cast", 18, width), x, bottom + 28, 18, DIM)
        }
        app.hints(c, listOf(OK to "Choose", BACK to "Back"))
    }

    /** A phone held upright: the poster with the title beside it, the rest below. */
    private fun drawUpright(c: Canvas, info: JSONObject?) {
        val m = app.margin
        val poster = RectF(m, 96f, m + 150, 321f)
        if (!app.picture(c, pick(info.str("poster"), info.str("image")), poster)) app.rect(c, poster, SURFACE_2)
        val x = poster.right + 20
        val beside = app.w - x - m
        var y = 96f
        for (t in app.fonts.wrap(pick(info.str("title"), item.str("title")), 28, beside, 3, bold = true)) {
            app.text(c, t, x, y, 28, TEXT, bold = true)
            y += 34
        }
        y += 6
        for (t in app.fonts.wrap(facts(info), 18, beside, 4)) {
            app.text(c, t, x, y, 18, MUTED)
            y += 24
        }
        y = max(y, poster.bottom) + 24
        val width = app.w - 2 * m
        error?.let { e ->
            for (t in app.fonts.wrap(e, 19, width, 3)) {
                app.text(c, t, m, y, 19, YELLOW)
                y += 26
            }
            y += 8
        }
        val p = page
        if (p == null) {
            if (error == null) app.spinner(c, m + 20, y + 20)
            app.hints(c, listOf(BACK to "Back"))
            return
        }
        val (line, color) = copyText(p)
        for (t in app.fonts.wrap(line, 19, width, 2)) {
            app.text(c, t, m, y, 19, color)
            y += 26
        }
        y += 12
        val cast = cast(info)
        val castLines = if (cast.isEmpty()) emptyList() else app.fonts.wrap("With $cast", 17, width, 2)
        // The overview takes the room the buttons and the cast leave.
        val below = 16 + app.buttonRows(buttons.map { it.first }, m, app.w - m) * 64 + 20 + castLines.size * 23 + 24
        val lines = ((app.h - y - below) / 29).toInt().coerceIn(0, 8)
        for (t in app.fonts.wrap(pick(info.str("overview"), info.str("description")), 20, width, lines)) {
            app.text(c, t, m, y, 20, TEXT)
            y += 29
        }
        y = drawButtons(c, m, y + 16) + 20
        for (t in castLines) {
            app.text(c, t, m, y, 17, DIM)
            y += 23
        }
        app.hints(c, listOf(OK to "Choose", BACK to "Back"))
    }
}

private val settingsIcons = linkedMapOf(
    "Playback" to "player",
    "Downloads & storage" to "download",
    "Search" to "search",
    "Connectivity" to "external",
    "About" to "info",
    "Find a setting" to "search",
)

// Keep the same 24-unit navigation paths as the desktop renderer in lib/dom.js.
private val settingsDrawables = mapOf(
    "player" to R.drawable.settings_player,
    "download" to R.drawable.settings_download,
    "search" to R.drawable.settings_search,
    "external" to R.drawable.settings_external,
    "info" to R.drawable.settings_info,
    "chevronRight" to R.drawable.settings_chevronright,
)

open class ListScreen(app: TvShell, private val settingsList: Boolean = false) : TvScreen(app) {
    class Entry(val title: String, val detail: String, val tone: String?, val value: String? = null,
                val submenu: Boolean = false, val cycle: String? = null, val progress: Float? = null, val onPick: () -> Unit)

    open val crumb = ""
    open val empty = "Nothing here yet."
    val entries = ArrayList<Entry>()
    private val viewport = ListViewport()
    var focus: Int
        get() = viewport.focus
        set(value) { viewport.focus = value }
    var loading = false
    var message: String? = null

    override fun onAction(action: String) {
        val step = mapOf("up" to -1, "down" to 1, "pageup" to -8, "pagedown" to 8)[action]
        when {
            action == "b" -> app.pop()
            step != null && entries.isNotEmpty() -> viewport.move(entries.size, step)
            action == "a" -> entries.getOrNull(focus)?.onPick?.invoke()
            else -> otherAction(action)
        }
    }

    open fun otherAction(action: String) {}

    override fun dragStep(across: Boolean) = when {
        across -> 0f
        settingsList && app.touch -> 98f
        else -> 60f
    }

    override fun onDrag(across: Boolean, forward: Boolean) {
        if (!across) viewport.drag(entries.size, forward)
    }

    override fun draw(c: Canvas) {
        app.header(c, crumb)
        drawList(c, app.margin, 100f, app.w - 2 * app.margin, app.h - 20)
        app.hints(c, listOf(OK to "Choose", BACK to "Back"))
    }

    private var previousFocus = -1
    private var focusTime = 0L
    private val surface by lazy { Paint(Paint.ANTI_ALIAS_FLAG) }

    private val icons by lazy {
        settingsDrawables.mapValues { app.context.getDrawable(it.value)?.mutate() }
    }

    private fun settingIcon(c: Canvas, name: String, x: Float, y: Float, colour: Int) {
        val icon = icons[name] ?: return
        icon.setTint(colour)
        icon.setBounds(x.toInt(), y.toInt(), x.toInt() + 24, y.toInt() + 24)
        icon.draw(c)
    }

    private fun panel(c: Canvas, box: RectF, colour: Int, radius: Float = 12f) {
        surface.color = colour
        c.drawRoundRect(box, radius, radius, surface)
    }

    /** With a remote there is always a selection. Touch screens keep the help beside its control. */
    private fun drawSettings(c: Canvas, x: Float, top: Float, width: Float, bottom: Float) {
        val now = SystemClock.uptimeMillis()
        if (previousFocus != focus) {
            focusTime = if (previousFocus < 0) 0L else now
            previousFocus = focus
        }
        val progress = if (android.os.Build.VERSION.SDK_INT >= 26 && !android.animation.ValueAnimator.areAnimatorsEnabled()) 1f
            else ((now - focusTime) / 130f).coerceIn(0f, 1f)
        if (progress < 1f) app.postInvalidateOnAnimation()
        val wide = !app.narrow && !app.touch
        val inset = if (wide) width * 0.36f else 0f
        val left = x + inset
        val right = x + width
        var y = top
        val step = if (wide) 68f else 98f
        val current = entries.getOrNull(focus)
        if (wide && current != null) {
            val space = inset - 44f
            panel(c, RectF(x, y + 6, x + 42, y + 11), ACCENT)
            app.text(c, "${focus + 1}  /  ${entries.size}", x + 56, y, 16, MUTED, true)
            var line = y + 36
            for (text in app.fonts.wrap(current.title, 32, space, 3, true)) {
                app.text(c, text, x, line, 32, TEXT, true)
                line += 40
            }
            line += 12
            for (text in app.fonts.wrap(current.detail, 20, space, 6)) {
                app.text(c, text, x, line, 20, MUTED)
                line += 28
            }
        }
        if (loading) app.spinner(c, left + 18, y + 18)
        val note = message ?: if (entries.isEmpty() && !loading) empty else null
        if (!note.isNullOrBlank()) {
            val offset = if (loading) 48f else 0f
            for (text in app.fonts.wrap(note, 18, right - left - offset, 3)) {
                app.text(c, text, left + offset, y, 18, MUTED)
                y += 25
            }
            y += 16
        } else if (loading) y += 48
        if (entries.isEmpty()) return
        val rows = ((bottom - y) / step).toInt()
        for (i in viewport.layout(entries.size, rows)) {
            val item = entries[i]
            val on = i == focus && !app.touch
            val box = RectF(left, y, right, y + step - 8)
            if (on) panel(c, box, ACCENT)
            panel(c, RectF(box).apply { inset(2f, 2f) }, if (on) Color.rgb(38 + (23 * progress).toInt(), 31, 34) else SURFACE_2, 10f)
            val detail = !wide && item.detail.isNotBlank()
            val mid = if (detail) y + 24 else box.centerY()
            val value = item.value
            var end = right - 20
            if (item.submenu) {
                settingIcon(c, "chevronRight", end - 24, mid - 12, if (on) TEXT else MUTED)
                end -= 34
            }
            if (value == "On" || value == "Off") {
                val enabled = value == "On"
                panel(c, RectF(end - 52, mid - 15, end, mid + 15), if (enabled) ACCENT else Color.DKGRAY, 15f)
                surface.color = if (enabled) TEXT else Color.LTGRAY
                c.drawCircle(end - if (enabled) 15 else 37, mid, 11f, surface)
                end -= 66
            } else if (value != null) {
                val label = app.fonts.fit(value, 17, box.width() * 0.43f, true)
                val size = app.fonts.width(label, 17, true) + 28
                panel(c, RectF(end - size, mid - 16, end, mid + 16), SURFACE_3, 16f)
                app.text(c, label, end - size / 2, mid - 10, 17, TEXT, true, true)
                end -= size + 14
            }
            val ink = when (item.tone) {
                "ok" -> GREEN
                "warn" -> YELLOW
                else -> TEXT
            }
            var start = left + 22
            val symbol = settingsIcons[item.title]
            if (symbol != null) {
                settingIcon(c, symbol, start, mid - 12, if (on) TEXT else MUTED)
                start += 38
            }
            app.text(c, app.fonts.fit(item.title, 21, end - start, true), start, mid - 13, 21, ink, true)
            if (detail) {
                for ((j, text) in app.fonts.wrap(item.detail, 16, box.width() - 44, 2).withIndex()) {
                    app.text(c, text, left + 22, y + 41 + j * 20, 16, MUTED)
                }
            }
            app.target(box) {
                if (viewport.tap(entries, i, item)) onAction("a")
            }
            y += step
        }
    }

    fun drawList(c: Canvas, x: Float, top: Float, width: Float, bottom: Float) {
        if (settingsList) return drawSettings(c, x, top, width, min(bottom, app.h - 48f))
        val rows = max(1, ((bottom - top - (if (message == null) 0 else 100)) / 60).toInt())
        var y = top
        if (loading) app.spinner(c, x + 20, y + 30)
        message?.let { m ->
            for ((i, t) in app.fonts.wrap(m, 20, width - 50, 3).withIndex()) app.text(c, t, x + (if (loading) 50 else 0), y + 18 + i * 28, 20, MUTED)
            y += 100
        }
        if (entries.isEmpty()) {
            if (!loading && message == null) {
                for ((i, t) in app.fonts.wrap(empty, 20, width, 4).withIndex()) app.text(c, t, x, y + 18 + i * 28, 20, MUTED)
            }
            return
        }
        for (i in viewport.layout(entries.size, rows)) {
            val e = entries[i]
            val rect = RectF(x, y, x + width, y + 54)
            val on = i == focus && !app.touch
            app.rect(c, rect, if (on) TEXT else SURFACE)
            app.text(c, app.fonts.fit(e.title, 21, width - 40, true), x + 20, y + 6, 21, if (on) BLACK else TEXT, bold = true)
            if (e.detail.isNotEmpty()) {
                val color = if (on) ON_FOCUS_DETAIL else when (e.tone) {
                    "ok" -> GREEN
                    "warn" -> YELLOW
                    else -> MUTED
                }
                app.text(c, app.fonts.fit(e.detail, 16, width - 40), x + 20, y + 32, 16, color)
            }
            e.progress?.let { fraction ->
                app.progressLine(c, x, rect.bottom - 3, width, fraction, on)
            }
            app.target(rect) {
                if (viewport.tap(entries, i, e)) onAction("a")
            }
            y += 60
        }
    }
}

class CopiesScreen(app: TvShell, page: JSONObject) : ListScreen(app) {
    override val crumb = "Copies on the swarm"

    init {
        val title = pick(page.obj("info").str("title"), page.str("title")) ?: ""
        for (t in page.arr("torrents").objects()) {
            val plays = TvDevice.plays(t.obj("quality"))
            val detail = copyLine(t) + if (plays) "" else app.mayNotPlay
            entries.add(Entry(t.str("title") ?: "", detail, if (plays) "ok" else "warn") {
                val r = JSONObject().put("source", t.opt("link")).put("infoHash", t.opt("infoHash"))
                episodeOf(t)?.let { r.put("pick", it) }
                offerVideo(r, t.str("title") ?: title, page.arr("torrents").objects())
            })
        }
    }
}

class EpisodesScreen(app: TvShell, private val req: JSONObject, private val page: JSONObject) : ListScreen(app) {
    override val crumb = "Episodes"
    private val seasons = page.obj("info").arr("seasons").objects().filter { it.int("number") != null }
    private var season = max(0, seasons.size - 1)
    private val selection = LatestSelection<Pair<Int, Int>>()
    private val watched = page.obj("progress").obj("episodes") ?: JSONObject()

    init {
        build()
    }

    private fun build() {
        entries.clear()
        val s = seasons.getOrNull(season) ?: return
        val number = s.getInt("number")
        val guide = page.arr("episodes").objects().filter { it.int("season") == number }
        val numbers = guide.mapNotNull { it.int("number") }.distinct().ifEmpty { (1..(s.int("episodeCount") ?: 0)).toList() }
        val today = java.text.SimpleDateFormat("yyyy-MM-dd", java.util.Locale.US).format(java.util.Date())
        val aired = guide.filter { it.int("number") != null && (it.str("airdate") ?: "") <= today }
        if (aired.isNotEmpty()) entries.add(Entry("Download season $number", aired.size.toString() + " episodes", null) {
            val seasonRequest = JSONObject().put("series", req).put("season", number).put("episodes", org.json.JSONArray(aired))
            app.push(object : ListScreen(app) {
                override val crumb = "Season $number"
                init {
                    entries.add(Entry("Download all aired episodes", "Press Back to cancel", null) {
                        if (!loading) {
                            loading = true
                            call("downloadOffline", listOf(JSONObject().put("seasonRequest", seasonRequest)), {
                                app.pop()
                                app.push(DownloadsScreen(app))
                            }, { loading = false; message = it.message; app.redraw() })
                        }
                    })
                }
            })
        })
        for (e in numbers) {
            val state = watched.opt("S${number}E$e") ?: watched.opt("$number:$e") ?: watched.opt("s${number}e$e")
            val seen = state == true || (state is JSONObject && (state.yes("watched") || state.yes("completed")))
            val seconds = (state as? JSONObject).num("resumeSecs") ?: 0.0
            val detail = when {
                seconds > 0 -> "Resume from " + fmtTime(seconds)
                seen -> "Watched"
                else -> ""
            }
            val name = guide.firstOrNull { it.int("number") == e }.str("name")
            entries.add(Entry("Episode $e" + (name?.let { " · $it" } ?: ""), detail, if (seen) "ok" else null) { find(number, e) })
        }
        focus = min(focus, max(0, entries.size - 1))
    }

    override fun cover() {
        selection.clear()
        loading = false
        message = null
    }

    private fun find(season: Int, episode: Int) {
        val ticket = selection.begin(season to episode) ?: return
        loading = true
        message = "Finding season $season, episode $episode on the swarm…"
        call("titleEpisode", listOf(req, season, episode), {
            if (selection.current(ticket)) {
                selection.clear()
                found(it, season, episode)
            }
        }, {
            if (selection.current(ticket)) {
                selection.clear()
                missing(it)
            }
        })
    }

    private fun found(value: Any?, season: Int, episode: Int) {
        loading = false
        message = null
        val v = value as? JSONObject
        if (v == null || v.str("source").isNullOrEmpty()) return missing(null)
        val r = JSONObject().put("source", v.opt("source")).put("infoHash", v.opt("infoHash")).put("fileIndex", v.opt("fileIndex")).put("pick", v.opt("pick"))
        val title = pick(page.obj("info").str("title"), req.str("title")) ?: ""
        r.put("offlineOnly", v.yes("offlineOnly"))
        r.put("episode", episodeIdentity(req, season, episode, title))
        offerVideo(r, "$title S$season E$episode", page.arr("torrents").objects())
    }

    private fun missing(error: TvEngine.Failure?) {
        loading = false
        message = error?.message ?: "No copy of that episode on the swarm right now."
        app.redraw()
    }

    override fun otherAction(action: String) {
        if ((action == "left" || action == "right") && seasons.isNotEmpty()) {
            val next = (season + if (action == "right") 1 else -1).coerceIn(0, seasons.size - 1)
            if (next == season) return
            selection.clear()
            loading = false
            season = next
            focus = 0
            message = null
            build()
        }
    }

    // A drag across turns to the next or the previous season.
    override fun dragStep(across: Boolean) = if (across) 160f else super.dragStep(false)

    override fun onDrag(across: Boolean, forward: Boolean) {
        if (across) otherAction(if (forward) "right" else "left") else super.onDrag(false, forward)
    }

    override fun draw(c: Canvas) {
        val m = app.margin
        app.header(c, "Episodes")
        seasons.getOrNull(season)?.let { s ->
            val name = s.str("name") ?: ""
            var label = "Season ${s.getInt("number")}"
            if (name.isNotEmpty() && !name.startsWith("Season")) label += "  ·  $name"
            val before = if (season > 0) "◀  " else "    "
            val after = if (season < seasons.size - 1) "  ▶" else ""
            app.text(c, app.fonts.fit(before + label + after, 24, app.w - 2 * m, true), m, 100f, 24, TEXT, bold = true)
            app.target(RectF(m, 92f, app.w / 2f, 140f)) { onAction("left") }
            app.target(RectF(app.w / 2f, 92f, app.w - m, 140f)) { onAction("right") }
        }
        drawList(c, m, 150f, app.w - 2 * m, app.h - 70)
        app.hints(c, listOf("◀▶" to "Season", OK to "Play", BACK to "Back"))
    }
}

class LibraryScreen(app: TvShell, private val continuing: Boolean = false) : ListScreen(app) {
    private var revision = 0
    override val crumb = if (continuing) "Continue watching" else "Library"
    override val empty = if (continuing) "Nothing to continue yet. Stop a film or episode partway through and it will appear here."
        else "Nothing watched yet. What you play shows up here, to pick up where you left off."

    override fun enter() {
        loading = true
        message = null
        val ticket = ++revision
        fun accept(value: Any?) {
            if (ticket == revision) got(value)
        }
        call("continueHistory", emptyList(), ::accept, {
            if (ticket == revision) call("libraryItems", emptyList(), ::accept, {
                if (ticket == revision) {
                    loading = false
                    message = "Library unavailable. Try again."
                    entries.clear()
                    entries.add(Entry("Retry", "Reload your library", null) { if (!loading) enter() })
                    entries.add(Entry("Downloads", "Open offline videos", null) { app.push(DownloadsScreen(app)) })
                    focus = 0
                    app.redraw()
                }
            })
        })
    }

    override fun resume() = enter()

    override fun onEvent(name: String, payload: Any?) {
        if (name == "watch-sync-history" && app.stack.lastOrNull() === this) enter()
    }

    private fun got(value: Any?) {
        loading = false
        entries.clear()
        val items = (value as? org.json.JSONArray).objects().sortedByDescending { it.num("updatedAtSecs") ?: 0.0 }
        if (!continuing) entries.add(Entry("Downloads", "Progress and ready offline videos", null) { app.push(DownloadsScreen(app)) })
        for (item in items) {
            val duration = item.num("durationSecs")?.takeIf { it > 0 }
            val done = item.yes("completed") && !item.yes("replaying")
            val position = item.num("positionSecs")
            if (continuing && !canContinue(position, duration, done)) continue
            val detail = when {
                continuing && duration == null -> "Resume at " + fmtTime(position)
                duration == null -> ""
                done -> "Watched"
                else -> "${fmtTime(item.num("positionSecs"))} of ${fmtTime(duration)}"
            }
            val title = pick(item.str("title"), item.str("torrentName")) ?: ""
            val episode = item.obj("episode") ?: item.obj("watchRelease")
            val series = pick(episode.str("series"), episode.str("title"))
            val label = episodeLabel(episode)
            val display = if (continuing && series != null && label.isNotEmpty()) "$series · $label" else title
            val progress = if (continuing && position != null && duration != null) (position / duration).toFloat() else null
            entries.add(Entry(display, detail, if (done) "ok" else null, progress = progress) {
                val r = JSONObject().put("source", item.opt("source")).put("infoHash", item.opt("infoHash")).put("fileIndex", item.opt("fileIndex"))
                val release = item.obj("watchRelease")
                val seconds = if (item.yes("completed") && !item.yes("replaying")) 0.0 else item.num("positionSecs")
                if (release != null && item.str("source").isNullOrEmpty()) {
                    val key = release.str("kind") + ":" + release.str("title") + ":" + release.str("year")
                    app.push(TitleScreen(app, withoutNulls(release).put("key", key).put("syncedPosition", seconds)))
                } else {
                    r.put("offlineOnly", item.yes("offlineOnly"))
                    fun playAt(position: Double?) {
                        if (continuing || release != null) r.put("positionSecs", position)
                        app.push(PlayerScreen(app, r, title, item.str("torrentName") ?: ""))
                    }
                    val peer = item.num("peerPositionSecs")
                    if (peer != null && peer >= 10 && (duration == null || peer <= duration - 10) &&
                        kotlin.math.abs(peer - (seconds ?: 0.0)) >= 10) {
                        app.push(object : ListScreen(app) {
                            override val crumb = title
                            init {
                                entries.add(Entry("Continue", fmtTime(seconds), null) { app.pop(); playAt(seconds) })
                                entries.add(Entry("Other device", fmtTime(peer), null) { app.pop(); playAt(peer) })
                            }
                        })
                    } else playAt(seconds)
                }
            })
        }
        focus = min(focus, max(0, entries.size - 1))
        app.redraw()
    }
}

/**
 * Type a title (with the on-screen keys and a remote, a keyboard, or on a phone its own keyboard);
 * results play directly.
 */
class SearchScreen(app: TvShell) : TvScreen(app) {
    private var query = ""
    private var zone = "keys"
    private var kx = 0
    private var ky = 0
    private var results: List<JSONObject> = emptyList()
    private val viewport = ListViewport()
    private val request = LatestSelection<String>()
    private var updates = SearchUpdates<JSONObject>()
    private val timeout = Runnable {
        if (!closed && searching) {
            app.call("cancelSearch", emptyList())
            stopSearch(if (results.isEmpty()) "No response. Check your connection and search again."
                else "Showing partial results. Search again to refresh.")
        }
    }
    private var status = "Type what you want to watch."
    private val searching get() = request.active

    override val textInput get() = true
    override val typedText get() = query

    override fun enter() = app.showKeyboard(query)

    override fun cover() = app.hideKeyboard()

    override fun leave() {
        app.removeCallbacks(timeout)
        if (searching) app.call("cancelSearch", emptyList())
        request.clear()
        app.hideKeyboard()
    }

    private fun run() {
        if (query.isBlank()) return
        // The results need the room the phone's keyboard takes.
        if (app.touch) app.hideKeyboard()
        val text = query.trim()
        val ticket = request.begin(text) ?: return
        updates = SearchUpdates()
        app.removeCallbacks(timeout)
        app.postDelayed(timeout, 45_000)
        results = emptyList()
        zone = "keys"
        viewport.move(0, 0)
        status = "Searching…"
        call("searchTorrents", listOf(text), { value ->
            if (!request.current(ticket)) return@call
            val id = (value as? Number)?.toInt()
                ?: return@call stopSearch("Search could not start. Try again.")
            updates.bind(id)?.let(::showProgress)
        }, { error ->
            if (request.current(ticket)) stopSearch(error.message ?: "Search failed. Try again.")
        })
    }

    private fun stopSearch(message: String) {
        app.removeCallbacks(timeout)
        request.clear()
        updates = SearchUpdates()
        status = message
        app.redraw()
    }

    override fun onEvent(name: String, payload: Any?) {
        val p = payload as? JSONObject ?: return
        if (!searching || name != "search-progress") return
        updates.receive(p.int("searchId") ?: return, p.obj("progress") ?: return)?.let(::showProgress)
    }

    private fun showProgress(progress: JSONObject) {
        results = progress.obj("response").arr("results").objects()
        if (progress.yes("done")) {
            val failure = progress.str("error")
            stopSearch(when {
                !failure.isNullOrEmpty() && results.isEmpty() -> failure
                results.isNotEmpty() -> "${results.size} results"
                else -> "Nothing found."
            })
            if (results.isNotEmpty() && zone == "keys") zone = "results"
        } else {
            status = "Searching… ${progress.int("completed") ?: 0} of ${progress.int("total") ?: 0} sources"
        }
        viewport.focus = min(viewport.focus, max(0, results.size - 1))
        app.redraw()
    }

    private fun keys(): List<List<String>> = KEYBOARD.map { row -> row.map { it.toString() } } + listOf(listOf("space", "delete", "search"))

    override fun onText(char: Char) {
        when {
            // The phone keyboard's Search key always searches; Enter on a keyboard plays a focused result.
            char == '\n' -> if (zone == "results" && !app.touch) onAction("a") else run()
            char == '\b' -> query = query.dropLast(1)
            !char.isISOControl() && query.length < 80 -> query += char
        }
    }

    override fun onTyped(text: String) {
        query = text.replace('\n', ' ').take(80)
    }

    override fun onAction(action: String) {
        val rows = keys()
        when {
            action == "b" -> app.pop()
            action == "y" -> query = query.dropLast(1)
            action == "start" -> run()
            zone == "keys" -> {
                when (action) {
                    "up" -> ky = max(0, ky - 1)
                    "down" -> ky = min(rows.size - 1, ky + 1)
                    "left" -> kx = max(0, kx - 1)
                    "right" -> if (kx >= rows[ky].size - 1 && results.isNotEmpty()) zone = "results" else kx = min(rows[ky].size - 1, kx + 1)
                    "a" -> when (val key = rows[ky][min(kx, rows[ky].size - 1)]) {
                        "space" -> query += " "
                        "delete" -> query = query.dropLast(1)
                        "search" -> run()
                        else -> query += key
                    }
                }
                kx = min(kx, rows[ky].size - 1)
            }
            else -> {
                val step = mapOf("up" to -1, "down" to 1, "pageup" to -6, "pagedown" to 6)[action]
                when {
                    action == "left" -> zone = "keys"
                    step != null -> viewport.move(results.size, step)
                    action == "a" -> results.getOrNull(viewport.focus)?.let(::play)
                }
            }
        }
    }

    private fun play(r: JSONObject) {
        val req = JSONObject().put("source", r.opt("link")).put("infoHash", r.opt("infoHash"))
        offerVideo(req, r.str("title") ?: "", results)
    }

    override fun dragStep(across: Boolean) = if (across || results.isEmpty()) 0f else 62f

    override fun onDrag(across: Boolean, forward: Boolean) {
        if (!across) viewport.drag(results.size, forward)
    }

    /** The caret, which blinks twice a second. */
    private fun caret(): String {
        val now = SystemClock.uptimeMillis()
        app.animate(500 - now % 500)
        return if (now / 500 % 2 == 0L) "|" else ""
    }

    override fun draw(c: Canvas) {
        app.header(c, "Search")
        if (app.touch) drawForTouch(c) else drawWithKeys(c)
        app.hints(c, listOf(OK to "Choose", BACK to "Back"))
    }

    /** The Pi's screen: the box and the on-screen keys at the left, results beside them (or below, on a narrow frame). */
    private fun drawWithKeys(c: Canvas) {
        val m = app.margin
        app.rect(c, RectF(m, 96f, m + 430, 152f), SURFACE_2)
        app.text(c, app.fonts.fit(query, 26, 380f) + caret(), m + 18, 108f, 26, TEXT)
        val rows = keys()
        for ((y, row) in rows.withIndex()) {
            var x = m
            for ((i, key) in row.withIndex()) {
                val wide = key.length > 1
                val kw = if (wide) 136f else 40f
                val rect = RectF(x, 176f + y * 54, x + kw, 222f + y * 54)
                val on = zone == "keys" && y == ky && i == kx
                app.rect(c, rect, if (on) TEXT else SURFACE_2)
                val size = if (wide) 20 else 22
                val ascent = app.fonts.paint(size, true).let { it.descent() - it.ascent() }
                app.text(c, key, rect.centerX(), rect.centerY() - ascent / 2, size, if (on) BLACK else TEXT, bold = true, center = true)
                app.target(rect) {
                    zone = "keys"
                    ky = y
                    kx = i
                    onAction("a")
                }
                x += kw + 7
            }
        }
        val narrow = app.narrow
        if (!narrow) app.text(c, "A keyboard works too: type, then Enter.", m, 470f, 17, DIM)
        val rx = if (narrow) m else m + 470
        val statusTop = if (narrow) 470f else 108f
        if (searching) app.spinner(c, rx + 18, statusTop + 12)
        app.text(c, app.fonts.fit(status, 20, app.w - rx - m - 46), rx + (if (searching) 46 else 0), statusTop, 20, MUTED)
        drawResults(c, rx, if (narrow) 512f else 150f)
    }

    /** A phone: the box across the top (a tap opens the phone's keyboard), the results under it. */
    private fun drawForTouch(c: Canvas) {
        val m = app.margin
        val layout = PhoneLayout(app.w, m)
        val box = RectF(m, 92f, layout.submitLeft - 12, 148f)
        val submit = RectF(layout.submitLeft, box.top, app.w - m, box.bottom)
        app.rect(c, submit, if (query.isBlank()) SURFACE_3 else ACCENT)
        app.text(c, "Search", submit.centerX(), 106f, 21, TEXT, bold = true, center = true)
        app.target(submit) { if (query.isBlank()) app.showKeyboard(query) else run() }
        app.rect(c, box, SURFACE_2)
        val typedWidth = app.text(c, app.fonts.fit(query, 24, box.width() - 40) + caret(), m + 18, 106f, 24, TEXT)
        if (query.isEmpty()) app.text(c, app.fonts.fit("Films, series, anything", 24, box.width() - 50), m + 18 + max(typedWidth, 10f), 106f, 24, DIM)
        app.target(box) { app.showKeyboard(query) }
        if (searching) app.spinner(c, m + 18, 174f)
        app.text(c, app.fonts.fit(status, 20, app.w - 2 * m - 46), m + (if (searching) 46 else 0), 162f, 20, MUTED)
        drawResults(c, m, 200f)
    }

    private fun drawResults(c: Canvas, rx: Float, top: Float) {
        val rows = max(1, ((app.h - top - if (app.touch) 12f else 74f) / 62).toInt())
        var y = top
        for (i in viewport.layout(results.size, rows)) {
            val r = results[i]
            val on = zone == "results" && i == viewport.focus && !app.touch
            val rect = RectF(rx, y, app.w - app.margin, y + 56)
            app.rect(c, rect, if (on) TEXT else SURFACE)
            val title = (if (r.yes("bestPick")) "★ " else "") + (r.str("title") ?: "")
            app.text(c, app.fonts.fit(title, 19, rect.width() - 30, true), rx + 14, y + 6, 19, if (on) BLACK else TEXT, bold = true)
            val plays = TvDevice.plays(r.obj("quality"))
            val detail = copyLine(r) + if (plays) "" else app.mayNotPlay
            app.text(c, app.fonts.fit(detail, 16, rect.width() - 30), rx + 14, y + 32, 16, if (on) ON_FOCUS_DETAIL else if (plays) GREEN else YELLOW)
            app.target(rect) {
                // Progress can reorder the list before the next frame is drawn.
                val current = results.getOrNull(i) ?: return@target
                if (current !== r && (r.str("infoHash") == null || current.str("infoHash") != r.str("infoHash"))) return@target
                zone = "results"
                viewport.focus = i
                play(current)
            }
            y += 62
        }
    }

    companion object {
        private val KEYBOARD = listOf("abcdefghi", "jklmnopqr", "stuvwxyz0", "123456789")
    }
}

class SettingsScreen(app: TvShell, private val group: String? = null) : ListScreen(app, settingsList = true) {
    override val crumb = group ?: "Settings"
    private var query = ""

    override fun onAction(action: String) {
        if (action == "b" && query.isNotEmpty()) {
            query = ""
            focus = 0
            build()
        } else super.onAction(action)
    }
    /** Whether the entries were last written for touch ("Tap to change") or for keys. */
    private var builtForTouch: Boolean? = null

    override fun enter() = build()

    private fun build() {
        builtForTouch = app.touch
        val s = app.settings
        val limit = s.obj("bandwidth").int("downloadLimitKib") ?: 0
        val cache = s.obj("storage").int("cacheLimitGb")
        val mb = limit / 1024.0
        val speed = if (limit == 0) "no limit" else (if (mb == floor(mb)) "${mb.toInt()}" else "$mb") + " MB/s"
        val change = if (app.touch) "Tap to change." else "Use left or right to change."
        entries.clear()
        if (group == null) {
            entries.add(Entry("Find a setting", query.ifEmpty { "Search by name or description." }, null, submenu = true) {
                editSetting("Find a setting", query, "Try subtitles, storage or sync", false, "Search") {
                    query = it
                    focus = 0
                    true
                }
            })
            if (query.isEmpty()) {
                fun section(title: String, detail: String, open: () -> Unit = { app.push(SettingsScreen(app, title)) }) {
                    entries.add(Entry(title, detail, null, submenu = true, onPick = open))
                }
                section("Playback", "Subtitles and Smart Playback")
                section("Downloads & storage", "Download speed, storage limits, drives and automatic clean-up")
                section("Search", "Browse, preferred audio language and search providers") { app.push(SearchOptionsScreen(app)) }
                section("Connectivity", "Phone remote and Continue watching sync")
                section("About", "Torflix ${BuildConfig.VERSION_NAME} for Android")
                message = null
                app.redraw()
                return
            }
        }
        var category = ""
        fun add(item: Entry) {
            if (group == category || (query.isNotEmpty() &&
                    "$category ${item.title} ${item.detail}".contains(query, ignoreCase = true))) entries.add(item)
        }
        category = "Downloads & storage"
        add(Entry("Download speed", "Limit bandwidth to keep playback smooth. $change", null, speed.replaceFirstChar { it.uppercase() }, cycle = "speed") { cycle("speed", 1) })
        add(Entry("Video storage limit", "Remove older cached videos when space runs low. $change", null, if (cache == null) "No limit" else "$cache GB", cycle = "cache") { cycle("cache", 1) })
        val subtitles = s.obj("playback").yes("subtitlesByDefault")
        category = "Playback"
        add(Entry("Subtitles", "Show subtitles by default when available. You can change tracks during playback.", null, if (subtitles) "On" else "Off", cycle = "subs") { cycle("subs", 1) })
        val auto = s.obj("playback")?.opt("autoplayNext") != false
        add(Entry("Autoplay next", "Start the next episode or queued download after a countdown.", null, if (auto) "On" else "Off") {
            changeSetting("playback", "autoplayNext", !auto)
        })
        val smart = s.obj("playback")?.opt("switchDeadCopies") != false
        add(Entry("Smart Playback", "Automatically try another copy if playback stalls. You can also switch copies manually.", null, if (smart) "On" else "Off") {
            changeSetting("playback", "switchDeadCopies", !smart)
        })
        category = "Search"
        add(Entry("Search", "Browse, preferred audio language and search providers", null, submenu = true) { app.push(SearchOptionsScreen(app)) })
        val permanent = s.obj("storage").str("offlineRetention") == "permanent"
        category = "Downloads & storage"
        add(Entry("Keep downloads", "Choose how long to keep new offline videos.", null, if (permanent) "Permanent" else "Temporary") {
            changeSetting("storage", "offlineRetention", if (permanent) "temporary" else "permanent")
        })
        val clean = s.obj("storage").yes("cleanWatchedOnLowSpace")
        add(Entry("Clear watched videos", "Free up space by removing eligible watched videos when storage runs low.", null, if (clean) "On" else "Off") {
            changeSetting("storage", "cleanWatchedOnLowSpace", !clean)
        })
        add(Entry("Download storage", "Check free space, change drive or clear cached videos.", null, submenu = true) {
            app.push(StorageScreen(app))
        })
        category = "Connectivity"
        add(Entry("Phone remote", "Pair and manage phones on trusted Wi-Fi.", null, submenu = true) { app.push(RemoteScreen(app)) })
        add(Entry("Continue watching sync", "Resume films and episodes on another device. Configure network access, TCP port and allowed computer.", null, submenu = true) { app.push(SyncScreen(app)) })
        category = "About"
        if (BuildConfig.SELF_UPDATE) {
            add(Entry("Check for updates", "Torflix ${BuildConfig.VERSION_NAME} for Android. Check GitHub for a newer release.", null) { app.checkForUpdates() })
        } else {
            add(Entry("App info", "Torflix ${BuildConfig.VERSION_NAME}. Your app store handles updates.", null) {
                val uri = android.net.Uri.fromParts("package", app.context.packageName, null)
                val intent = android.content.Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, uri)
                try {
                    app.context.startActivity(intent)
                } catch (_: android.content.ActivityNotFoundException) {
                    message = "App info is unavailable on this device."
                    app.redraw()
                }
            })
        }
        if (query.isNotEmpty()) message = if (entries.size == 1) "No matches. Try another search." else "Results for \"$query\""
        focus = focus.coerceIn(0, entries.lastIndex)
        app.redraw()
    }

    override fun otherAction(action: String) {
        if (action == "left" || action == "right") cycle(entries.getOrNull(focus)?.cycle, if (action == "right") 1 else -1)
    }

    private fun cycle(which: String?, step: Int) {
        val s = app.settings
        val patch = when (which) {
            "speed" -> {
                val now = s.obj("bandwidth").int("downloadLimitKib") ?: 0
                val i = SPEEDS.indexOf(now).takeIf { it >= 0 } ?: 2
                JSONObject().put("bandwidth", JSONObject().put("downloadLimitKib", SPEEDS[Math.floorMod(i + step, SPEEDS.size)]))
            }
            "cache" -> {
                val now = s.obj("storage").int("cacheLimitGb")
                val i = CACHES.indexOf(now).takeIf { it >= 0 } ?: 1
                JSONObject().put("storage", JSONObject().put("cacheLimitGb", CACHES[Math.floorMod(i + step, CACHES.size)] ?: JSONObject.NULL))
            }
            "subs" -> JSONObject().put("playback", JSONObject().put("subtitlesByDefault", !s.obj("playback").yes("subtitlesByDefault")))
            else -> return
        }
        call("updateSettings", listOf(patch), { app.gotSettingsUpdate(it as? JSONObject) }, { e ->
            message = e.message
            app.redraw()
        })
    }

    override fun onEvent(name: String, payload: Any?) {
        if (name == "settings-changed") build()
    }

    override fun draw(c: Canvas) {
        if (builtForTouch != app.touch) build()
        val m = app.margin
        val width = app.w - 2 * m
        app.header(c, crumb)
        drawList(c, m, 100f, width, app.h - 50)
        val action = if (entries.getOrNull(focus)?.cycle != null) "◀▶" to "Change" else OK to "Select"
        app.hints(c, listOf(action, BACK to if (query.isBlank()) "Back" else "Clear search"))
    }

    companion object {
        private val SPEEDS = listOf(0, 1024, 2048, 4096, 8192)
        private val CACHES = listOf(2, 4, 8, 16, 32, null)
    }
}

class QuitScreen(app: TvShell) : TvScreen(app) {
    override fun onAction(action: String) {
        when (action) {
            "a" -> app.quit()
            "b" -> app.pop()
        }
    }

    override fun draw(c: Canvas) {
        val full = app.full
        val cx = app.w / 2
        val cy = app.h / 2
        app.rect(c, full, VEIL)
        app.text(c, "Quit Torflix?", cx, cy - 60, 36, TEXT, bold = true, center = true)
        if (!app.touch) {
            app.text(c, "$OK to quit, $BACK to stay.", cx, cy, 22, MUTED, center = true)
            app.target(full) { onAction("a") }
            return
        }
        // A tap beside the buttons stays.
        app.target(full) { onAction("b") }
        val left = cx - (app.buttonWidth("Quit") + 16 + app.buttonWidth("Stay")) / 2
        app.buttons(c, left, cy - 4, app.w, listOf("Quit", "Stay"), -1) { i -> onAction(if (i == 0) "a" else "b") }
    }
}

internal class UpNextScreen(app: TvShell, private val current: JSONObject, private val queue: List<JSONObject>?) : ListScreen(app) {
    private val countdownSeconds = 8
    private var remaining = countdownSeconds
    private var auto = app.settings.obj("playback")?.opt("autoplayNext") != false
    override val crumb = "Up next"
    private val tick = object : Runnable {
        override fun run() {
            if (closed || app.stack.lastOrNull() !== this@UpNextScreen || !app.hasWindowFocus() || focus != 0) return cancelCountdown()
            if (--remaining == 0) entries.first().onPick() else {
                app.redraw()
                app.postDelayed(this, 1000)
            }
        }
    }

    override fun enter() {
        if (queue != null) return offer(withoutNulls(queue.first()).put("offlineOnly", true))
        loading = true
        message = "Checking for the next episode…"
        call("tvNextEpisode", listOf(current), { value ->
            if (app.stack.lastOrNull() === this) {
                if (value is JSONObject) offer(value) else app.pop()
            }
        }, {
            loading = false
            message = null
            entries.add(Entry("Try again", "Could not load the next episode", null) {
                entries.clear()
                enter()
            })
            app.redraw()
        })
    }

    private fun offer(next: JSONObject) {
        loading = false
        message = null
        val title = pick(next.str("title"), next.str("fileName")) ?: "Next video"
        entries.add(Entry("Play now", title, null) {
            if (!closed && app.stack.lastOrNull() === this) {
                app.pop()
                app.push(PlayerScreen(app, withoutNulls(next), title, "", queue = queue?.drop(1)))
            }
        })
        entries.add(Entry("Stop", "Return without playing", null) { app.pop() })
        if (auto) app.postDelayed(tick, 1000)
        app.redraw()
    }

    fun cancelCountdown() {
        auto = false
        app.removeCallbacks(tick)
        app.redraw()
    }

    override fun draw(c: Canvas) {
        if (entries.size != 2) return super.draw(c)
        app.header(c, crumb)
        val x = app.margin
        val width = app.w - 2 * x
        val labels = entries.map { it.title }
        val rows = app.buttonRows(labels, x, app.w - x)
        val y = max(90f, (app.h - 120f - 64f * rows) / 2)
        val size = if (app.narrow) 32 else 42
        app.text(c, app.fonts.fit(entries.first().detail, size, width, true), x, y, size, TEXT, bold = true)
        if (auto) {
            app.text(c, "Playing in ${remaining}s", x, y + 60, 20, MUTED)
            app.progressLine(c, x, y + 96, width, remaining.toFloat() / countdownSeconds)
        }
        app.buttons(c, x, y + 120, app.w - x, labels, focus) { i ->
            focus = i
            onAction("a")
        }
        app.hints(c, listOf(OK to "Choose", BACK to "Stop"))
    }

    override fun onAction(action: String) {
        cancelCountdown()
        super.onAction(when (action) {
            "left" -> "up"
            "right" -> "down"
            else -> action
        })
    }

    override fun cover() = cancelCountdown()
    override fun leave() = cancelCountdown()
}

/**
 * Starts the stream and plays it in the device's player (PlayerActivity), which opens at once
 * and takes the video when the stream is ready; this screen is what shows under it, and the error
 * if it could not play. Back on the player, or the video's end, brings the viewer back here, and
 * the stream stops.
 */
class PlayerScreen(app: TvShell, req: JSONObject, private val title: String, private val detail: String, private val copies: List<JSONObject> = emptyList(),
                   private val queue: List<JSONObject>? = null) : TvScreen(app) {
    private var ended = false
    private var req = withoutNulls(req)
    private var playId = ++lastPlayId
    private var previous: JSONObject? = null
    private val tried = linkedSetOf<String>()
    private var switching = false
    private var started = false
    private val smart get() = app.settings.obj("playback")?.opt("switchDeadCopies") != false
    private var info: JSONObject? = null
    private var error: String? = null
    private var stopped = false

    override fun enter() {
        app.preparePlayer(playId, title)
        // Not through `call`: a stream that starts after the viewer left is stopped at once.
        app.call("startStream", listOf(req), { value ->
            val v = value as? JSONObject
            when {
                closed || error != null -> v?.int("streamId")?.let { app.call("stopStream", listOf(it)) }
                v == null -> failed("This video would not start.")
                else -> gotStream(v)
            }
        }, { e -> if (!closed && error == null) failed(e.message ?: "This video would not start.") })
    }

    private fun outcome(state: String) {
        val id = req.remove("remoteId") ?: return
        Rpc.post("phoneRemoteAck", org.json.JSONArray().put(id).put(true).put(JSONObject().put("state", state)))
    }

    private fun failed(message: String) {
        outcome("failed")
        error = message
        stopPlayback()
        app.redraw()
    }

    private fun stopPlayback() {
        app.cancelPlayer(playId)
        val id = info.int("streamId") ?: return
        if (stopped || id < 0) return
        stopped = true
        app.call("stopStream", listOf(id))
        app.closePlayer(id)
    }

    private fun gotStream(v: JSONObject) {
        info = v
        if ((v.int("streamId") ?: -1) < 0 || v.str("url")?.startsWith("http://127.0.0.1:") != true) {
            return failed("This copy could not open. Go back and try another copy.")
        }
        val kind = v.str("kind")
        if (kind != null && kind != "video") return failed("${v.str("fileName")} is not a video Torflix can play.")
        v.str("infoHash")?.let { tried.add(it.lowercase()) }
        val start = req.num("positionSecs") ?: v.num("resumePositionSecs") ?: 0.0
        val spec = JSONObject()
            .put("playId", playId)
            .put("streamId", v.int("streamId") ?: -1)
            .put("url", v.str("url"))
            .put("title", v.str("fileName") ?: title)
            .put("resumePositionSecs", if (req.has("positionSecs") || start > 5) start else 0.0)
            .put("smartPlayback", smart)
            .put("canUndoCopy", previous != null)
            .put("offlineOnly", v.yes("offlineOnly"))
            .put("subtitlesByDefault", app.settings.obj("playback").yes("subtitlesByDefault"))
            .put("defaultSpeed", app.settings.obj("playback").num("defaultSpeed") ?: 1.0)
            .put("audioLanguage", app.settings.obj("search").str("audioLanguage"))
            .put("subtitles", subtitles(v))
        app.playVideo(spec)
        outcome("opened")
        app.redraw()
    }

    /** The video's own subtitle files (the ones that match it first), the first shown if Settings say so. */
    private fun subtitles(v: JSONObject): org.json.JSONArray {
        val show = app.settings.obj("playback").yes("subtitlesByDefault")
        val out = org.json.JSONArray()
        for ((i, f) in v.arr("subtitles").objects().filter { !it.str("url").isNullOrEmpty() }.take(MAX_SUBTITLES).withIndex()) {
            val s = JSONObject().put("url", f.str("url")).put("label", f.str("label") ?: "Subtitles ${i + 1}").put("selected", show && i == 0)
            f.str("language")?.let { s.put("language", it) }
            out.put(s)
        }
        return out
    }

    private fun notice(text: String) {
        android.widget.Toast.makeText(app.context, text, android.widget.Toast.LENGTH_SHORT).show()
    }

    private fun switch(p: JSONObject, manual: Boolean) {
        val current = info ?: return
        if (switching || current.yes("offlineOnly") || (!smart && !manual)) return
        switching = true
        if (manual) notice("Looking for another copy\u2026")
        val ask = JSONObject().put("name", current.str("torrentName") ?: current.str("fileName"))
            .put("path", current.str("filePath")).put("episode", current.obj("episode") ?: req.obj("episode"))
            .put("manual", manual).put("tried", org.json.JSONArray(tried))
            .put("candidates", org.json.JSONArray(copies))
        call("tvCopies", listOf(ask), { value ->
            switching = false
            if (current !== info || stopped) return@call
            val next = (value as? org.json.JSONArray).objects().firstOrNull { TvDevice.plays(it.obj("quality")) }
            if (next == null) notice("No other compatible copy found.")
            else {
                previous = withoutNulls(req).put("fileIndex", current.opt("fileIndex"))
                replace(next, p)
            }
        }, {
            switching = false
            notice("Could not check other copies.")
        })
    }

    private fun replace(next: JSONObject, event: JSONObject) {
        // Until a frame arrives ExoPlayer can report zero for a pending seek.
        val position = if (started) event.num("positionSecs") else null
        val start = position ?: req.num("positionSecs") ?: info.num("resumePositionSecs") ?: 0.0
        req = withoutNulls(next).put("positionSecs", start)
        started = false
        info = null
        playId = ++lastPlayId
        enter()
    }

    /** What the device's player reports about this video. */
    fun onPlayer(p: JSONObject) {
        val mine = p.int("playId") == playId
        if (!mine || closed || error != null) return
        when (p.str("type")) {
            "error" -> failed(p.str("message") ?: "The ${app.device} could not play this file.")
            "firstFrame" -> started = true
            "nodata" -> switch(p, false)
            "switchCopy" -> switch(p, true)
            "undoCopy" -> if (!switching) previous?.let {
                previous = null
                replace(it, p)
            }
            "ended" -> ended = true
            "closed" -> if (app.stack.lastOrNull() === this) {
                val current = info
                app.pop()
                if (ended && current != null && (queue?.isNotEmpty() ?: (current.obj("episode") != null))) {
                    app.push(UpNextScreen(app, current, queue))
                }
            }
        }
    }

    override fun onAction(action: String) {
        if (action == "a" || action == "b") app.pop()
    }

    override fun leave() {
        outcome("superseded")
        stopPlayback()
    }

    override fun draw(c: Canvas) {
        val m = app.margin
        val width = app.w - 2 * m
        app.header(c, "Playing")
        app.text(c, app.fonts.fit(title, 40, width, true), m, 150f, 40, TEXT, bold = true)
        app.text(c, app.fonts.fit(detail, 20, width), m, 206f, 20, MUTED)
        val problem = error
        if (problem != null) {
            val lines = app.fonts.wrap(problem, 22, width, 4)
            for ((i, t) in lines.withIndex()) app.text(c, t, m, 280f + i * 32, 22, YELLOW)
            app.text(c, if (app.touch) "Tap to go back." else "Press $OK or $BACK to go back.", m, max(420f, 300f + lines.size * 32), 20, MUTED)
            app.target(app.full) { onAction("b") }
            return
        }
        app.spinner(c, m + 20, 300f)
        val line = info?.let { "Getting ${it.str("fileName") ?: "the video"} ready" } ?: "Connecting to peers…"
        app.text(c, app.fonts.fit(line, 22, width - 60), m + 56, 286f, 22, TEXT)
    }

    companion object {
        /** As the web player hands the device's player at most. */
        private const val MAX_SUBTITLES = 4
        private var lastPlayId = 0
    }
}
