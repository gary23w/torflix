// SPDX-License-Identifier: MIT OR Apache-2.0

package io.torflix.app

import android.annotation.SuppressLint
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Shader
import android.graphics.Typeface
import android.os.Build
import android.os.SystemClock
import android.text.Editable
import android.text.InputType
import android.text.Selection
import android.text.SpannableStringBuilder
import android.view.GestureDetector
import android.view.InputDevice
import android.view.KeyCharacterMap
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.WindowInsets
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputMethodManager
import org.json.JSONObject
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sin

/** Keep the whole phone UI, including startup and update panels, clear of system controls.
 * The software keyboard overlays the search screen by design and is excluded here. */
internal fun fitPhoneInsets(root: View) {
    if (Build.VERSION.SDK_INT >= 35) {
        root.setOnApplyWindowInsetsListener { view, insets ->
            val safe = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
            view.setPadding(safe.left, safe.top, safe.right, safe.bottom)
            insets
        }
    }
}

/**
 * Torflix's screens, drawn by the app itself: the Raspberry Pi shell (pi/torflix-tv.py) on
 * Android, one view in place of a web page. Like the Pi it draws only when something changed,
 * keeps a stack of screens (TvScreens.kt), and turns the remote's keys, a game pad's buttons, or
 * taps and drags on a phone into the same actions: up, down, left, right, a (OK), b (Back),
 * x (search), y, start (menu), pageup and pagedown. Videos play in PlayerActivity, the device's
 * own player.
 *
 * The screens are laid out on a frame measured in logical pixels, [w] by [h]. On a TV the frame is
 * 720 high, the Pi's 1280×720 at 16:9. On a phone or tablet a logical pixel is 0.75 dp, so text
 * reads at phone sizes, and the frame takes the window's shape, held upright or sideways.
 */
@SuppressLint("ViewConstructor")
class TvShell(private val host: MainActivity) : View(host) {
    val fonts = TvFonts()
    var engine: TvEngine? = null
        private set
    private var pictures: TvPictures? = null
    val stack = ArrayList<TvScreen>()
    /** The engine's settings (`getSettings`), kept up to date from its events. */
    var settings: JSONObject? = null
        private set

    /** A TV, or a box with no touch screen: the Pi's frame, the remote's hints, the on-screen keyboard. */
    val isTv: Boolean = TvDevice.isTv(host)
    /** The viewer is using touch: no key hints, and the phone's own keyboard. A remote or game pad turns it off. */
    var touch = !isTv
        private set
    /** The frame's width and height, in logical pixels. */
    private var frame = ShellFrame(1280, 720, resources.displayMetrics.density, tv = true)
    val w get() = frame.width
    val h get() = frame.height
    /** Too narrow for the TV's side-by-side layout: a phone held upright. */
    val narrow: Boolean get() = w < 900f
    /** What the screens call this device. */
    val device: String = if (isTv) "TV" else "device"

    /** Screen pixels per logical pixel. */
    private val scale get() = frame.scale
    /** What a tap on each part of the last frame does, newest (top-most) last. */
    private val targets = ArrayList<Pair<RectF, () -> Unit>>()
    /** How soon the frame drawn last wants the next one; none while nothing on it moves. */
    private var nextFrameMs = Long.MAX_VALUE
    private val fill = Paint()
    private val stroke = Paint().apply { style = Paint.Style.STROKE }
    private val picturePaint = Paint(Paint.FILTER_BITMAP_FLAG)
    /** The backdrop's left edge and bottom fade into the page (pi: fade_left, fade_down). */
    private val fadeLeft = Paint().apply { shader = LinearGradient(0f, 0f, 520f, 0f, BG, Color.argb(0, 20, 20, 20), Shader.TileMode.CLAMP) }
    private val fadeDown = Paint().apply { shader = LinearGradient(0f, 0f, 0f, 160f, Color.argb(0, 20, 20, 20), BG, Shader.TileMode.CLAMP) }
    /** Behind the header, over a picture that reaches the top (a phone held upright). */
    private val fadeTop = Paint().apply { shader = LinearGradient(0f, 0f, 0f, 150f, Color.argb(230, 20, 20, 20), Color.argb(0, 20, 20, 20), Shader.TileMode.CLAMP) }

    /** A drag's axis (0 until it has one) and how far it has gone past its last step, in logical pixels. */
    private var dragAxis = 0
    private var dragLeft = 0f
    private var trackingTouch = false

    /** A finger lifted after navigation or rotation must never activate a replacement control. */
    private fun resetTargets() {
        trackingTouch = false
        targets.clear()
    }

    private val gestures = GestureDetector(host, object : GestureDetector.SimpleOnGestureListener() {
        override fun onDown(e: MotionEvent): Boolean {
            dragAxis = 0
            dragLeft = 0f
            return true
        }

        override fun onSingleTapUp(e: MotionEvent): Boolean {
            val x = e.x / scale
            val y = e.y / scale
            var best = Float.POSITIVE_INFINITY
            var tap: (() -> Unit)? = null
            for (i in targets.indices.reversed()) {
                val (rect, action) = targets[i]
                val distance = frame.tapDistance(x, y, rect.left, rect.top, rect.right, rect.bottom)
                if (distance < best) {
                    tap = action
                    best = distance
                    if (best == 0f) break
                }
            }
            tap?.invoke()
            redraw()
            return true
        }

        override fun onScroll(e1: MotionEvent?, e2: MotionEvent, distanceX: Float, distanceY: Float): Boolean {
            val top = stack.lastOrNull() ?: return false
            val start = e1 ?: return false
            if (dragAxis == 0) {
                dragAxis = if (abs(e2.x - start.x) >= abs(e2.y - start.y)) ACROSS else DOWN
                top.onDragStart(start.x / scale, start.y / scale)
            }
            // Positive when the finger moves left or up: what comes later moves in.
            dragLeft += (if (dragAxis == ACROSS) distanceX else distanceY) / scale
            drag(top)
            return true
        }

        override fun onFling(e1: MotionEvent?, e2: MotionEvent, velocityX: Float, velocityY: Float): Boolean {
            val top = stack.lastOrNull() ?: return false
            if (dragAxis == 0) return false
            // A fling carries on for about a third of a second at its speed.
            dragLeft -= (if (dragAxis == ACROSS) velocityX else velocityY) / scale * 0.3f
            drag(top, maxSteps = 12)
            dragLeft = 0f
            return true
        }
    })

    /** The search box's text as the phone's keyboard edits it. */
    private val typed = SpannableStringBuilder()

    init {
        isFocusable = true
        isFocusableInTouchMode = true
        setBackgroundColor(BG)
    }

    /** The engine is listening (again): its screens start from Browse. */
    fun start(bridge: NodeBackend.Bridge) {
        drop()
        TvDevice.warmUp()
        val e = TvEngine(bridge)
        engine = e
        pictures = TvPictures(e) { redraw() }
        e.onEvent = ::onEngineEvent
        e.listen()
        e.call("getSettings", emptyList(), { gotSettingsUpdate(it as? JSONObject) })
        push(BrowseScreen(this))
        requestFocus()
    }

    /** This window is going but the app is not: the engine (and a playing video) carry on. */
    fun detach() = drop()

    fun trimPictures() { pictures?.trim() }

    fun hasLanAccess() = host.hasLanAccess()

    fun withLanAccess(screen: TvScreen, action: () -> Unit) {
        host.withLanAccess {
            if (stack.lastOrNull() === screen && !screen.closed) action()
        }
    }

    /** The screens and the bridge of an engine that is gone, left without asking it anything. */
    private fun drop() {
        resetTargets()
        for (screen in stack) screen.closed = true
        stack.clear()
        engine?.close()
        pictures?.close()
        engine = null
        pictures = null
    }

    /** The app is closing: each screen is left as Back would (a warm-up cools down, a stream stops). */
    fun close() {
        resetTargets()
        for (screen in stack.asReversed()) {
            screen.closed = true
            screen.leave()
        }
        stack.clear()
        engine?.close()
        pictures?.close()
        engine = null
    }

    fun push(screen: TvScreen) {
        resetTargets()
        stack.lastOrNull()?.cover()
        stack.add(screen)
        screen.enter()
        redraw()
    }

    fun pop() {
        resetTargets()
        val screen = stack.removeLastOrNull() ?: return
        screen.closed = true
        screen.leave()
        val top = stack.lastOrNull()
        if (top != null) top.resume() else host.leave()
        redraw()
    }

    /** Browse asks the swarm again after an error only while it is on screen: not with the app in the background. */
    fun visible(shown: Boolean) {
        if (!shown) {
            trackingTouch = false
            (stack.lastOrNull() as? UpNextScreen)?.cancelCountdown()
        }
        val top = stack.lastOrNull() as? BrowseScreen ?: return
        if (shown) top.resume() else top.cover()
    }

    fun call(name: String, args: List<Any?>, then: ((Any?) -> Unit)? = null, fail: ((TvEngine.Failure) -> Unit)? = null) {
        engine?.call(name, args, then, fail)
    }

    fun gotSettingsUpdate(view: JSONObject?) {
        val s = view.obj("settings") ?: return
        settings = s
        for (screen in stack.toList()) screen.onEvent("settings-changed", view)
        redraw()
    }

    private fun onEngineEvent(name: String, payload: Any?) {
        if (name == "settings-changed") (payload as? JSONObject).obj("settings")?.let { settings = it }
        for (screen in stack.toList()) screen.onEvent(name, payload)
    }

    /** What the device's player (PlayerActivity) reports: `{ type, streamId, playId, positionSecs, durationSecs, message? }`. */
    fun onPlayer(payload: JSONObject) {
        for (screen in stack.toList()) (screen as? PlayerScreen)?.onPlayer(payload)
    }

    // ----- the device's player, through the app

    fun preparePlayer(playId: Int, title: String) = host.preparePlayer(JSONObject().put("playId", playId).put("title", title))

    fun playVideo(spec: JSONObject) = host.openPlayer(spec)

    fun cancelPlayer(playId: Int) = PlayerActivity.cancelPending(playId)

    fun closePlayer(streamId: Int) = PlayerActivity.closeFromApp(streamId)

    fun checkForUpdates() = Updater.check(host, manual = true)

    // ----- the phone's keyboard

    /** Opens the phone's keyboard on the screen in front, holding `text` (touch only: a remote uses the screen's keys). */
    fun showKeyboard(text: String) {
        if (!touch) return
        if (typed.toString() != text) typed.replace(0, typed.length, text)
        Selection.setSelection(typed, typed.length)
        requestFocus()
        val keyboard = host.getSystemService(InputMethodManager::class.java) ?: return
        keyboard.restartInput(this)
        post { if (stack.lastOrNull()?.textInput == true) keyboard.showSoftInput(this, 0) }
    }

    fun hideKeyboard() {
        val keyboard = host.getSystemService(InputMethodManager::class.java) ?: return
        keyboard.hideSoftInputFromWindow(windowToken, 0)
        keyboard.restartInput(this)
    }

    override fun onCheckIsTextEditor(): Boolean = touch && stack.lastOrNull()?.textInput == true

    override fun onCreateInputConnection(out: EditorInfo): InputConnection? {
        if (!onCheckIsTextEditor()) return null
        out.inputType = InputType.TYPE_CLASS_TEXT
        // No full-screen typing box when the phone is sideways: the screen's own box stays in view.
        out.imeOptions = EditorInfo.IME_ACTION_SEARCH or EditorInfo.IME_FLAG_NO_EXTRACT_UI or EditorInfo.IME_FLAG_NO_FULLSCREEN
        out.initialSelStart = typed.length
        out.initialSelEnd = typed.length
        return KeyboardInput()
    }

    /** The keyboard edits [typed] as it would a text box (words it is still composing included); each edit goes to the screen. */
    private inner class KeyboardInput : BaseInputConnection(this@TvShell, true) {
        override fun getEditable(): Editable = typed

        override fun commitText(text: CharSequence?, newCursorPosition: Int) = super.commitText(text, newCursorPosition).also { typedChanged() }

        override fun setComposingText(text: CharSequence?, newCursorPosition: Int) = super.setComposingText(text, newCursorPosition).also { typedChanged() }

        override fun finishComposingText() = super.finishComposingText().also { typedChanged() }

        override fun deleteSurroundingText(beforeLength: Int, afterLength: Int) = super.deleteSurroundingText(beforeLength, afterLength).also { typedChanged() }

        override fun deleteSurroundingTextInCodePoints(beforeLength: Int, afterLength: Int) =
            super.deleteSurroundingTextInCodePoints(beforeLength, afterLength).also { typedChanged() }

        override fun performEditorAction(actionCode: Int): Boolean {
            stack.lastOrNull()?.onText('\n')
            redraw()
            return true
        }
    }

    private fun typedChanged() {
        stack.lastOrNull()?.onTyped(typed.toString())
        redraw()
    }

    // ----- drawing

    fun redraw() = invalidate()

    /** Asks for another frame in `ms`: something on screen moves (a spinner, the caret). */
    fun animate(ms: Long = FRAME_MS) {
        nextFrameMs = min(nextFrameMs, ms.coerceAtLeast(1))
    }

    /** Quit, from the Quit dialog. */
    fun quit() = host.leave()

    override fun onSizeChanged(width: Int, height: Int, oldw: Int, oldh: Int) {
        updateFrame(width, height)
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        // MainActivity handles density changes even when the view stays the same pixel size.
        if (width > 0 && height > 0) updateFrame(width, height)
    }

    private fun updateFrame(width: Int, height: Int) {
        resetTargets()
        if (width <= 0 || height <= 0) return
        frame = ShellFrame(width, height, resources.displayMetrics.density, isTv)
        redraw()
    }

    override fun onDraw(c: Canvas) {
        targets.clear()
        nextFrameMs = Long.MAX_VALUE
        c.save()
        c.scale(scale, scale)
        c.clipRect(0f, 0f, w, h)
        c.drawColor(BG)
        val top = stack.lastOrNull()
        if (top != null) {
            // A dialog draws over the screen below it, which takes no taps then.
            if (top is QuitScreen && stack.size > 1) {
                stack[stack.size - 2].draw(c)
                targets.clear()
            }
            top.draw(c)
        } else {
            text(c, "TORFLIX", w / 2, h / 2 - 60, 56, ACCENT, bold = true, center = true)
            spinner(c, w / 2, h / 2 + 60)
        }
        c.restore()
        if (nextFrameMs != Long.MAX_VALUE) postInvalidateDelayed(nextFrameMs)
    }

    /** Draws `text` with its top at `y` (as pygame does); returns its width. */
    fun text(c: Canvas, text: String?, x: Float, y: Float, size: Int, color: Int, bold: Boolean = false, center: Boolean = false): Float {
        if (text.isNullOrEmpty()) return 0f
        val p = fonts.paint(size, bold)
        p.color = color
        val width = p.measureText(text)
        c.drawText(text, if (center) x - width / 2 else x, y - p.ascent(), p)
        return width
    }

    fun rect(c: Canvas, r: RectF, color: Int) {
        fill.color = color
        c.drawRect(r, fill)
    }

    /** The focus frame round a card (pi: draw_focus). */
    fun focus(c: Canvas, r: RectF, width: Float = 4f) {
        stroke.color = TEXT
        stroke.strokeWidth = width
        c.drawRect(r.left - width / 2, r.top - width / 2, r.right + width / 2, r.bottom + width / 2, stroke)
    }

    fun spinner(c: Canvas, cx: Float, cy: Float, r: Float = 18f) {
        val t = SystemClock.uptimeMillis() / 1000.0 * 6
        for (i in 0 until 8) {
            val a = t + i * 0.785
            val shade = 70 + 23 * i
            fill.color = Color.rgb(shade, shade, shade)
            c.drawCircle((cx + r * cos(a)).toFloat(), (cy + r * sin(a)).toFloat(), 4f, fill)
        }
        animate()
    }

    /** The picture at `url` filling `r` (in logical pixels); false until it has loaded. */
    /** Size the banner in display pixels. Keep the poster available while it loads. */
    fun backdrop(c: Canvas, info: JSONObject?, r: RectF): Boolean {
        val id = info.str("imdbId") ?: info.obj("ids").str("imdb")
        val width = (r.width() * scale).roundToInt()
        val limited = Runtime.getRuntime().maxMemory() <= (192L shl 20)
        val original = info.str("backdrop").takeUnless { limited && (info.int("backdropWidth") ?: 0) > 1920 }
        if (settings.obj("browse").yes("fetchInfo") && id != null && imdb.matches(id) &&
            (original == null || (info.int("backdropWidth") ?: 0) < width)) {
            val size = when {
                width <= 480 -> "small"
                width <= 1280 -> "medium"
                limited || width <= 1920 -> "large"
                else -> "original"
            }
            if (picture(c, "https://images.metahub.space/background/$size/$id/img", r)) return true
        }
        return picture(c, original ?: info.str("backdropHD"), r) || picture(c, info.str("image") ?: info.str("poster"), r)
    }

    private val imdb = Regex("tt[0-9]{7,12}")

    fun picture(c: Canvas, url: String?, r: RectF): Boolean {
        val bitmap: Bitmap = pictures?.get(url, (r.width() * scale).roundToInt(), (r.height() * scale).roundToInt()) ?: return false
        c.drawBitmap(bitmap, null, r, picturePaint)
        return true
    }

    /** Fades a backdrop's bottom (and its left edge, with `side`) into the page. */
    fun fadeBackdrop(c: Canvas, left: Float, bottom: Float, side: Boolean = true) {
        // Each fade reaches 2 px past the picture's edge, where the gradient clamps to solid
        // background: at a scale like 1.41 the edge falls inside a screen pixel, and that pixel
        // would otherwise show the picture through a half-covered fade as a thin line.
        c.save()
        c.translate(left, 0f)
        if (side) c.drawRect(-2f, 0f, 520f, bottom + 2f, fadeLeft)
        c.translate(0f, bottom - 160f)
        c.drawRect(-2f, 0f, w - left + 2f, 162f, fadeDown)
        c.restore()
    }

    /** Darkens the top of the frame, so the header reads over a picture. */
    fun fadeTop(c: Canvas) = c.drawRect(0f, 0f, w, 150f, fadeTop)

    /** What a tap inside `r` does (this frame). */
    fun target(r: RectF, onTap: () -> Unit) {
        targets.add(RectF(r) to onTap)
    }

    /** Hands the screen in front one step of the drag for each `dragStep` the finger has gone. */
    private fun drag(top: TvScreen, maxSteps: Int = Int.MAX_VALUE) {
        val across = dragAxis == ACROSS
        val step = top.dragStep(across)
        if (step <= 0f) return
        var moved = 0
        while (trackingTouch && abs(dragLeft) >= step && moved < maxSteps) {
            val forward = dragLeft > 0
            top.onDrag(across, forward)
            dragLeft -= if (forward) step else -step
            moved++
        }
        if (moved > 0) redraw()
    }

    // ----- keys

    /** A key from the remote, a game pad or a keyboard, as MainActivity hands it on. */
    fun handleKey(event: KeyEvent): Boolean {
        val code = event.keyCode
        val top = stack.lastOrNull()
        // A remote or game pad in hand (not the phone's keyboard, whose keys come from no device).
        if (touch && event.action == KeyEvent.ACTION_DOWN && code in REMOTE_KEYS && event.deviceId != KeyCharacterMap.VIRTUAL_KEYBOARD) {
            resetTargets()
            touch = false
            if (top?.textInput == true) hideKeyboard()
            redraw()
        }
        if (event.action != KeyEvent.ACTION_DOWN) return top != null && KEYS.containsKey(code)
        top ?: return false
        if (top.textInput) {
            val keyboard = event.device?.keyboardType == InputDevice.KEYBOARD_TYPE_ALPHABETIC
            when {
                code == KeyEvent.KEYCODE_DEL -> top.onText('\b')
                code == KeyEvent.KEYCODE_ENTER && keyboard -> top.onText('\n')
                code !in KEYS && event.unicodeChar > 0 && !Character.isISOControl(event.unicodeChar) ->
                    top.onText(event.unicodeChar.toChar())
                code == KeyEvent.KEYCODE_SPACE -> top.onText(' ')
                else -> return action(KEYS[code])
            }
            // The phone's keyboard, if it is open, carries on from what the keys typed.
            top.typedText?.let { if (it != typed.toString()) typed.replace(0, typed.length, it) }
            redraw()
            return true
        }
        var name = KEYS[code]
        if (name == null && event.unicodeChar.toChar() in "sS") name = "x"
        if (name == null && event.unicodeChar.toChar() in "-") name = "pageup"
        if (name == null && event.unicodeChar.toChar() in "+=") name = "pagedown"
        return action(name)
    }

    fun phoneCommand(request: JSONObject) {
        val id = request.str("id") ?: return
        val command = request.str("command")
        resetTargets()
        touch = false
        val handled = when (command) {
            "select" -> action("a")
            "back" -> action("b")
            "up", "down", "left", "right" -> action(command)
            "browse" -> {
                while (stack.size > 1) pop()
                stack.isNotEmpty()
            }
            "playItem" -> {
                val item = request.obj("item") ?: return
                if (stack.lastOrNull() is PlayerScreen) pop()
                item.put("offlineOnly", request.yes("offline")).put("remoteId", id)
                push(PlayerScreen(this, item, item.str("title") ?: "Video", ""))
                true
            }
            else -> false
        }
        Rpc.post("phoneRemoteAck", org.json.JSONArray().put(id).put(handled))
    }

    fun handleBack() = action("b")

    private fun action(name: String?): Boolean {
        val top = stack.lastOrNull() ?: return false
        name ?: return false
        top.onAction(name)
        redraw()
        return true
    }

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(event: MotionEvent): Boolean {
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                // A remote can expose a different keyboard and move controls. Switch modes
                // first, without sending the old control a tap in the redrawn layout.
                trackingTouch = touch
                if (!touch) {
                    touch = true
                    resetTargets()
                    redraw()
                }
            }
            MotionEvent.ACTION_POINTER_DOWN -> trackingTouch = false
        }
        if (trackingTouch) gestures.onTouchEvent(event)
        if (event.actionMasked == MotionEvent.ACTION_CANCEL || event.actionMasked == MotionEvent.ACTION_UP)
            trackingTouch = false
        return true
    }

    companion object {
        private const val FRAME_MS = 33L
        private const val ACROSS = 1
        private const val DOWN = 2

        private val KEYS = mapOf(
            KeyEvent.KEYCODE_DPAD_UP to "up",
            KeyEvent.KEYCODE_DPAD_DOWN to "down",
            KeyEvent.KEYCODE_DPAD_LEFT to "left",
            KeyEvent.KEYCODE_DPAD_RIGHT to "right",
            KeyEvent.KEYCODE_DPAD_CENTER to "a",
            KeyEvent.KEYCODE_ENTER to "a",
            KeyEvent.KEYCODE_NUMPAD_ENTER to "a",
            KeyEvent.KEYCODE_BUTTON_A to "a",
            KeyEvent.KEYCODE_SPACE to "a",
            KeyEvent.KEYCODE_ESCAPE to "b",
            KeyEvent.KEYCODE_BUTTON_B to "b",
            KeyEvent.KEYCODE_SEARCH to "x",
            KeyEvent.KEYCODE_BUTTON_X to "x",
            KeyEvent.KEYCODE_TAB to "x",
            KeyEvent.KEYCODE_BUTTON_Y to "y",
            KeyEvent.KEYCODE_MENU to "start",
            KeyEvent.KEYCODE_SETTINGS to "start",
            KeyEvent.KEYCODE_BUTTON_START to "start",
            KeyEvent.KEYCODE_F1 to "start",
            KeyEvent.KEYCODE_PAGE_UP to "pageup",
            KeyEvent.KEYCODE_CHANNEL_UP to "pageup",
            KeyEvent.KEYCODE_BUTTON_L1 to "pageup",
            KeyEvent.KEYCODE_MEDIA_REWIND to "pageup",
            KeyEvent.KEYCODE_PAGE_DOWN to "pagedown",
            KeyEvent.KEYCODE_CHANNEL_DOWN to "pagedown",
            KeyEvent.KEYCODE_BUTTON_R1 to "pagedown",
            KeyEvent.KEYCODE_MEDIA_FAST_FORWARD to "pagedown",
        )

        /** Keys that mean a remote or game pad is in hand. */
        private val REMOTE_KEYS = setOf(
            KeyEvent.KEYCODE_DPAD_UP, KeyEvent.KEYCODE_DPAD_DOWN, KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_DPAD_RIGHT,
            KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_BUTTON_A, KeyEvent.KEYCODE_BUTTON_B, KeyEvent.KEYCODE_BUTTON_X,
            KeyEvent.KEYCODE_BUTTON_Y, KeyEvent.KEYCODE_BUTTON_START, KeyEvent.KEYCODE_BUTTON_L1, KeyEvent.KEYCODE_BUTTON_R1,
        )
    }
}

/** Text measuring for the screens: one regular and one bold face, cut and wrapped to fit (pi: Fonts). */
class TvFonts {
    private val regular = Paint(Paint.ANTI_ALIAS_FLAG or Paint.SUBPIXEL_TEXT_FLAG).apply { typeface = Typeface.DEFAULT }
    private val bold = Paint(Paint.ANTI_ALIAS_FLAG or Paint.SUBPIXEL_TEXT_FLAG).apply { typeface = Typeface.DEFAULT_BOLD }
    private val fitted = HashMap<String, String>()

    fun paint(size: Int, bold: Boolean): Paint = (if (bold) this.bold else regular).apply { textSize = size.toFloat() }

    fun width(text: String, size: Int, bold: Boolean = false) = paint(size, bold).measureText(text)

    /** `text`, cut short with an ellipsis to fit `width`. */
    fun fit(text: String?, size: Int, width: Float, bold: Boolean = false): String {
        val s = text ?: return ""
        val key = "$size|$width|$bold|$s"
        fitted[key]?.let { return it }
        val p = paint(size, bold)
        var out = s
        if (p.measureText(s) > width) {
            while (out.isNotEmpty() && p.measureText("$out…") > width) out = out.dropLast(1)
            out = out.trimEnd() + "…"
        }
        if (fitted.size > 4000) fitted.clear()
        fitted[key] = out
        return out
    }

    /** `text` in lines of at most `width`, the last of `maxLines` cut short if it does not all fit. */
    fun wrap(text: String?, size: Int, width: Float, maxLines: Int, bold: Boolean = false): List<String> {
        if (maxLines <= 0) return emptyList()
        val p = paint(size, bold)
        val words = (text ?: "").split(Regex("\\s+")).filter { it.isNotEmpty() }
        val lines = ArrayList<String>()
        var line = ""
        for ((i, word) in words.withIndex()) {
            val candidate = "$line $word".trim()
            if (p.measureText(candidate) <= width) {
                line = candidate
                continue
            }
            if (line.isNotEmpty()) lines.add(line)
            line = word
            if (lines.size == maxLines) {
                lines[lines.size - 1] = fit(lines.last() + " " + words.drop(i).joinToString(" "), size, width, bold)
                return lines
            }
        }
        if (line.isNotEmpty()) lines.add(line)
        // A word wider than the line is cut short too.
        return lines.take(maxLines).map { fit(it, size, width, bold) }
    }
}
