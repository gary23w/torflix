// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The player: a `<video>` fed by the loopback stream server, with controls overlaid on it,
// a seek bar that shows what is downloaded, subtitles from the torrent or a file, a debug
// overlay with a live piece map, the "Up next" countdown, and the resume prompt. Honest
// status instead of an endless spinner: peers, rate, and seconds buffered ahead.
//
// On Android TV the video plays in the TV's own player instead (`native`, the app's
// `tpNative`), which decodes what the built-in one cannot and reports the position itself; this
// view then keeps the status and a button to go back to the video.

import { h, icon, ICONS, replace, clear } from '../lib/dom.js';
import { ChoiceField, choosingWithin, closeChoiceMenu } from '../lib/choice-menu.js';
import { formatRate, formatPercent, formatTime, formatEta, formatMillis, formatBytes } from '../../shared/format.js';
import { Ewma, bufferHealth, bufferedSeconds, etaSeconds, loadingMessage, Countdown } from '../lib/stats.js';
import { subtitleOptions, subtitleGroups, subtitleStyle, initialSubtitle, toggledSubtitle, rememberSubtitle, rememberedSubtitle, addCues, checkSubtitleFile, SUBTITLE_ACCEPT, SUBTITLE_STYLE_CHOICES } from '../lib/subtitles.js';
import { AudioSync } from '../lib/audio-sync.js';
import { rememberPlayback } from '../lib/recent-playback.js';
import { sendsNothing } from '../../shared/copies.js';

/** Seconds of playback after which a video with no decoded audio gets a hint. */
const SILENT_CHECK_SECS = 5;

const RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const STATS_MS = 1000;
const REPORT_MS = 5000;
const HIDE_CONTROLS_MS = 2600;
const SKIP_SECS = 5;
const BIG_SKIP_SECS = 10;
/** Subtitle files handed to the TV's player with a video. */
const MAX_NATIVE_SUBTITLES = 32;

const rateLabel = (r) => `${r}×`;

export class Player {
  constructor(stage, { api, settings, onEnded, onNext, onPrev, onError, nextItem, onNoData = null, native = null, onLeave = null, onTop = null, onSwitchCopy = null, onUndoCopy = null, onUnplayable = null }) {
    /** The file is one this player cannot decode; true when the app plays another copy instead. */
    this.onUnplayable = onUnplayable;
    /** Adds the app's own buttons to the bar over the video (`(bar, info) => void`). */
    this.onTop = onTop;
    this.onSwitchCopy = onSwitchCopy;
    this.onUndoCopy = onUndoCopy;
    /** The TV's own player (Android TV), or null for the `<video>` here. */
    this.native = native;
    /** Called when the viewer leaves the TV's player before the end. */
    this.onLeave = onLeave;
    this.nativeOpen = false;
    this.nativePlayId = null;
    this.pendingPlayId = null;
    this.nextResumeId = -1;
    this.nativeEnded = false;
    this.nativePosition = 0;
    this.nativeCenter = null;
    this.stage = stage;
    this.api = api;
    this.settings = settings;
    this.onEnded = onEnded;
    this.onNext = onNext;
    this.onPrev = onPrev;
    this.onError = onError;
    this.nextItem = nextItem;
    /** Called once per stream that sends nothing before its first frame (another copy may). */
    this.onNoData = onNoData;
    /** Only measure the selected file. A season pack can be receiving unrelated pieces. */
    this.lastPosition = null;
    this.receivedAtLoad = null;
    this.noDataReported = false;
    this.info = null;
    this.stats = null;
    this.statsTimer = null;
    this.reportTimer = null;
    this.hideTimer = null;
    this.downEwma = new Ewma(3);
    this.upEwma = new Ewma(3);
    this.firstFrameSeen = false;
    this.stalled = false;
    this.loadedAt = 0;
    this.seekStartedAt = 0;
    this.lastSeekMs = null;
    this.firstFrameMs = null;
    this.subtitleList = null;
    this.locals = [];
    this.tracks = new Map();
    this.reusableTracks = [];
    this.subtitle = null;
    this.lastSubtitle = null;
    this.subtitleRequest = 0;
    this.subtitleStyle = subtitleStyle();
    try {
      this.subtitleStyle = subtitleStyle(JSON.parse(localStorage.getItem('tp.subtitleStyle')));
    } catch {
      // Unavailable or invalid preferences use the defaults.
    }
    this.debugOn = false;
    this.wasPlayingBeforeHide = false;
    this.viewHidden = false;
    // Volume and mute are the player's own, applied to whichever element makes the sound: the
    // video, or the converted audio when the video's own track cannot be decoded.
    this.volume = Math.min(1, Math.max(0, Number(localStorage.getItem('tp.volume') ?? 1)));
    this.muted = localStorage.getItem('tp.muted') === '1';
    this.audioSync = null;
    this.audioInfo = null;
    this.audioTrack = null;
    this.silentTimer = null;
    this.countdown = new Countdown(
      (left) => this.renderUpNext(left),
      () => {
        this.hideUpNext();
        this.onNext();
      },
    );
    this.build();
  }

  // ----- building -----

  build() {
    this.video = h('video', { playsinline: true, preload: 'auto', disablepictureinpicture: true, controlslist: 'nodownload noremoteplayback' });
    const v = this.video;
    v.addEventListener('loadedmetadata', () => this.onMeta());
    v.addEventListener('loadeddata', () => this.onFirstFrame());
    v.addEventListener('playing', () => {
      this.stalled = false;
      this.onFirstFrame();
      this.report();
      this.renderCenter();
      this.renderControls();
      this.scheduleHide();
    });
    v.addEventListener('play', () => this.report({ pauseChange: true }));
    v.addEventListener('pause', () => {
      this.renderControls();
      this.showControls(true);
      this.report({ pauseChange: true });
    });
    v.addEventListener('waiting', () => {
      this.stalled = true;
      this.report();
      this.renderCenter();
    });
    v.addEventListener('stalled', () => {
      if (!v.paused) {
        this.stalled = true;
        this.renderCenter();
      }
    });
    v.addEventListener('canplay', () => {
      this.stalled = false;
      this.renderCenter();
    });
    v.addEventListener('timeupdate', () => this.onTime());
    v.addEventListener('seeking', () => {
      this.report({ seek: true });
      this.seekStartedAt = performance.now();
      this.stalled = true;
      this.renderCenter();
    });
    v.addEventListener('seeked', () => {
      this.lastSeekMs = Math.round(performance.now() - this.seekStartedAt);
      this.report();
    });
    v.addEventListener('ended', () => {
      this.report({ ended: true });
      this.showControls(true);
      this.onEnded();
    });
    v.addEventListener('error', () => {
      this.report();
      this.onMediaError();
    });
    v.addEventListener('ratechange', () => {
      this.report();
      this.renderControls();
    });

    this.nowPlaying = h('div.now-playing', { hidden: true });
    // Subtitles are drawn here rather than by the browser, so they can rise above the controls.
    this.subLayer = h('div.subtitle-layer', { 'aria-live': 'off' });
    this.applySubtitleStyle();
    this.notice = h('div.player-notice', { hidden: true, role: 'status' });
    this.top = h('div.player-top');
    this.center = h('div.player-center');
    this.controls = h('div.controls', {
      role: 'group', 'aria-label': 'Playback controls',
      onfocusin: (event) => this.showControls(event.target.matches(':focus-visible')), onfocusout: () => this.scheduleHide(),
      onpointerleave: () => this.scheduleHide(),
    });
    this.debug = h('div.debug', { hidden: true, 'aria-live': 'off' });
    this.upNext = h('div.overlay-card.upnext', { hidden: true, role: 'dialog', 'aria-label': 'Up next' });
    this.resume = h('div.overlay-card.resume', { hidden: true, role: 'dialog', 'aria-label': 'Resume' });
    this.seek = this.buildSeekBar();
    this.el = h(
      'div.player',
      {
        onpointermove: () => this.showControls(),
        onpointerleave: () => this.scheduleHide(0),
        onclick: (e) => {
          if (e.target === this.video || e.target === this.nowPlaying || e.target.closest('.now-playing')) this.togglePlay();
        },
        ondblclick: (e) => {
          if (e.target === this.video) this.toggleFullscreen();
        },
      },
      this.video,
      this.nowPlaying,
      this.subLayer,
      this.top,
      this.notice,
      this.center,
      this.debug,
      this.controls,
      this.upNext,
      this.resume,
    );
    this.subtitleFile = h('input', {
      type: 'file',
      accept: SUBTITLE_ACCEPT,
      hidden: true,
    });
    this.el.append(this.subtitleFile);
    this.controls.append(this.seek.el, (this.controlsRow = h('div.row')));
    if (!this.native) {
      // When controls wrap, keep captions above their actual height without measuring each frame.
      new ResizeObserver(([entry]) => {
        const height = entry.borderBoxSize[0].blockSize;
        this.subLayer.style.setProperty('--controls-height', height + 'px');
      }).observe(this.controls, { box: 'border-box' });
    }
    this.applyVolume();
    document.addEventListener('fullscreenchange', () => this.renderControls());
  }

  buildSeekBar() {
    const canvas = h('canvas', { 'aria-hidden': 'true' });
    const played = h('div.played');
    const knob = h('div.knob');
    const tip = h('div.tip');
    const track = h('div.track', null, canvas, played);
    const el = h('div.seekbar', { role: 'slider', 'aria-label': 'Seek', 'aria-valuemin': '0', tabindex: '0' }, track, knob, tip);
    let pointerId = null;
    const fractionAt = (x) => {
      const r = el.getBoundingClientRect();
      return Math.min(1, Math.max(0, (x - r.left) / r.width));
    };
    el.addEventListener('pointerdown', (e) => {
      if (!this.duration || e.button !== 0 || pointerId !== null) return;
      pointerId = e.pointerId;
      el.classList.add('dragging');
      el.setPointerCapture(e.pointerId);
      this.scrubTo(fractionAt(e.clientX), false);
    });
    el.addEventListener('pointermove', (e) => {
      if (pointerId !== null && e.pointerId !== pointerId) return;
      const f = fractionAt(e.clientX);
      tip.textContent = formatTime(f * (this.duration || 0));
      tip.style.left = `${f * 100}%`;
      if (pointerId !== null) this.scrubTo(f, false);
    });
    const finish = (e) => {
      if (e.pointerId !== pointerId) return;
      pointerId = null;
      el.classList.remove('dragging');
      if (e.type === 'pointerup') this.scrubTo(fractionAt(e.clientX), true);
      else this.onTime();
    };
    el.addEventListener('pointerup', finish);
    el.addEventListener('pointercancel', finish);
    el.addEventListener('lostpointercapture', finish);
    el.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft') (e.preventDefault(), this.skip(-SKIP_SECS));
      if (e.key === 'ArrowRight') (e.preventDefault(), this.skip(SKIP_SECS));
    });
    return { el, canvas, played, knob, tip };
  }

  // ----- loading -----

  /** Opens a stream in the player. */
  load(info, playId = null) {
    this.unload(false);
    this.info = info;
    this.firstFrameSeen = false;
    this.stalled = true;
    this.loadedAt = performance.now();
    this.firstFrameMs = null;
    this.lastSeekMs = null;
    this.lastPosition = null;
    this.receivedAtLoad = null;
    this.noDataReported = false;
    this.duration = 0;
    this.mediaError = null;
    this.subtitleList = null;
    this.locals = [];
    this.tracks.clear();
    this.subtitle = null;
    this.lastSubtitle = null;
    this.subtitlePanel = 'tracks';
    this.downEwma = new Ewma(3);
    this.upEwma = new Ewma(3);
    this.el.classList.toggle('audio', info.kind === 'audio');
    this.el.classList.remove('fill-picture');
    this.nowPlaying.hidden = info.kind !== 'audio';
    if (info.kind === 'audio') {
      replace(this.nowPlaying, h('div.disc', null, h('div.art', null, icon(ICONS.music, { size: 48 })), h('h2', null, info.fileName), h('p', null, info.torrentName)));
    }
    replace(this.top, h('span.title', { title: info.fileName }, info.fileName), info.torrentName && info.torrentName !== info.fileName ? h('span.torrent-name', null, '· ', info.torrentName) : null, h('span.spacer'));
    if (info.kind === 'video' && this.onSwitchCopy) {
      this.top.append(h('button.btn.secondary.small', { type: 'button', onclick: () => this.onSwitchCopy(info) },
        info.offlineOnly ? 'Stream another copy' : 'Switch copy'));
    }
    this.onTop?.(this.top, info);
    this.statsTimer = setInterval(() => this.pollStats(), STATS_MS);
    this.pollStats();
    if (this.native) return this.loadNative(info, playId);
    this.video.defaultPlaybackRate = this.settings().playback.defaultSpeed;
    this.video.src = info.url;
    this.video.load();
    const resume = info.resumePositionSecs;
    // Chosen on the title page (Resume, or Play from start): not asked again.
    if (resume !== null && resume > 0 && !info.resumeChosen) this.showResume(resume);
    else this.resumeFrom(resume ?? 0);
    this.reportTimer = setInterval(() => this.report(), REPORT_MS);
    this.manualSubtitle = false;
    this.defaultSubtitleChoice = null;
    this.loadSubtitleList();
    // The audio check reads the file too. Once the video has opened, the bytes it reads are on
    // disk: it neither waits on the swarm nor competes with the start for the connection.
    const audioWhenOpen = () => this.info === info && this.setupAudio(info);
    if (this.video.readyState >= 1) audioWhenOpen();
    else this.video.addEventListener('loadedmetadata', audioWhenOpen, { once: true });
    this.renderCenter();
    this.renderControls();
    this.showControls();
  }

  // ----- the TV's own player (Android TV) -----

  loadNative(info, playId) {
    this.el.classList.add('native');
    this.nativeEnded = false;
    this.nativePosition = info.resumePositionSecs ?? 0;
    if (!this.playNative(info, this.nativePosition, playId)) this.renderCenter();
  }

  /**
   * The TV's player opens the moment Play is pressed, saying "Opening…", and takes the video as
   * soon as the stream is ready: building it overlaps finding the torrent's peers. `playId` is
   * the press, so a later one is never confused with it.
   */
  prepareNative(playId, title) {
    if (!this.native?.prepare) return;
    this.pendingPlayId = playId;
    this.native.prepare(JSON.stringify({ playId, title }));
  }

  /** That press came to nothing (the start failed): its waiting player closes. */
  cancelNative(playId) {
    if (this.pendingPlayId !== playId) return;
    this.pendingPlayId = null;
    this.nativePlayId = null;
    this.nativeOpen = false;
    this.native?.cancel?.(playId);
  }

  /** Opens (or reopens) the stream in the TV's player at `positionSecs`. */
  playNative(info, positionSecs, playId = null, resumeCurrent = false) {
    // Preparing, going Back and receiving the stream are independent. Only the outstanding
    // press can fill its waiting activity. The Resume button opens a fresh visit of its own.
    if (playId != null && this.native.prepare && playId !== this.pendingPlayId) return false;
    if (this.viewHidden) {
      if (playId != null) this.cancelNative(playId);
      return false;
    }
    const sessionId = playId ?? this.nextResumeId--;
    this.pendingPlayId = null;
    this.nativePlayId = sessionId;
    this.nativePosition = positionSecs;
    this.nativeEnded = false;
    this.mediaError = null;
    this.nativeOpen = true;
    this.renderCenter();
    const { defaultSpeed, subtitlesByDefault } = this.settings().playback;
    this.native.play(JSON.stringify({
      playId: sessionId, streamId: info.streamId, url: info.url, title: info.fileName, resumePositionSecs: positionSecs, resumeCurrent,
      canUndoCopy: Boolean(info.canUndoCopy), video: info.kind === 'video', offlineOnly: info.offlineOnly === true,
      smartPlayback: this.settings().playback.switchDeadCopies === true,
      defaultSpeed, subtitlesByDefault, audioLanguage: this.settings().search?.audioLanguage ?? '',
      subtitleLanguages: navigator.languages, subtitles: this.nativeSubtitles(info),
    }));
    return true;
  }

  /** Back to the video after leaving the TV's player, where it was left. */
  resumeNative(playId = null) {
    if (!this.native || !this.info || (playId == null && (this.nativeOpen || this.pendingPlayId != null))) return false;
    const resumeCurrent = !this.nativeEnded;
    return this.playNative(this.info, resumeCurrent ? this.nativePosition : 0, playId, resumeCurrent);
  }

  /**
   * The video's own subtitle files, the one to show first marked `selected`, as addresses on
   * the stream server, which serves each as SRT once it is in: the TV's player loads them
   * itself and starts the video without waiting for them.
   */
  nativeSubtitles(info) {
    if (!Array.isArray(info.subtitles)) return [];
    this.subtitleList = { files: info.subtitles, embedded: [] };
    const urls = new Map(info.subtitles.map((f) => [`file:${f.fileIndex}`, f.url]));
    const options = this.options().filter((o) => o.enabled && o.id.startsWith('file:') && urls.get(o.id));
    const first = initialSubtitle(options, rememberedSubtitle(), this.settings().playback.subtitlesByDefault, navigator.languages);
    const picked = [
      ...options.filter((o) => o.id === first),
      ...options.filter((o) => o.id !== first && o.group === 'video'),
      ...options.filter((o) => o.id !== first && o.group !== 'video'),
    ].slice(0, MAX_NATIVE_SUBTITLES);
    return picked.map((o) => ({ label: o.label, language: o.language, selected: o.id === first, forced: Boolean(o.forced && o.group === 'video'), url: urls.get(o.id) }));
  }

  /** What the TV's player reports: `{ type, streamId, positionSecs, durationSecs, message? }`. */
  handleNative(ev) {
    // Back pressed on the player while it was still opening: the viewer left this Play.
    if (ev?.type === 'closed' && ev.playId != null && ev.playId === this.pendingPlayId) {
      this.pendingPlayId = null;
      this.nativeOpen = false;
      this.nativePlayId = null;
      this.onLeave?.();
      return;
    }
    const info = this.info;
    if (!info || !ev || !this.nativeOpen || ev.streamId !== info.streamId) return;
    if (this.nativePlayId != null && ev.playId != null && ev.playId !== this.nativePlayId) return;
    if (this.pendingPlayId != null && ev.type !== 'closed') return;
    if (Number.isFinite(ev.durationSecs) && ev.durationSecs > 0) this.duration = ev.durationSecs;
    if (Number.isFinite(ev.positionSecs)) this.nativePosition = ev.positionSecs;
    if (ev.type === 'switchCopy') return this.onSwitchCopy?.(info);
    if (ev.type === 'undoCopy') return this.onUndoCopy?.();
    if (ev.type === 'firstFrame') this.onFirstFrame();
    else if (ev.type === 'ended') {
      this.nativeEnded = true;
      this.onEnded();
    } else if (ev.type === 'nodata') {
      // The native player is still waiting. It will close if the app selects another copy.
      if (!this.noDataReported) {
        this.noDataReported = true;
        this.onNoData?.(info, { peers: this.stats?.peersLive ?? 0, receivedBytes: 0 });
      }
      return;
    } else if (ev.type === 'error') {
      // The TV's player closes after an error, and this view with it: the message goes in a toast.
      this.mediaError = ev.message || 'The TV could not play this file.';
      this.stalled = false;
      this.onError(new Error(this.mediaError));
    } else if (ev.type === 'closed') {
      const left = this.nativeOpen && !this.nativeEnded;
      this.nativeOpen = false;
      this.renderCenter();
      if (left && this.pendingPlayId == null) this.onLeave?.();
      return;
    }
    this.renderCenter();
  }

  /** The middle of the view while the TV's player has the video, or after it closed. */
  renderNativeCenter() {
    let key;
    let content;
    if (this.mediaError) {
      key = `error:${this.mediaError}`;
      content = h('div.loading', { role: 'alert' }, this.mediaError);
    } else if (this.nativeOpen && !this.firstFrameSeen) {
      const s = this.stats;
      const msg = loadingMessage({ firstFrameSeen: false, stalled: true, hasData: (s?.fileDownloaded ?? 0) > 0, bufferedSecs: this.bufferedSecs(), peers: s?.peersLive ?? 0 });
      key = `loading:${msg}`;
      content = h('div.loading', null, h('span.spinner'), msg ?? 'Opening…');
    } else if (this.nativeOpen) {
      key = 'open';
      content = h('div.loading', null, 'Playing on the TV');
    } else if (this.nativeEnded) {
      const next = this.nextItem();
      key = next ? 'ended-next' : 'ended';
      content = h('div.playback-ended', null,
        h('button.btn.primary.native-resume', { type: 'button', onclick: () => this.resumeNative() }, 'Replay'),
        next ? h('button.btn.secondary', { type: 'button', onclick: () => this.onNext() }, 'Next') : null,
        h('button.btn.secondary', { type: 'button', onclick: () => this.onLeave?.() }, 'Back'));
    } else {
      key = 'closed';
      content = h(
        'button.btn.primary.native-resume',
        { type: 'button', onclick: () => this.resumeNative() },
        icon(ICONS.play, { size: 20 }),
        this.nativePosition > 0 ? ` Resume from ${formatTime(this.nativePosition)}` : ' Play',
      );
    }
    if (key === this.nativeCenter) return;
    this.nativeCenter = key;
    replace(this.center, content);
    if ((key === 'closed' || key.startsWith('ended')) && this.upNext.hidden && this.el.closest('.view.active')) this.center.querySelector('button')?.focus();
  }

  // ----- audio the built-in player cannot decode -----

  /**
   * Asks which audio track plays and whether it needs converting. Dolby and DTS tracks play
   * through FFmpeg as converted audio next to the video; without FFmpeg the viewer is told
   * why there is no sound.
   */
  async setupAudio(info, { retry = false } = {}) {
    if (this.info !== info || this.audioProbeInFlight === info) return;
    this.audioProbeInFlight = info;
    if (retry) {
      this.audioInfo = null;
      this.renderControls();
    }
    let a;
    try {
      const languages = [this.settings().search?.audioLanguage, ...navigator.languages].filter(Boolean);
      a = await this.api.streamAudio(info.streamId, languages);
    } catch {
      if (this.info === info) {
        this.audioInfo = { tracks: [], probed: false, error: true, retryAudio: true };
        this.renderControls();
      }
      return;
    } finally {
      if (this.audioProbeInFlight === info) this.audioProbeInFlight = null;
    }
    if (this.info !== info) return;
    this.audioInfo = a;
    this.report();
    this.refreshDefaultSubtitle();
    const preferred = a.chosen === null ? null : a.tracks[a.chosen];
    const fallback = this.defaultAudioTrack();
    if (preferred && this.canPlayAudioTrack(preferred)) this.chooseAudioTrack(preferred.n);
    else if (fallback && this.canPlayAudioTrack(fallback)) this.chooseAudioTrack(fallback.n);
    else if (fallback) {
      this.audioTrack = fallback.n;
      this.showNotice(`No sound: this video's audio is ${fallback.codecLabel}, which the built-in player cannot decode. Install FFmpeg (for example: winget install Gyan.FFmpeg), restart Torflix, and it converts the audio as it plays.`);
    } else if (!a.probed && !a.ffmpeg) {
      clearTimeout(this.silentTimer);
      this.silentTimer = setTimeout(() => this.checkSilent(info), 1000);
    }
    this.renderControls();
  }

  defaultAudioTrack() {
    const tracks = this.audioInfo?.tracks ?? [];
    return tracks.find((t) => t.default) ?? tracks[0];
  }

  canPlayAudioTrack(track) {
    return (track === this.defaultAudioTrack() && track.decodes) || Boolean(this.audioInfo.url && track.n <= 64);
  }

  chooseAudioTrack(n) {
    const audio = this.audioInfo;
    const track = audio?.tracks[n];
    if (!track || n === this.audioTrack || !this.canPlayAudioTrack(track)) return;
    this.audioSync?.stop();
    this.audioSync = null;
    this.audioTrack = n;
    this.notice.hidden = true;
    this.top.querySelector('.audio-note')?.remove();
    if (track !== this.defaultAudioTrack() || !track.decodes) {
      this.audioSync = new AudioSync(this.video, (t) => `${audio.url}?t=${t.toFixed(3)}&track=${n}`, () => {
        this.audioSync = null;
        const fallback = this.defaultAudioTrack();
        this.audioTrack = fallback?.decodes ? fallback.n : null;
        this.top.querySelector('.audio-note')?.remove();
        this.applyVolume();
        this.renderControls();
        this.showNotice(fallback?.decodes ? 'Audio conversion stopped. Playing the default audio track.' : 'Audio conversion stopped. Choose an audio track to retry.');
      });
      this.audioSync.start();
      this.top.querySelector('.spacer')?.before(h('span.audio-note', { title: `${track.label}: converted to AAC by FFmpeg as it plays` }, `· ${track.codecLabel} audio, converted`));
    }
    this.applyVolume();
    this.renderControls();
  }

  checkSilent(info) {
    if (this.info !== info) return;
    const v = this.video;
    if (v.currentTime < SILENT_CHECK_SECS || v.paused) {
      this.silentTimer = setTimeout(() => this.checkSilent(info), 1000);
      return;
    }
    if (info.kind === 'video' && v.webkitAudioDecodedByteCount === 0) {
      this.showNotice('No sound could be decoded. If this video has Dolby or DTS audio (common in WEB-DL and BluRay releases), install FFmpeg (for example: winget install Gyan.FFmpeg) and restart Torflix: it converts that audio as the video plays.');
    }
  }

  showNotice(text) {
    replace(this.notice, h('span', null, text), h('button.notice-close', { type: 'button', 'aria-label': 'Dismiss', onclick: () => (this.notice.hidden = true) }, '×'));
    this.notice.hidden = false;
  }

  /** Applies the player's volume to whichever element makes the sound, and remembers it. */
  applyVolume() {
    if (this.audioSync) {
      this.video.muted = true;
      this.audioSync.setVolume(this.volume, this.muted);
    } else {
      this.video.volume = this.volume;
      this.video.muted = this.muted;
    }
    try {
      localStorage.setItem('tp.volume', String(this.volume));
      localStorage.setItem('tp.muted', this.muted ? '1' : '0');
    } catch {
      // storage unavailable
    }
    const silent = this.muted || this.volume === 0;
    if (this.volumeSlider) this.volumeSlider.value = String(this.muted ? 0 : this.volume);
    if (this.muteButton) {
      this.muteButton.setAttribute('aria-label', silent ? 'Unmute' : 'Mute');
      replace(this.muteButton, icon(silent ? ICONS.muted : ICONS.volume));
    }
  }

  /** Closes the player's view of the stream (the stream itself is the shell's to stop). */
  unload(clearInfo = true) {
    // Only this stream's player: a newer one may already be opening for the next video.
    if (this.nativeOpen) (this.native.stopStream ? this.native.stopStream(this.info?.streamId ?? -1) : this.native.stop());
    this.nativeOpen = false;
    this.nativePlayId = null;
    this.nativeEnded = false;
    this.nativeCenter = null;
    this.el.classList.remove('native');
    clearInterval(this.statsTimer);
    clearInterval(this.reportTimer);
    this.statsTimer = null;
    this.reportTimer = null;
    this.countdown.cancel();
    this.hideUpNext();
    this.resume.hidden = true;
    this.report();
    this.positionReady = false;
    this.pendingStart = null;
    this.pauseOnStart = false;
    this.pendingStats = null;
    this.audioSync?.stop();
    this.audioSync = null;
    this.audioInfo = null;
    this.audioTrack = null;
    clearTimeout(this.silentTimer);
    this.notice.hidden = true;
    this.top.querySelector('.audio-note')?.remove();
    this.video.pause();
    this.video.removeAttribute('src');
    this.video.load();
    this.applyVolume();
    for (const t of this.tracks.values()) {
      t.mode = 'hidden';
      while (t.cues?.length) t.removeCue(t.cues[0]);
      t.mode = 'disabled';
      t.oncuechange = null;
      this.reusableTracks.push(t);
    }
    this.tracks.clear();
    this.subtitleRequest += 1;
    clear(this.subLayer);
    this.stats = null;
    if (clearInfo) {
      this.info = null;
      clear(this.top);
      this.renderCenter();
      this.renderControls();
    }
  }

  get active() {
    return this.info !== null;
  }

  /** Leaving the Playing view: pause, remember whether it played. */
  hide() {
    this.closeMediaMenu?.();
    this.viewHidden = true;
    this.wasPlayingBeforeHide = this.active && !this.video.ended && (!this.video.paused || (this.pendingStart != null && !this.pauseOnStart));
    if (this.active) this.video.pause();
    this.countdown.cancel();
    this.hideUpNext();
  }

  /** Back to the Playing view: pick up where it was. */
  reveal() {
    this.viewHidden = false;
    // On a TV, the remote lands on Resume.
    if (this.native) return this.center.querySelector('.native-resume')?.focus();
    if (this.active && this.wasPlayingBeforeHide && this.pendingStart == null && this.resume.hidden) this.video.play().catch(() => {});
    this.showControls();
  }

  // ----- playback -----

  async phoneCommand({ command, streamId, seconds, volume }) {
    if (!this.active || this.info?.streamId !== streamId) return false;
    if (this.native) {
      // The native activity handles its own controls while open. Here the TV is
      // on the catalogue or the resume screen with an existing stream.
      if (command === 'play' || command === 'playPause') return !this.nativeOpen && this.resumeNative();
      return command === 'pause' && !this.nativeOpen;
    }
    if (command === 'play' || command === 'playPause') {
      if (this.viewHidden) return false;
      // Acknowledge the command when accepted. play() can wait for the swarm
      // beyond the remote's deadline. Playback reports carry the actual state.
      if (command === 'playPause' || !this.resume.hidden || this.video.paused || this.video.ended) this.togglePlay();
    } else if (command === 'pause') {
      if (this.pendingStart != null) this.pauseOnStart = true;
      this.wasPlayingBeforeHide = false;
      this.video.pause();
    } else if (command === 'setVolume') {
      this.setVolume(volume);
    } else if (command === 'volumeUp' || command === 'volumeDown') {
      this.setVolume((this.muted ? 0 : this.volume) + (command === 'volumeUp' ? 0.1 : -0.1));
    } else if (command === 'audioTracks' || command === 'subtitles') {
      if (this.viewHidden) return false;
      const control = command === 'audioTracks' ? 'Audio tracks' : 'Subtitles';
      const trigger = this.controlsRow.querySelector(`[data-player-control="${control}"]`);
      if (!trigger) return false;
      this.showControls(true);
      if (trigger.getAttribute('aria-expanded') !== 'true') trigger.click();
    } else {
      if (!this.duration) return false;
      if (command === 'seek') this.scrubTo(Math.min(1, seconds / this.duration), true);
      else if (command === 'rewind10' || command === 'forward10') this.skip(command === 'rewind10' ? -10 : 10);
      else return false;
    }
    this.report({ pauseChange: command === 'pause' });
    return true;
  }

  togglePlay() {
    if (!this.active) return;
    if (this.viewHidden) {
      this.wasPlayingBeforeHide = true;
      return;
    }
    if (this.countdown.running) this.cancelUpNext();
    this.pauseOnStart = false;
    if (!this.resume.hidden) return this.resumeFrom(this.pendingResume);
    if (this.pendingStart != null) return;
    if (this.video.paused || this.video.ended) this.video.play().catch(() => {});
    else this.video.pause();
  }

  skip(secs) {
    if (!this.active || !this.duration) return;
    if (this.countdown.running) this.cancelUpNext();
    this.video.currentTime = Math.min(this.duration, Math.max(0, this.video.currentTime + secs));
    this.showControls();
  }

  scrubTo(fraction, commit) {
    if (!this.duration) return;
    const t = fraction * this.duration;
    this.seek.played.style.width = `${fraction * 100}%`;
    this.seek.knob.style.left = `${fraction * 100}%`;
    if (commit) {
      if (this.countdown.running) this.cancelUpNext();
      this.video.currentTime = t;
      this.showControls();
    }
  }

  setRate(rate) {
    this.video.playbackRate = rate;
  }

  toggleMute() {
    if (this.volume === 0) {
      this.volume = 0.5;
      this.muted = false;
    } else this.muted = !this.muted;
    this.applyVolume();
    this.report();
  }

  setVolume(v) {
    this.volume = Math.min(1, Math.max(0, v));
    if (v > 0) this.muted = false;
    this.applyVolume();
    this.report();
  }

  toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else this.stage.requestFullscreen().catch(() => {});
  }

  toggleDebug() {
    if (!this.settings().advanced.debugOverlay) return;
    this.debugOn = !this.debugOn;
    this.debug.hidden = !this.debugOn;
    this.renderDebug();
  }

  /** Keyboard shortcuts; returns true when handled. */
  handleKey(e) {
    if (!this.active) return false;
    const k = e.key;
    if (e.target?.closest?.('.media-options')) return false;
    if (k === ' ' && e.target?.closest?.('.controls button')) return false;
    if (k === ' ' || k === 'k' || k === 'K') this.togglePlay();
    else if (k === 'ArrowLeft') this.skip(-SKIP_SECS);
    else if (k === 'ArrowRight') this.skip(SKIP_SECS);
    else if (k === 'j' || k === 'J') this.skip(-BIG_SKIP_SECS);
    else if (k === 'l' || k === 'L') this.skip(BIG_SKIP_SECS);
    else if (k === 'ArrowUp') this.setVolume(Math.min(1, this.volume + 0.05));
    else if (k === 'ArrowDown') this.setVolume(Math.max(0, this.volume - 0.05));
    else if (k === 'f' || k === 'F') this.toggleFullscreen();
    else if (k === 'm' || k === 'M') this.toggleMute();
    else if (!this.native && (k === 'a' || k === 'A')) {
      const control = this.controlsRow?.querySelector('[data-player-control="Audio tracks"]');
      if (!control) return false;
      control.click();
    } else if (k === 'c' || k === 'C') this.chooseSubtitle(toggledSubtitle(this.options(), this.subtitle, this.lastSubtitle, navigator.languages));
    else if (k === 'd' || k === 'D') this.toggleDebug();
    else if (k === 'N' && e.shiftKey) this.onNext();
    else if (k === 'P' && e.shiftKey) this.onPrev();
    else if (k === 'Escape') {
      if (this.countdown.running) this.cancelUpNext();
      else if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      else return false;
    } else if (/^[0-9]$/.test(k) && this.duration) this.video.currentTime = (Number(k) / 10) * this.duration;
    else if (k === '<' || k === ',') this.setRate(RATES[Math.max(0, RATES.indexOf(this.video.playbackRate) - 1)] ?? 1);
    else if (k === '>' || k === '.') this.setRate(RATES[Math.min(RATES.length - 1, RATES.indexOf(this.video.playbackRate) + 1)] ?? 1);
    else return false;
    this.showControls();
    return true;
  }

  // ----- events -----

  onMeta() {
    this.duration = Number.isFinite(this.video.duration) ? this.video.duration : 0;
    this.seek.el.setAttribute('aria-valuemax', String(Math.floor(this.duration)));
    if (this.pendingStart !== null) this.resumeFrom(this.pendingStart);
    this.report();
    this.renderControls();
  }

  onFirstFrame() {
    if (this.firstFrameSeen) return;
    this.firstFrameSeen = true;
    rememberPlayback(this.info, 'started');
    this.firstFrameMs = Math.round(performance.now() - this.loadedAt);
    this.stalled = false;
    this.renderCenter();
    this.report();
  }

  onTime() {
    if (!this.duration || this.seek.el.classList.contains('dragging')) return;
    const f = this.video.currentTime / this.duration;
    this.seek.played.style.width = `${f * 100}%`;
    this.seek.knob.style.left = `${f * 100}%`;
    this.seek.el.setAttribute('aria-valuenow', String(Math.floor(this.video.currentTime)));
    this.seek.el.setAttribute('aria-valuetext', `${formatTime(this.video.currentTime)} of ${formatTime(this.duration)}`);
    if (this.timeEl) this.timeEl.textContent = `${formatTime(this.video.currentTime)} / ${formatTime(this.duration)}`;
  }

  async onMediaError() {
    if (!this.info) return;
    const info = this.info;
    const code = this.video.error?.code;
    // A stream that no longer exists answers 404, which reads as "not supported": say so plainly.
    const alive = await this.api.streamStats(info.streamId).then(() => true, (err) => err?.kind !== 'noSuchStream');
    if (this.info !== info) return;
    if (!alive) {
      this.mediaError = 'This video was stopped.';
      this.stalled = false;
      return this.renderCenter();
    }
    // An address that answers "not found" also reads as "not supported": in a browser that is
    // a page without its service worker, and another copy would fail the same way.
    if (code === 4) {
      const status = await fetch(info.url, { method: 'HEAD' }).then((res) => res.status, () => 0);
      if (this.info !== info) return;
      if (status === 404) {
        this.mediaError = 'This page cannot reach its own video player. Reload the page (F5), then press play again.';
        this.stalled = false;
        return this.renderCenter();
      }
    }
    // A file this player cannot decode: the app may know a copy it can.
    if ((code === 4 || code === 3) && this.onUnplayable?.(info)) return;
    const msg =
      code === 4
        ? 'The built-in player cannot play this file: its container or codec is not supported. Try a release marked “plays in built-in player” (MP4 or WebM with H.264/VP9/AV1 and AAC/Opus audio).'
        : code === 3
          ? 'The video could not be decoded. Its codec may not be supported by the built-in player.'
          : code === 2
            ? 'The stream was interrupted. Press play to try again.'
            : 'Playback failed.';
    this.mediaError = msg;
    this.stalled = false;
    this.renderCenter();
  }

  async pollStats() {
    if (!this.info || this.pendingStats) return;
    const request = this.api.streamStats(this.info.streamId);
    this.pendingStats = request;
    let s;
    try {
      s = await request;
      if (this.pendingStats !== request) return;
    } catch {
      return;
    } finally {
      if (this.pendingStats === request) this.pendingStats = null;
    }
    this.stats = s;
    this.checkNoData(s);
    this.downRate = this.downEwma.next(s.downloadBps);
    this.upRate = this.upEwma.next(s.uploadBps);
    this.drawPieces();
    this.renderStatus();
    this.renderCenter();
    if (this.debugOn) this.renderDebug();
  }

  /** Tells the app when this copy has sent nothing since it opened (no frame, almost no bytes). */
  checkNoData(s) {
    if (this.native || this.noDataReported || !this.onNoData || this.info?.offlineOnly) return;
    const v = this.video;
    const now = performance.now();
    this.receivedAtLoad ??= s.fileDownloaded ?? 0;
    if (this.viewHidden || v.paused || v.seeking || v.ended || this.lastPosition !== v.currentTime) {
      this.lastPosition = v.currentTime;
      this.lastMovement = now;
      return;
    }
    if (this.firstFrameSeen) {
      if (now - this.lastMovement < 15_000 || v.readyState >= 3) return;
      this.noDataReported = true;
      this.onNoData(this.info, { stalled: true });
      return;
    }
    const receivedBytes = (s.fileDownloaded ?? 0) - this.receivedAtLoad;
    if (!sendsNothing({ elapsedMs: now - this.lastMovement, firstFrame: this.firstFrameSeen, receivedBytes })) return;
    this.noDataReported = true;
    this.onNoData(this.info, { peers: s.peersLive ?? 0, receivedBytes });
  }

  report(extra = {}) {
    // The TV's player reports its own position.
    if (!this.info || this.native) return;
    const tracks = this.audioInfo?.tracks ?? [];
    const supported = tracks.filter((track) => this.canPlayAudioTrack(track)).length;
    const audioState = !this.audioInfo ? 'loading' : supported > 1 ? 'multiple' : supported ? 'available' :
      tracks.length ? 'unsupported' : this.audioInfo.probed ? 'missing' : 'unknown';
    const state = {
      hasAudioTracks: supported > 0, audioState,
      volume: this.muted ? 0 : this.volume,
    };
    if (this.positionReady || extra.pauseChange) state.paused = this.video.paused || this.video.ended;
    if (this.positionReady && (!this.video.seeking || extra.seek)) Object.assign(state, {
      positionSecs: this.video.currentTime,
      durationSecs: this.duration,
      playing: !this.video.paused && !this.video.ended && !this.stalled,
      playbackRate: this.video.playbackRate,
      sampledAtMs: performance.now(),
      ended: extra.ended === true,
      seek: extra.seek === true,
      firstFrameMs: this.firstFrameMs ?? undefined,
      lastSeekMs: this.lastSeekMs ?? undefined,
    });
    this.api
      .reportPlayback(this.info.streamId, state)
      .catch(() => {});
  }

  // ----- subtitles -----

  options() {
    return subtitleOptions(this.subtitleList, this.locals, this.audioInfo?.embedded, this.audioInfo?.ffmpeg);
  }

  pickSubtitleFile() {
    const info = this.info;
    if (!info) return;
    const input = this.subtitleFile;
    input.onchange = () => {
      const file = input.files?.[0];
      input.value = '';
      input.onchange = null;
      if (file && this.info === info) this.importSubtitle(file);
    };
    input.click();
  }

  async importSubtitle(file) {
    const info = this.info;
    if (!info) return;
    const problem = checkSubtitleFile(file);
    if (problem) return this.onError(new Error(problem));
    this.manualSubtitle = true;
    const request = ++this.subtitleRequest;
    try {
      const cues = await this.api.parseSubtitles(new Uint8Array(await file.arrayBuffer()), file.name);
      if (this.info !== info || this.subtitleRequest !== request) return;
      if (!cues.cues.length) throw new Error('This subtitle file did not contain any readable cues.');
      const id = `local:${this.locals.length + 1}`;
      this.locals.push({ id, name: file.name, cues });
      await this.chooseSubtitle(id);
    } catch (err) {
      if (this.info === info && this.subtitleRequest === request) this.onError(err);
    }
  }

  refreshDefaultSubtitle() {
    if (this.manualSubtitle) return;
    const choice = initialSubtitle(this.options(), rememberedSubtitle(), this.settings().playback.subtitlesByDefault, navigator.languages);
    if (!choice || choice === this.defaultSubtitleChoice) return;
    this.defaultSubtitleChoice = choice;
    if (choice !== this.subtitle) return this.chooseSubtitle(choice, false);
  }

  async loadSubtitleList() {
    const info = this.info;
    try {
      const list = await this.api.streamSubtitles(info.streamId);
      if (this.info !== info) return;
      this.subtitleList = list;
      this.refreshDefaultSubtitle();
      this.renderControls();
    } catch {
      // no subtitles
    }
  }

  async chooseSubtitle(id, remember = true) {
    const info = this.info;
    const option = this.options().find((o) => o.id === id);
    if (!info || (id !== null && !option?.enabled)) return;
    if (remember) this.manualSubtitle = true;
    const request = ++this.subtitleRequest;
    if (id === null) {
      for (const track of this.tracks.values()) track.mode = 'disabled';
      this.subtitle = null;
      if (remember) rememberSubtitle(null);
      this.renderControls();
      this.renderCues();
      return;
    }
    let track = this.tracks.get(id);
    if (!track) {
      let cues;
      try {
        if (id.startsWith('file:')) cues = await this.api.loadSubtitles(info.streamId, Number(id.slice(5)));
        else if (id.startsWith('embedded:')) cues = await this.api.loadSubtitleTrack(info.streamId, Number(id.slice(9)));
        else cues = this.locals.find((l) => l.id === id)?.cues;
        if (!cues?.cues.length) throw new Error('This subtitle track did not contain any readable cues.');
      } catch (err) {
        if (this.info !== info || this.subtitleRequest !== request) return;
        this.onError(err);
        return;
      }
      if (this.info !== info || this.subtitleRequest !== request) return;
      track = this.reusableTracks.pop() ?? this.video.addTextTrack('subtitles', option.label, option.language || undefined);
      addCues(track, cues.cues);
      track.oncuechange = () => this.renderCues();
      this.tracks.set(id, track);
    }
    // Commit the selection after its cues are ready. Keep the previous track on failure.
    for (const previous of this.tracks.values()) previous.mode = 'disabled';
    this.subtitle = id;
    // Hidden: the browser keeps time and reports the active cues; the player draws them.
    track.mode = 'hidden';
    this.lastSubtitle = id;
    if (remember) rememberSubtitle(option);
    this.renderControls();
    this.renderCues();
  }

  setSubtitleStyle(key, value) {
    this.subtitleStyle = subtitleStyle({ ...this.subtitleStyle, [key]: value });
    this.applySubtitleStyle();
    try {
      localStorage.setItem('tp.subtitleStyle', JSON.stringify(this.subtitleStyle));
    } catch {
      // Apply the preference for this session even when storage is unavailable.
    }
  }

  applySubtitleStyle(layer = this.subLayer) {
    const { colour, ...style } = this.subtitleStyle;
    Object.assign(layer.dataset, style);
    layer.style.setProperty('--subtitle-colour', colour);
  }

  /** Draws the active subtitle lines (as plain text) in the player's subtitle layer. */
  renderCues() {
    const track = this.subtitle === null ? null : this.tracks.get(this.subtitle);
    if (!track || track.mode === 'disabled' || !track.activeCues) return clear(this.subLayer);
    const lines = [...track.activeCues].sort((a, b) => a.startTime - b.startTime).map((c) => c.plainText ?? c.text);
    replace(this.subLayer, lines.map((text) => h('span.subtitle-line', null, text)));
  }

  // ----- overlays -----

  showResume(secs) {
    this.pendingResume = secs;
    replace(
      this.resume,
      h('p.eyebrow', null, 'Continue watching'),
      h('p.headline', null, `You stopped at ${formatTime(secs)}.`),
      h(
        'div.buttons',
        null,
        h('button.btn.primary', { type: 'button', onclick: () => this.resumeFrom(secs) }, `Resume from ${formatTime(secs)}`),
        h('button.btn.secondary', { type: 'button', onclick: () => this.resumeFrom(0) }, 'Start over'),
      ),
    );
    this.resume.hidden = false;
    this.resume.querySelector('button')?.focus();
  }

  resumeFrom(secs) {
    this.resume.hidden = true;
    // Apply the chosen position on this stream's metadata, before recording progress.
    if (this.video.readyState < 1) {
      this.pendingStart = secs;
      return;
    }
    this.pendingStart = null;
    if (this.video.currentTime !== secs) this.video.currentTime = secs;
    this.positionReady = true;
    if (this.pauseOnStart) return;
    if (this.viewHidden) this.wasPlayingBeforeHide = true;
    else this.video.play().catch(() => {});
  }

  /** Shows the "Up next" card and starts the countdown. */
  atEnd() {
    return this.native ? this.nativeEnded : this.video.ended;
  }

  showUpNext(next) {
    this.upNextFocus = document.activeElement;
    this.nextCount = h('span.count');
    const cancel = h('button.btn.secondary', { type: 'button', onclick: () => this.cancelUpNext() }, 'Cancel (Esc)');
    replace(this.upNext,
      h('p.eyebrow', null, 'Up next in ', this.nextCount, ' s'),
      h('p.headline', { title: next.title }, next.title),
      h('div.buttons', null,
        h('button.btn.primary', { type: 'button', onclick: () => { this.cancelUpNext(); this.onNext(); } }, 'Play now'), cancel));
    this.upNext.hidden = false;
    this.countdown.start();
    cancel.focus({ preventScroll: true });
  }

  cancelUpNext() {
    const previous = this.upNextFocus;
    this.countdown.cancel();
    this.hideUpNext();
    const focus = this.nativeEnded ? this.center.querySelector('button') : previous;
    if (focus?.isConnected && focus !== document.body) focus.focus({ preventScroll: true });
    else this.controls.querySelector('button')?.focus();
  }

  hideUpNext() {
    this.upNext.hidden = true;
    this.nextCount = null;
    this.upNextFocus = null;
    clear(this.upNext);
  }

  renderUpNext(left) {
    if (this.nextCount) this.nextCount.textContent = String(left);
  }

  // ----- rendering -----

  showControls(keep = false) {
    this.el.classList.add('controls-visible');
    this.el.classList.remove('hide-cursor');
    if (!keep) this.scheduleHide();
    else clearTimeout(this.hideTimer);
  }

  scheduleHide(ms = HIDE_CONTROLS_MS) {
    clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => {
      if (!this.active || this.video.paused || this.menuOpen || this.controls.matches(':hover') || this.controls.querySelector(':focus-visible')) return;
      this.el.classList.remove('controls-visible');
      if (this.info?.kind !== 'audio') this.el.classList.add('hide-cursor');
    }, ms);
  }

  renderCenter() {
    if (!this.active) {
      this.nativeCenter = null;
      return clear(this.center);
    }
    if (this.native) return this.renderNativeCenter();
    if (this.mediaError) return replace(this.center, h('div.loading', { role: 'alert' }, this.mediaError));
    const s = this.stats;
    const msg = loadingMessage({
      firstFrameSeen: this.firstFrameSeen,
      stalled: this.stalled && !this.video.paused,
      hasData: (s?.fileDownloaded ?? 0) > 0,
      bufferedSecs: this.bufferedSecs(),
      peers: s?.peersLive ?? 0,
    });
    if (msg) return replace(this.center, h('div.loading', null, h('span.spinner'), msg));
    if (this.video.paused && this.resume.hidden && !this.video.ended) return replace(this.center, h('button.big-play', { type: 'button', 'aria-label': 'Play', onclick: () => this.togglePlay() }, icon(ICONS.play, { size: 34 })));
    clear(this.center);
  }

  bufferedSecs() {
    const s = this.stats;
    if (!s) return null;
    return bufferedSeconds(s.bufferedSecs, s.bufferedBytes, s.fileLength, this.duration);
  }

  renderStatus() {
    if (!this.statusEl || !this.stats) return;
    const s = this.stats;
    if (s.offlineOnly) return replace(this.statusEl, h('span', null, 'Playing offline'));
    const secs = this.bufferedSecs();
    const health = bufferHealth(secs, this.stalled && !this.video.paused && this.firstFrameSeen);
    const eta = s.downloadingForOffline && s.fileDownloaded < s.fileLength ? etaSeconds(s.fileLength - s.fileDownloaded, this.downRate ?? 0) : null;
    replace(
      this.statusEl,
      h('span', { title: 'Media buffered ahead of the playhead' }, h('span.health-dot', { class: health }), secs === null ? '—' : `${Math.floor(Math.max(0, secs))}s ahead`),
      s.downloadingForOffline ? [h('span.sep', null, '·'), h('span', null, `Offline download ${formatPercent(s.fileDownloaded, s.fileLength)}`)] : null,
      eta != null ? [h('span.sep', null, '·'), h('span', { title: 'Time to finish the offline download' }, `ETA ${formatEta(eta)}`)] : null,
    );
  }

  drawPieces() {
    const { canvas } = this.seek;
    const s = this.stats;
    const w = canvas.clientWidth || 600;
    const hgt = 8;
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== hgt) canvas.height = hgt;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, w, hgt);
    if (!s?.pieceMap?.length) return;
    const cells = s.pieceMap.length;
    const cw = w / cells;
    for (let i = 0; i < cells; i++) {
      const v = s.pieceMap[i];
      if (v === 0) continue;
      ctx.fillStyle = `rgba(255,255,255,${0.18 + 0.42 * (v / 255)})`;
      ctx.fillRect(Math.floor(i * cw), 0, Math.ceil(cw), hgt);
    }
    if (this.debugCanvas && this.debugOn) {
      const dc = this.debugCanvas;
      dc.width = dc.clientWidth || 320;
      dc.height = 14;
      const dctx = dc.getContext('2d');
      dctx.fillStyle = '#222';
      dctx.fillRect(0, 0, dc.width, dc.height);
      const dw = dc.width / cells;
      for (let i = 0; i < cells; i++) {
        const v = s.pieceMap[i];
        if (v === 0) continue;
        dctx.fillStyle = v === 255 ? '#57b26f' : `rgba(217,180,74,${0.3 + 0.7 * (v / 255)})`;
        dctx.fillRect(Math.floor(i * dw), 0, Math.ceil(dw), dc.height);
      }
      if (s.fileLength > 0) {
        dctx.fillStyle = '#f2b45a';
        dctx.fillRect(Math.floor((s.positionBytes / s.fileLength) * dc.width) - 1, 0, 2, dc.height);
      }
    }
  }

  renderDebug() {
    const s = this.stats;
    if (!s) return;
    if (!this.debugCanvas) this.debugCanvas = h('canvas', { 'aria-hidden': 'true' });
    const row = (k, v) => [h('dt', null, k), h('dd', null, v)];
    replace(
      this.debug,
      h('div', { style: { color: '#f2b45a', marginBottom: '0.2rem' } }, 'Debug (D to hide)'),
      h(
        'dl',
        null,
        row('engine', s.engine ?? '–'),
        row('state', s.state),
        row('down / up', `${formatRate(s.downloadBps)} / ${formatRate(s.uploadBps)}`),
        row('peers', `${s.peersLive} live · ${s.peersConnecting} connecting · ${s.peersSeen} seen`),
        row('file', `${formatBytes(s.fileDownloaded)} of ${formatBytes(s.fileLength)}`),
        row('playhead', `${formatBytes(s.positionBytes)} (${formatPercent(s.positionBytes, s.fileLength)})`),
        row('buffered', `${formatBytes(s.bufferedBytes)}${this.bufferedSecs() !== null ? ` ≈ ${Math.floor(this.bufferedSecs())} s` : ''}`),
        row('first byte', formatMillis(s.serverFirstByteMs)),
        row('first frame', formatMillis(this.firstFrameMs)),
        row('last seek', `${formatMillis(this.lastSeekMs)} (${s.seeks} seeks)`),
        row('video', `${this.video.videoWidth}×${this.video.videoHeight} · ${this.video.playbackRate}× · readyState ${this.video.readyState}`),
        row('audio', this.audioDebug()),
      ),
      this.debugCanvas,
    );
    this.drawPieces();
  }

  audioDebug() {
    const a = this.audioInfo;
    if (!a) return '–';
    if (!a.probed) return a.ffmpeg ? 'not probed' : 'unknown (no FFmpeg)';
    const track = this.audioTrack === null ? null : a.tracks[this.audioTrack];
    if (!track) return 'no audio track';
    if (!this.audioSync) return `${track.label}${track.decodes ? '' : ' · not decodable'}`;
    const drift = this.audioSync.driftMs();
    return `${track.label} → AAC (FFmpeg)${drift === null ? '' : ` · drift ${drift} ms`}`;
  }

  /** A keyboard-accessible popup anchored to a playback control. */
  mediaMenu(label, trigger, entries, popupClass = 'right') {
    const menu = h('div.menu', null, trigger);
    trigger.dataset.playerControl = label;
    trigger.setAttribute('aria-expanded', 'false');
    trigger.addEventListener('click', () => {
      if (trigger.getAttribute('aria-expanded') === 'true') return this.closeMediaMenu?.();
      this.closeMediaMenu?.();
      const popup = h('ul.popup.up.media-options', { class: popupClass, 'aria-label': label }, entries());
      menu.append(popup);
      trigger.setAttribute('aria-expanded', 'true');
      this.menuOpen = true;
      this.mediaMenuLabel = label;
      const visibleOptions = () => [...popup.querySelectorAll('button:not(:disabled), select:not(:disabled), input:not(:disabled)')]
        .filter((option) => !option.closest('[hidden]'));
      const initial = visibleOptions();
      (initial.find((option) => option.classList.contains('selected')) ??
        initial.find((option) => option.getAttribute('aria-pressed') === 'true') ?? initial[0])?.focus();
      popup.addEventListener('keydown', (event) => {
        if (event.target.tagName === 'SELECT' || event.target.tagName === 'INPUT') return;
        const options = visibleOptions();
        const index = options.indexOf(event.target);
        if (index < 0) return;
        let next;
        if (event.key === 'ArrowDown') next = (index + 1) % options.length;
        else if (event.key === 'ArrowUp') next = (index + options.length - 1) % options.length;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = options.length - 1;
        else return;
        event.preventDefault();
        options[next].focus();
      });
      const onOutside = (event) => {
        if (!menu.contains(event.target)) this.closeMediaMenu?.();
      };
      const onEscape = (event) => {
        if (event.key !== 'Escape' || choosingWithin(menu)) return;
        event.preventDefault();
        event.stopPropagation();
        this.closeMediaMenu?.(true);
      };
      document.addEventListener('pointerdown', onOutside, true);
      document.addEventListener('keydown', onEscape, true);
      document.addEventListener('focusin', onOutside);
      this.closeMediaMenu = (restoreFocus = false) => {
        document.removeEventListener('focusin', onOutside);
        document.removeEventListener('pointerdown', onOutside, true);
        document.removeEventListener('keydown', onEscape, true);
        if (choosingWithin(menu)) closeChoiceMenu(false);
        popup.remove();
        trigger.setAttribute('aria-expanded', 'false');
        this.closeMediaMenu = null;
        this.menuOpen = false;
        this.mediaMenuLabel = null;
        if (restoreFocus) trigger.focus();
        this.scheduleHide();
      };
    });
    return menu;
  }

  subtitleTrackChoices() {
    const options = this.options();
    const choose = (id) => {
      this.closeMediaMenu?.(true);
      this.chooseSubtitle(id);
    };
    const captionOption = (label, id, detail, enabled = true) => {
      const selected = id === this.subtitle;
      return h('li', null, h('button.subtitle-track', {
        type: 'button', disabled: !enabled, class: selected ? 'selected' : '',
        'aria-pressed': String(selected), onclick: () => choose(id),
      }, h('span.subtitle-track-name', null,
        h('span.label', null, label), detail ? h('span.detail', null, detail) : null,
      ), selected ? icon(ICONS.check, { size: 16 }) : null));
    };
    return [
      h('ul.subtitle-track-list', null,
        captionOption('Off', null, null),
        options.length === 0 ? h('li.subtitle-track-note', null, 'No subtitle tracks listed.') : null,
        subtitleGroups(options).map((group) => [
          h('li.heading', null, group.title),
          group.options.map((o) => captionOption(o.label, o.id, o.detail, o.enabled)),
        ]),
        this.audioInfo && !this.audioInfo.probed ? h('li.subtitle-track-note', null, 'Embedded tracks unavailable.') : null,
      ),
      h('button.load-subtitle', {
        type: 'button', onclick: () => {
          this.closeMediaMenu?.(true);
          this.pickSubtitleFile();
        },
      }, icon(ICONS.folder, { size: 16 }), 'Load subtitle file…'),
    ];
  }

  subtitleAppearance() {
    const preview = h('div.subtitle-preview', null, h('span.subtitle-line', null, 'Subtitle preview'));
    this.applySubtitleStyle(preview);
    const setStyle = (key, value) => {
      this.setSubtitleStyle(key, value);
      this.applySubtitleStyle(preview);
    };
    const styleField = (key, label) => h('label.subtitle-style-field', null, label,
      new ChoiceField(label, Object.entries(SUBTITLE_STYLE_CHOICES[key]), {
        attrs: { dataset: { subtitleStyle: key } },
        value: this.subtitleStyle[key], onChange: (value) => setStyle(key, value),
        onClose: () => {
          if (this.controlsPending) queueMicrotask(() => {
            if (this.controlsPending) this.renderControls();
          });
        },
      }).button,
    );
    const colourText = h('span.subtitle-colour-value', { 'aria-hidden': 'true' }, this.subtitleStyle.colour.toUpperCase());
    const colourInput = h('input', {
      type: 'color', value: this.subtitleStyle.colour,
      oninput: (e) => {
        const value = e.target.value;
        preview.style.setProperty('--subtitle-colour', value);
        colourText.textContent = value.toUpperCase();
      },
      onchange: (e) => setStyle('colour', e.target.value),
    });
    return [preview, h('div.subtitle-style-fields', null,
      styleField('font', 'Font'),
      styleField('size', 'Size'),
      styleField('background', 'Background'),
      h('label.subtitle-style-field', null, 'Text colour', h('span.subtitle-colour', null, colourInput, colourText)),
    )];
  }

  subtitleMenu() {
    const active = this.subtitle !== null;
    const trigger = h('button.text-btn', {
      type: 'button', class: active ? 'on' : '', 'aria-label': active ? 'Subtitles (on)' : 'Subtitles (off)',
      title: 'Subtitle tracks and appearance',
    }, 'Subtitles');
    return this.mediaMenu('Subtitles', trigger, () => {
      const panes = [
        { key: 'tracks', label: 'Tracks', content: this.subtitleTrackChoices() },
        { key: 'appearance', label: 'Appearance', content: this.subtitleAppearance() },
      ].map((pane) => ({ ...pane, element: h('li.subtitle-pane', { id: 'subtitle-' + pane.key }, pane.content) }));
      const select = (key) => {
        this.subtitlePanel = key;
        for (const pane of panes) {
          pane.element.hidden = pane.key !== key;
          pane.button.setAttribute('aria-pressed', String(pane.key === key));
        }
      };
      for (const pane of panes) {
        pane.button = h('button', {
          type: 'button', 'aria-controls': pane.element.id, onclick: () => select(pane.key),
        }, pane.label);
      }
      select(this.subtitlePanel ?? 'tracks');
      return [
        h('li.subtitle-menu-switch', { role: 'group', 'aria-label': 'Subtitle settings' }, panes.map((pane) => pane.button)),
        panes.map((pane) => pane.element),
      ];
    }, 'right subtitle-options');
  }

  audioMenu() {
    if (!this.info) return null;
    const tracks = this.audioInfo?.tracks ?? [];
    const button = h('button.text-btn', { type: 'button', 'aria-label': 'Audio tracks', 'aria-keyshortcuts': 'A', title: 'Audio tracks (A)' }, 'Audio tracks');
    return this.mediaMenu('Audio tracks', button, () => [
      h('li.heading', null, 'Audio tracks'),
      tracks.length === 0 ? h('li.heading', null, this.audioTrackMessage()) : null,
      this.audioInfo?.retryAudio ? h('li', null, h('button', { type: 'button',
        onclick: () => this.setupAudio(this.info, { retry: true }),
      }, 'Retry audio track detection')) : null,
      tracks.map((track) => {
        const playable = this.canPlayAudioTrack(track);
        const active = track.n === this.audioTrack;
        const detail = playable ? (track.title ? track.label : null) : (track.n <= 64 ? 'Requires FFmpeg' : 'Track unavailable');
        return h('li', null, h('button', {
          type: 'button', disabled: !playable, 'aria-pressed': String(active), class: active ? 'selected' : '',
          onclick: () => { this.closeMediaMenu?.(true); this.chooseAudioTrack(track.n); },
        }, h('span.label', null, track.title ?? track.label), detail ? h('span.detail', null, detail) : null));
      }),
    ]);
  }

  audioTrackMessage() {
    if (!this.audioInfo) return 'Reading audio tracks…';
    if (this.audioInfo.probed) return 'No audio tracks found.';
    if (this.audioInfo.error || this.audioInfo.ffmpeg) return 'Audio tracks could not be read.';
    return 'Install FFmpeg to list and switch audio tracks.';
  }

  renderControls() {
    if (!this.controlsRow) return;
    if (choosingWithin(this.controlsRow)) {
      this.controlsPending = true;
      return;
    }
    this.controlsPending = false;
    const focused = document.activeElement;
    const subtitleStyle = focused?.dataset?.subtitleStyle;
    const openTracks = ['Audio tracks', 'Subtitles'].includes(this.mediaMenuLabel) ? this.mediaMenuLabel : null;
    const previousControl = this.controlsRow.contains(focused)
      ? (focused.closest('.menu')?.querySelector('[data-player-control]') ?? focused).dataset.playerControl
      : null;
    this.closeMediaMenu?.();
    const v = this.video;
    const paused = v.paused || v.ended;
    const fs = Boolean(document.fullscreenElement);
    const ctl = (ic, label, onclick, { on = false, fill = false, title = label, key = label } = {}) =>
      h('button.ctl', { type: 'button', dataset: { playerControl: key }, class: `${on ? 'on' : ''} ${fill ? 'fill' : ''}`, 'aria-label': label, title, onclick }, icon(ic));
    const skipButton = (seconds, label, key) => h('button.text-btn.seek-step', {
      type: 'button', disabled: !this.duration, dataset: { playerControl: label },
      'aria-label': label, 'aria-keyshortcuts': key, title: `${label} (${key})`, onclick: () => this.skip(seconds),
    }, `${seconds < 0 ? '−' : '+'}${Math.abs(seconds)} s`);
    this.timeEl = h('span.time', null, `${formatTime(v.currentTime)} / ${formatTime(this.duration)}`);
    this.statusEl = h('div.status');
    const speedButton = h('button.text-btn', {
      type: 'button', 'aria-label': 'Playback speed', title: 'Playback speed (< >)',
    }, rateLabel(v.playbackRate));
    const rates = [...new Set([...RATES, v.playbackRate])].sort((a, b) => a - b);
    const rateMenu = this.mediaMenu('Playback speed', speedButton, () => rates.map((rate) =>
      h('li', null, h('button', {
        type: 'button', 'aria-pressed': String(rate === v.playbackRate), class: rate === v.playbackRate ? 'selected' : '',
        onclick: () => { this.closeMediaMenu?.(true); this.setRate(rate); },
      }, rateLabel(rate)))), 'speed-options');
    const next = this.nextItem();
    this.muteButton = ctl(this.muted || this.volume === 0 ? ICONS.muted : ICONS.volume, this.muted || this.volume === 0 ? 'Unmute' : 'Mute', () => this.toggleMute(), { title: 'Mute (M)', key: 'mute' });
    this.volumeSlider = h('input.volume', { type: 'range', dataset: { playerControl: 'volume' }, min: '0', max: '1', step: '0.05', value: String(this.muted ? 0 : this.volume), 'aria-label': 'Volume', oninput: (e) => this.setVolume(Number(e.target.value)) });
    replace(
      this.controlsRow,
      skipButton(-BIG_SKIP_SECS, 'Back 10 seconds', 'J'),
      ctl(paused ? ICONS.play : ICONS.pause, paused ? 'Play' : 'Pause', () => this.togglePlay(), { fill: true, key: 'play', title: paused ? 'Play (Space)' : 'Pause (Space)' }),
      skipButton(BIG_SKIP_SECS, 'Forward 10 seconds', 'L'),
      ctl(ICONS.next, 'Next', () => this.onNext(), { fill: true, title: next ? `Next: ${next.title} (Shift+N)` : 'Next (Shift+N)' }),
      this.timeEl,
      rateMenu,
      this.muteButton,
      this.volumeSlider,
      h('span.spacer'),
      this.statusEl,
      h('span.spacer'),
      this.info ? h('div.track-controls', { role: 'group', 'aria-label': 'Audio and subtitles' },
        this.audioMenu(),
        this.info.kind === 'video' ? this.subtitleMenu() : null,
      ) : null,
      this.info?.kind === 'video' ? this.pictureMenu() : null,
      this.settings().advanced.debugOverlay ? ctl(ICONS.debug, 'Debug overlay', () => this.toggleDebug(), { on: this.debugOn, title: 'Debug overlay (D)' }) : null,
      ctl(fs ? ICONS.exitFullscreen : ICONS.fullscreen, fs ? 'Exit fullscreen' : 'Fullscreen', () => this.toggleFullscreen(), { key: 'fullscreen', title: 'Fullscreen (F)' }),
    );
    if (openTracks) {
      this.controlsRow.querySelector(`[data-player-control="${openTracks}"]`)?.click();
      if (subtitleStyle) this.controlsRow.querySelector(`[data-subtitle-style="${subtitleStyle}"]`)?.focus({ preventScroll: true });
    } else if (previousControl) {
      [...this.controlsRow.querySelectorAll('[data-player-control]')]
        .find((element) => element.dataset.playerControl === previousControl)?.focus({ preventScroll: true });
    }
    this.renderStatus();
  }

  pictureMenu() {
    const fill = this.el.classList.contains('fill-picture');
    const button = h('button.text-btn', { type: 'button', 'aria-label': 'Picture size', title: 'Picture size' }, fill ? 'Fill' : 'Fit');
    return this.mediaMenu('Picture size', button, () => [false, true].map((crop) => {
      const selected = crop === this.el.classList.contains('fill-picture');
      return h('li', null, h('button', {
        type: 'button', 'aria-pressed': String(selected), class: selected ? 'selected' : '',
        onclick: () => {
          this.el.classList.toggle('fill-picture', crop);
          button.textContent = crop ? 'Fill' : 'Fit';
          this.closeMediaMenu?.(true);
        },
      }, crop ? 'Fill screen (crop edges)' : 'Fit entire picture'));
    }));
  }
}
