// SPDX-License-Identifier: MIT OR Apache-2.0

@file:androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)

package io.torflix.app

import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.net.Uri
import android.provider.OpenableColumns
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.WindowManager
import android.view.accessibility.CaptioningManager
import android.widget.Button
import android.widget.ImageButton
import android.widget.LinearLayout
import android.widget.Toast
import androidx.annotation.StringRes
import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.TrackSelectionOverride
import androidx.media3.common.TrackSelectionParameters
import androidx.media3.common.Tracks
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.extractor.text.DefaultSubtitleParserFactory
import androidx.media3.extractor.text.SubtitleParser
import androidx.media3.ui.AspectRatioFrameLayout
import androidx.media3.ui.CaptionStyleCompat
import androidx.media3.ui.DefaultTrackNameProvider
import androidx.media3.ui.PlayerView
import androidx.media3.ui.SubtitleView
import java.io.File

/** Track and caption controls for the native player, usable with either a D-pad or touch. */
internal class PlaybackTrackControls(
    private val activity: Activity,
    private val view: PlayerView,
    private val isTv: Boolean,
    private val chooseFile: () -> Unit,
    private val copyAction: (String) -> Unit,
) {
    private data class Choice(val label: String, val selected: Boolean = false, val action: () -> Unit)

    private data class Track(val group: Tracks.Group, val index: Int) {
        val format get() = group.getTrackFormat(index)
        val override get() = TrackSelectionOverride(group.mediaTrackGroup, index)
        fun isOverridden(parameters: TrackSelectionParameters) =
            parameters.overrides[group.mediaTrackGroup]?.trackIndices?.contains(index) == true
    }

    private data class LocalSubtitle(val file: File, val source: MediaItem.SubtitleConfiguration)

    private val prefs = activity.getSharedPreferences("caption_appearance", Context.MODE_PRIVATE)
    private val captionColours: List<Pair<Int, Int?>> = listOf(
        R.string.player_caption_follow_style to null,
        R.string.player_caption_white to Color.WHITE,
        R.string.player_caption_yellow to Color.YELLOW,
        R.string.player_caption_cyan to Color.CYAN,
        R.string.player_caption_mint to Color.rgb(152, 255, 184),
        R.string.player_caption_pink to Color.rgb(255, 160, 213),
    )
    private val nameProvider = DefaultTrackNameProvider(activity.resources)
    private val controllerTimeout = view.controllerShowTimeoutMs
    private val playback get() = view.player as? ExoPlayer
    private var dialog: AlertDialog? = null
    fun sendRemoteKey(key: Int): Boolean {
        val open = dialog?.takeIf { it.isShowing } ?: return false
        open.dispatchKeyEvent(android.view.KeyEvent(android.view.KeyEvent.ACTION_DOWN, key))
        open.dispatchKeyEvent(android.view.KeyEvent(android.view.KeyEvent.ACTION_UP, key))
        return true
    }
    private var baseItem: MediaItem? = null
    private var torrentSources = emptyList<MediaItem.SubtitleConfiguration>()
    private var defaultSource: MediaItem.SubtitleConfiguration? = null
    private var attachedSource: MediaItem.SubtitleConfiguration? = null
    private var explicitSource = false
    private var audioToRestore: Format? = null
    private var localSubtitle: LocalSubtitle? = null
    private var importGeneration = 0

    private fun trackButton(@StringRes title: Int, action: () -> Unit) = Button(activity).apply {
        setText(title)
        setTextColor(Color.WHITE)
        setBackgroundResource(R.drawable.player_track_button)
        isFocusable = true
        setAllCaps(false)
        setOnClickListener { action() }
    }

    private val audioButton = trackButton(R.string.player_audio_tracks, ::showAudio)
    private val subtitleButton = trackButton(R.string.player_subtitles, ::showSubtitles)
    private val pictureButton: Button = trackButton(R.string.player_picture_size, ::showPictureSize).apply { visibility = View.GONE }
    private val switchButton = trackButton(R.string.player_switch_copy) { copyAction("switchCopy") }
    private val undoButton = trackButton(R.string.player_undo_copy) { copyAction("undoCopy") }
    private var triedAudio = false

    fun copyControls(video: Boolean, offline: Boolean, undo: Boolean) {
        triedAudio = false
        if (!isTv) actions.scrollTo(0, 0)
        switchButton.visibility = if (video && !offline) View.VISIBLE else View.GONE
        undoButton.visibility = if (undo) View.VISIBLE else View.GONE
    }

    private val row = LinearLayout(activity).apply {
        gravity = Gravity.CENTER
        for (button in listOf(switchButton, undoButton, audioButton, subtitleButton, pictureButton)) {
            addView(button, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT))
        }
    }

    fun applyDisplayMetrics(layout: PlayerLayout) {
        val dp = activity.resources.displayMetrics.density
        val touchTarget = layout.touchTarget
        closeButton?.apply {
            layoutParams = LinearLayout.LayoutParams(touchTarget, touchTarget).apply {
                marginEnd = (6 * dp).toInt()
            }
        }
        // Resolve the theme's button dimensions at the new density without replacing focused views.
        val themed = Button(activity)
        for (index in 0 until row.childCount) {
            val button = row.getChildAt(index) as Button
            button.setTextSize(android.util.TypedValue.COMPLEX_UNIT_PX, themed.textSize)
            button.minHeight = maxOf(themed.minHeight, touchTarget)
            button.minWidth = maxOf(themed.minWidth, touchTarget)
            button.setPadding(layout.buttonPadding, 0, layout.buttonPadding, 0)
            val params = button.layoutParams as LinearLayout.LayoutParams
            params.marginStart = if (index == 0) 0 else (8 * dp).toInt()
            button.layoutParams = params
        }
    }

    private val actions = android.widget.HorizontalScrollView(activity).apply {
        visibility = View.GONE
        isFocusable = false
        addView(row)
    }

    // Keep Close reachable while scrolling to tracks and while opening a slow stream.
    private val closeButton = if (isTv) null else ImageButton(activity).apply {
        setImageResource(android.R.drawable.ic_menu_close_clear_cancel)
        setColorFilter(Color.WHITE)
        setBackgroundResource(R.drawable.player_track_button)
        setPadding(0, 0, 0, 0)
        contentDescription = label(R.string.player_close)
        setOnClickListener { activity.finish() }
    }

    val buttons: View = if (closeButton == null) actions else LinearLayout(activity).apply {
        gravity = Gravity.CENTER_VERTICAL
        addView(closeButton)
        addView(actions)
    }

    private fun showControls(visibility: Int) {
        actions.visibility = if (baseItem == null) View.GONE else visibility
        if (!isTv) buttons.visibility = if (baseItem == null) View.VISIBLE else visibility
    }

    init {
        // Follow the playback controls without putting track selection in Media3's overflow.
        view.setControllerVisibilityListener(PlayerView.ControllerVisibilityListener { visibility ->
            showControls(visibility)
        })
        applyAppearance()
    }

    fun focusChangeCopy(): Boolean {
        if (baseItem == null || switchButton.visibility != View.VISIBLE ||
            switchButton.hasFocus() || dialog?.isShowing == true) return false
        view.showController()
        showControls(View.VISIBLE)
        return switchButton.requestFocus()
    }

    fun prepareItem(
        player: ExoPlayer,
        item: MediaItem,
        sources: List<MediaItem.SubtitleConfiguration>,
        subtitlesByDefault: Boolean,
        subtitleLanguages: List<String>,
        audioLanguages: List<String>,
    ): MediaItem {
        dismissDialog()
        importGeneration++
        localSubtitle?.file?.delete()
        localSubtitle = null
        baseItem = item
        view.resizeMode = AspectRatioFrameLayout.RESIZE_MODE_FIT
        showControls(if (view.isControllerFullyVisible) View.VISIBLE else View.GONE)
        torrentSources = sources
        defaultSource = sources.firstOrNull { it.selectionFlags and C.SELECTION_FLAG_DEFAULT != 0 }
            ?: subtitleLanguages.firstNotNullOfOrNull { language ->
                sources.firstOrNull { source ->
                    source.selectionFlags and C.SELECTION_FLAG_FORCED != 0 &&
                        language.substringBefore('-').equals(source.language?.substringBefore('-'), ignoreCase = true)
                }
            }
        attachedSource = defaultSource
        explicitSource = false
        audioToRestore = null
        player.trackSelectionParameters = player.trackSelectionParameters.buildUpon()
            .clearOverridesOfType(C.TRACK_TYPE_AUDIO)
            .setPreferredAudioLanguages(*audioLanguages.toTypedArray())
            .clearOverridesOfType(C.TRACK_TYPE_TEXT)
            .setPreferredTextLabels()
            .setPreferredTextLanguages(*(if (subtitlesByDefault) subtitleLanguages.toTypedArray() else emptyArray()))
            .setPreferredTextRoleFlags(0)
            .setSelectUndeterminedTextLanguage(false)
            .setSelectTextByDefault(false)
            // Keep forced dialogue eligible when full captions are off.
            .setIgnoredTextSelectionFlags(if (subtitlesByDefault) 0 else C.SELECTION_FLAG_DEFAULT)
            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false)
            .build()
        return attachTo(item, defaultSource)
    }

    /** A failed automatic track gets one retry, never a silent change of language. */
    fun retryAudio(player: ExoPlayer, failed: Format): Boolean {
        if (triedAudio || player.volume == 0f || failed.language.isNullOrBlank() || failed.language == "und") return false
        val tracks = tracksOf(player.currentTracks, C.TRACK_TYPE_AUDIO)
        if (tracks.any { it.isOverridden(player.trackSelectionParameters) }) return false
        val next = tracks.firstOrNull {
            !it.group.isTrackSelected(it.index) && it.format != failed && it.format.language == failed.language
        } ?: return false
        triedAudio = true
        player.trackSelectionParameters = player.trackSelectionParameters.buildUpon().setOverrideForType(next.override).build()
        player.prepare()
        return true
    }

    fun showAudio() {
        if (baseItem == null) return
        val player = playback ?: return
        val tracks = tracksOf(player.currentTracks, C.TRACK_TYPE_AUDIO)
        val parameters = player.trackSelectionParameters
        if (tracks.isEmpty()) {
            val message = when {
                player.currentTracks.groups.any { it.type == C.TRACK_TYPE_AUDIO } -> R.string.player_unsupported_audio
                player.currentTracks.groups.isEmpty() -> R.string.player_loading_tracks
                else -> R.string.player_missing_audio
            }
            if (switchButton.visibility == View.VISIBLE) {
                showChoices(message, listOf(Choice(switchButton.text.toString()) { copyAction("switchCopy") }), audioButton)
            } else Toast.makeText(activity, message, Toast.LENGTH_LONG).show()
            return
        }
        val current = tracks.firstOrNull { it.group.isTrackSelected(it.index) }
        val automatic = label(R.string.player_track_automatic)
        val name = current?.let { "$automatic · ${trackName(it, tracks)}" } ?: automatic
        val choices = listOf(
            Choice(name, tracks.none { it.isOverridden(parameters) }) {
                audioToRestore = null
                player.trackSelectionParameters = player.trackSelectionParameters.buildUpon()
                    .clearOverridesOfType(C.TRACK_TYPE_AUDIO)
                    .build()
            },
        ) + tracks.map { track ->
            Choice(trackName(track, tracks), track.isOverridden(parameters)) {
                audioToRestore = null
                player.trackSelectionParameters = player.trackSelectionParameters.buildUpon()
                    .setOverrideForType(track.override)
                    .build()
            }
        }
        val recovery = if (switchButton.visibility == View.VISIBLE) {
            listOf(Choice(label(R.string.player_no_sound) + " · " + switchButton.text) { copyAction("switchCopy") })
        } else emptyList()
        showChoices(R.string.player_audio_tracks, choices + recovery, audioButton)
    }

    fun showSubtitles() {
        if (baseItem == null) return
        val player = playback ?: return
        val parameters = player.trackSelectionParameters
        // Media3 preserves SubtitleConfiguration.id in the Format, so the attached file is
        // listed under its source exactly once rather than as an additional embedded track.
        val sourceId = attachedSource?.id
        val embedded = tracksOf(player.currentTracks, C.TRACK_TYPE_TEXT).filter { sourceId == null || it.format.id != sourceId }
        val off = C.TRACK_TYPE_TEXT in parameters.disabledTrackTypes
        val files = torrentSources + listOfNotNull(localSubtitle?.source)
        val choices = buildList {
            add(Choice(label(R.string.player_subtitles_off), off) {
                importGeneration++
                explicitSource = false
                player.trackSelectionParameters = player.trackSelectionParameters.buildUpon()
                    .clearOverridesOfType(C.TRACK_TYPE_TEXT)
                    .setPreferredTextLabels()
                    .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
                    .build()
            })
            add(Choice(label(R.string.player_track_automatic), !off && !explicitSource && embedded.none { it.isOverridden(parameters) }) {
                selectSource(player, defaultSource, explicit = false)
            })
            addAll(embedded.map { track ->
                Choice(activity.getString(R.string.player_embedded_subtitle, trackName(track, embedded)), !off && track.isOverridden(parameters)) {
                    importGeneration++
                    explicitSource = false
                    player.trackSelectionParameters = player.trackSelectionParameters.buildUpon()
                        .setPreferredTextLabels()
                        .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false)
                        .setOverrideForType(track.override)
                        .build()
                }
            })
            addAll(files.map { source ->
                val title = if (source == localSubtitle?.source) R.string.player_local_subtitle else R.string.player_torrent_subtitle
                Choice(
                    activity.getString(title, source.label ?: label(R.string.player_subtitles)),
                    !off && explicitSource && source == attachedSource,
                ) { selectSource(player, source, explicit = true) }
            })
            add(Choice(label(R.string.player_choose_subtitle_file), action = chooseFile))
            add(Choice(label(R.string.player_caption_appearance), action = ::showAppearance))
        }
        showChoices(R.string.player_subtitles, choices, subtitleButton)
    }

    fun onTracksChanged(tracks: Tracks) {
        val player = playback ?: return
        if (baseItem == null) return
        pictureButton.visibility = if (tracks.groups.any { it.type == C.TRACK_TYPE_VIDEO }) View.VISIBLE else View.GONE
        val current = player.trackSelectionParameters
        val changes = current.buildUpon()
        var modified = false
        audioToRestore?.let { previous ->
            tracksOf(tracks, C.TRACK_TYPE_AUDIO).firstOrNull { it.format == previous }?.let { audio ->
                audioToRestore = null
                if (!audio.isOverridden(current)) {
                    changes.setOverrideForType(audio.override)
                    modified = true
                }
            }
        }
        if (explicitSource) {
            val id = attachedSource?.id
            if (id != null) {
                val captions = tracksOf(tracks, C.TRACK_TYPE_TEXT).firstOrNull { it.format.id == id }
                if (captions != null && !captions.isOverridden(current)) {
                    changes.setOverrideForType(captions.override)
                    modified = true
                }
            }
        }
        if (modified) player.trackSelectionParameters = changes.build()
    }

    /** Copy the chosen document off the UI thread; ExoPlayer then reads an app-owned file. */
    fun importSubtitle(uri: Uri) {
        val item = baseItem ?: return
        val generation = ++importGeneration
        Thread({
            val result = runCatching { copySubtitle(uri) }
            activity.runOnUiThread {
                if (generation != importGeneration || item !== baseItem || activity.isFinishing) {
                    result.getOrNull()?.file?.delete()
                    return@runOnUiThread
                }
                result.onSuccess { subtitle ->
                    val player = playback
                    if (player == null) {
                        subtitle.file.delete()
                        return@onSuccess
                    }
                    val previous = localSubtitle
                    localSubtitle = subtitle
                    selectSource(player, subtitle.source, explicit = true)
                    previous?.file?.delete()
                }.onFailure {
                    Toast.makeText(activity, R.string.player_subtitle_import_error, Toast.LENGTH_LONG).show()
                }
            }
        }, "TorflixSubtitleImport").start()
    }

    fun clearControls() {
        baseItem = null
        showControls(View.GONE)
        pictureButton.visibility = View.GONE
        importGeneration++
        dismissDialog()
    }

    fun release() {
        clearControls()
        localSubtitle?.file?.delete()
    }

    private fun showPictureSize() = showChoices(
        R.string.player_picture_size,
        listOf(
            Choice(label(R.string.player_picture_fit), view.resizeMode == AspectRatioFrameLayout.RESIZE_MODE_FIT) {
                view.resizeMode = AspectRatioFrameLayout.RESIZE_MODE_FIT
            },
            Choice(label(R.string.player_picture_fill), view.resizeMode == AspectRatioFrameLayout.RESIZE_MODE_ZOOM) {
                view.resizeMode = AspectRatioFrameLayout.RESIZE_MODE_ZOOM
            },
        ),
        pictureButton,
    )

    private fun showAppearance() = showChoices(
        R.string.player_caption_appearance,
        listOf(
            Choice(label(R.string.player_caption_font)) {
                appearanceOptions("font", R.string.player_caption_font, listOf(
                    R.string.player_caption_system, R.string.player_caption_sans, R.string.player_caption_serif, R.string.player_caption_mono,
                ))
            },
            Choice(label(R.string.player_caption_size)) {
                appearanceOptions("size", R.string.player_caption_size, listOf(
                    R.string.player_caption_system, R.string.player_caption_small, R.string.player_caption_normal,
                    R.string.player_caption_large, R.string.player_caption_extra_large,
                ))
            },
            Choice(label(R.string.player_caption_style)) {
                appearanceOptions("style", R.string.player_caption_style, listOf(
                    R.string.player_caption_system, R.string.player_caption_outline, R.string.player_caption_shadow,
                    R.string.player_caption_white_on_black, R.string.player_caption_yellow_on_black,
                ))
            },
            Choice(label(R.string.player_caption_colour)) {
                appearanceOptions("colour", R.string.player_caption_colour, captionColours.map { it.first })
            },
        ),
        subtitleButton,
    )

    private fun appearanceOptions(key: String, @StringRes title: Int, options: List<Int>) {
        val selected = prefs.getInt(key, 0)
        showChoices(title, options.mapIndexed { index, name ->
            Choice(label(name), selected == index) {
                prefs.edit().putInt(key, index).apply()
                applyAppearance()
            }
        }, subtitleButton)
    }

    private fun applyAppearance() {
        val subtitles = view.subtitleView ?: return
        val font = prefs.getInt("font", 0)
        val size = prefs.getInt("size", 0)
        val style = prefs.getInt("style", 0)
        val colour = captionColours.getOrNull(prefs.getInt("colour", 0))?.second
        val useSystemStyle = font == 0 && style == 0 && colour == null
        subtitles.setApplyEmbeddedStyles(useSystemStyle)
        subtitles.setApplyEmbeddedFontSizes(size == 0)
        if (useSystemStyle) {
            subtitles.setUserDefaultStyle()
        } else {
            val system = activity.getSystemService(CaptioningManager::class.java)
            val systemStyle = if (system?.isEnabled == true) CaptionStyleCompat.createFromCaptionStyle(system.userStyle)
                else CaptionStyleCompat.DEFAULT
            val selectedStyle = when (style) {
                1 -> preset(edge = CaptionStyleCompat.EDGE_TYPE_OUTLINE)
                2 -> preset(edge = CaptionStyleCompat.EDGE_TYPE_DROP_SHADOW)
                3 -> preset(background = Color.BLACK)
                4 -> preset(foreground = Color.YELLOW, background = Color.BLACK)
                else -> systemStyle
            }
            val typeface = when (font) {
                1 -> Typeface.SANS_SERIF
                2 -> Typeface.SERIF
                3 -> Typeface.MONOSPACE
                else -> selectedStyle.typeface
            }
            subtitles.setStyle(CaptionStyleCompat(
                colour ?: selectedStyle.foregroundColor, selectedStyle.backgroundColor, selectedStyle.windowColor,
                selectedStyle.edgeType, selectedStyle.edgeColor, typeface,
            ))
        }
        if (size == 0) subtitles.setUserDefaultTextSize()
        else {
            val multiplier = when (size) {
                1 -> 0.8f
                3 -> 1.25f
                4 -> 1.5f
                else -> 1f
            }
            subtitles.setFractionalTextSize(SubtitleView.DEFAULT_TEXT_SIZE_FRACTION * multiplier)
        }
    }

    private fun preset(foreground: Int = Color.WHITE, background: Int = Color.TRANSPARENT, edge: Int = CaptionStyleCompat.EDGE_TYPE_NONE) =
        CaptionStyleCompat(foreground, background, Color.TRANSPARENT, edge, Color.BLACK, null)

    private fun tracksOf(tracks: Tracks, type: Int): List<Track> =
        tracks.groups.filter { it.type == type }.flatMap { group ->
            (0 until group.length).filter { group.isTrackSupported(it) }.map { Track(group, it) }
        }

    private fun trackName(track: Track, tracks: List<Track>): String {
        val name = nameProvider.getTrackName(track.format)
        return if (tracks.count { nameProvider.getTrackName(it.format) == name } > 1)
            activity.getString(R.string.player_numbered_track, name, tracks.indexOf(track) + 1)
        else name
    }

    private fun selectSource(
        player: ExoPlayer,
        source: MediaItem.SubtitleConfiguration?,
        explicit: Boolean,
    ) {
        val item = baseItem ?: return
        importGeneration++
        explicitSource = explicit
        val preferredLabel = source?.label
        val preferredLabels = if (explicit && preferredLabel != null) arrayOf(preferredLabel) else emptyArray()
        val current = player.trackSelectionParameters
        val parameters = current.buildUpon()
            .clearOverridesOfType(C.TRACK_TYPE_TEXT)
            .setPreferredTextLabels(*preferredLabels)
            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false)
            .build()
        if (source != attachedSource) {
            // Media3 can change group IDs when it merges or removes a subtitle source.
            audioToRestore = tracksOf(player.currentTracks, C.TRACK_TYPE_AUDIO)
                .firstOrNull { it.isOverridden(current) }?.format ?: audioToRestore
            attachedSource = source
            // Keep the current position and play/pause intent when replacing one sidecar with
            // another. Only the chosen sidecar is attached, so ExoPlayer does not fetch the rest.
            player.setMediaItem(attachTo(item, source), player.currentPosition)
            player.trackSelectionParameters = parameters
            player.prepare()
        } else {
            player.trackSelectionParameters = parameters
            onTracksChanged(player.currentTracks)
        }
    }

    private fun attachTo(item: MediaItem, source: MediaItem.SubtitleConfiguration?) =
        item.buildUpon().setSubtitleConfigurations(listOfNotNull(source)).build()

    private fun copySubtitle(uri: Uri): LocalSubtitle {
        require(uri.scheme == "content")
        val resolver = activity.contentResolver
        val name = resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
            if (it.moveToFirst()) it.getString(0) else null
        } ?: label(R.string.player_local_subtitle_file)
        val mime = when (name.substringAfterLast('.', "").lowercase()) {
            "srt" -> MimeTypes.APPLICATION_SUBRIP
            "vtt" -> MimeTypes.TEXT_VTT
            "ass", "ssa" -> MimeTypes.TEXT_SSA
            "ttml", "dfxp" -> MimeTypes.APPLICATION_TTML
            else -> resolver.getType(uri).takeIf {
                it in listOf(MimeTypes.APPLICATION_SUBRIP, MimeTypes.TEXT_VTT, MimeTypes.TEXT_SSA, MimeTypes.APPLICATION_TTML)
            } ?: error("unsupported subtitle type")
        }
        val file = File.createTempFile("torflix-caption-", ".txt", activity.cacheDir)
        try {
            val from = resolver.openInputStream(uri) ?: error("missing subtitle")
            from.use { input ->
                file.outputStream().use { output ->
                    val buffer = ByteArray(8192)
                    var total = 0
                    while (true) {
                        val bytes = input.read(buffer)
                        if (bytes == -1) break
                        total += bytes
                        require(total <= 5 * 1024 * 1024)
                        output.write(buffer, 0, bytes)
                    }
                    require(total > 0)
                }
            }
            // Reject damaged or mismatched documents before replacing a working media source.
            val format = Format.Builder().setSampleMimeType(mime).build()
            val parser = DefaultSubtitleParserFactory().create(format)
            var hasCues = false
            parser.parse(file.readBytes(), SubtitleParser.OutputOptions.allCues()) {
                if (it.cues.isNotEmpty()) hasCues = true
            }
            require(hasCues)
            val source = MediaItem.SubtitleConfiguration.Builder(Uri.fromFile(file))
                .setId("local:${file.name}")
                .setLabel(name.take(120))
                .setMimeType(mime)
                .setSelectionFlags(C.SELECTION_FLAG_DEFAULT)
                .build()
            return LocalSubtitle(file, source)
        } catch (error: Exception) {
            file.delete()
            throw error
        }
    }

    private fun dismissDialog() {
        val old = dialog ?: return
        dialog = null
        old.dismiss()
        view.controllerShowTimeoutMs = controllerTimeout
    }

    private fun showChoices(@StringRes title: Int, choices: List<Choice>, trigger: View) {
        dismissDialog()
        if (activity.isFinishing) return
        view.showController()
        view.controllerShowTimeoutMs = 0
        val labels = choices.map { it.label }.toTypedArray()
        val selected = choices.indexOfFirst { it.selected }
        val builder = AlertDialog.Builder(activity).setTitle(title).setNegativeButton(android.R.string.cancel, null)
        val choose = android.content.DialogInterface.OnClickListener { _, position ->
            dismissDialog()
            choices[position].action()
            if (dialog == null && !activity.isFinishing) trigger.requestFocus()
        }
        if (selected == -1) builder.setItems(labels, choose)
        else builder.setSingleChoiceItems(labels, selected, choose)
        val shown = builder.create()
        shown.window?.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        shown.setOnDismissListener {
            if (dialog === shown) {
                dialog = null
                view.controllerShowTimeoutMs = controllerTimeout
                if (!activity.isFinishing) trigger.requestFocus()
            }
        }
        dialog = shown
        shown.show()
        shown.listView.setSelection(selected.coerceAtLeast(0))
        shown.listView.requestFocus()
    }

    private fun label(@StringRes id: Int) = activity.getString(id)
}
