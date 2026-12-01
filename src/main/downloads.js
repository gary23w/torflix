// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Background downloads of the queue, when turned on in Settings (off by default: then only the
// video being watched downloads). Once a second: rank the queued items, decide which may
// download (the user's limit, and whether playback needs the connection), add torrents four
// at a time, select or deselect their files, keep seeding what finished until the ratio or
// time target when sharing is on, quiet every torrent nothing needs, and take a snapshot the
// queue rows show.

import { playTarget } from '../shared/files.js';
import { addFocus, downloadedOf, focusPieces, isComplete, isVerifiedFile, playbackBuffer, removeFocus, startable } from './pieces.js';

const TICK_MS = 1000;
/** Torrents whose metadata may be pending at once. */
const MAX_STARTING = 4;
/** Playback buffer below which the rest of the queue pauses, and above which it is free. */
const STARVING_SECS = 10;
const RELAXED_SECS = 30;
const STARVING_BYTES = 4 * 1024 * 1024;
const RELAXED_BYTES = 24 * 1024 * 1024;
/** Playback needs this many times its media rate. */
const PLAYBACK_HEADROOM = 1.5;
/** How long a measured peak of the connection counts. */
const CAPACITY_WINDOW_MS = 60_000;
const RETRY_FAILED_MS = 60_000;
/** Until the first frame shows (at most this long), the rest of the queue waits. */
const STARTUP_HOLD_MS = 60_000;
/**
 * A queued file's start and end come before the rest of it, so playing it later starts at
 * once: above the rest of the file (0), below anything the player reads (1 and up).
 */
const STARTABLE_PRIORITY = 0.5;

export class Downloads {
  constructor({ engine, library, streams, settings, offline = null }) {
    this.engine = engine;
    this.library = library;
    this.streams = streams;
    this.settings = settings;
    this.offline = offline;
    this.offlineSnapshot = new Map();
    this.offlineSaved = new Map();
    this.timer = null;
    this.snapshot = { items: [], link: this.#emptyLink() };
    /** Torrents being added, by group key. */
    this.starting = new Map();
    /** Failed adds, by group key, with when to try again. */
    this.failed = new Map();
    this.peaks = [];
  }

  start() {
    this.timer = setInterval(() => {
      try {
        this.#tick();
      } catch (err) {
        console.error('[downloads] tick failed:', err?.stack ?? err);
      }
    }, TICK_MS);
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  #emptyLink() {
    return { capacityBps: 0, usedBps: 0, uploadBps: 0, active: 0, maxActive: null, playbackNeedBps: null, pressure: 'relaxed' };
  }

  static groupKey(item) {
    return item.infoHash ?? item.source;
  }

  /** The torrent entry of a queue item, if added. */
  entryOf(item) {
    return (item.infoHash && this.engine.byInfoHash(item.infoHash)) || this.engine.bySource(item.source) || null;
  }

  /** Resolve the file and read its piece totals once per file for this polling pass. */
  fileOf(item, entry = this.entryOf(item), fileLists = new Map()) {
    if (!entry?.ready) return null;
    let list = fileLists.get(entry);
    if (!list) {
      const files = this.engine.files(entry);
      list = { files, byIndex: new Map(files.map((summary) => [summary.index, { summary }])) };
      fileLists.set(entry, list);
    }
    if (item.fileIndex === null && list.defaultIndex === undefined) {
      list.defaultIndex = playTarget(list.files)?.index ?? null;
    }
    const found = list.byIndex.get(item.fileIndex === null ? list.defaultIndex : item.fileIndex);
    if (!found) return null;
    if (!found.file) {
      found.file = this.engine.file(entry, found.summary.index);
      found.downloaded = downloadedOf(found.file);
    }
    return found;
  }

  /** Items in download priority: after the current one first, then the rest, current last. */
  ranked(queue) {
    const items = queue.items;
    const at = queue.current === null ? -1 : items.findIndex((i) => i.id === queue.current);
    const ordered = items.slice(at + 1).concat(items.slice(0, at + 1));
    if (queue.order !== 'fastest') return ordered;

    // One speed per torrent. Stable sorting preserves queue order for equal speeds.
    const groups = new Map();
    for (const item of ordered) {
      const key = Downloads.groupKey(item);
      let group = groups.get(key);
      if (!group) {
        const entry = this.entryOf(item);
        group = { speed: entry?.ready ? entry.torrent.downloadSpeed : -1, items: [] };
        groups.set(key, group);
      }
      group.items.push(item);
    }
    return [...groups.values()].sort((a, b) => b.speed - a.speed).flatMap((group) => group.items);
  }

  /** How playback is doing: `starving`, `guarded`, or `relaxed`; null without a stream. */
  #pressure(stream) {
    if (!stream) return null;
    const file = stream.file;
    if (isComplete(file)) return 'relaxed';
    // Starting: everything the connection has goes to the video until its first frame.
    if (stream.firstFrameMs === null && Date.now() - stream.startedAt < STARTUP_HOLD_MS) return 'starving';
    const srv = this.streams.server.status(stream.id);
    const { bufferedBytes, bufferedSecs } = playbackBuffer(stream, srv);
    if (bufferedSecs != null) {
      if (bufferedSecs < STARVING_SECS) return 'starving';
      if (bufferedSecs < RELAXED_SECS) return 'guarded';
      return 'relaxed';
    }
    if (bufferedBytes < STARVING_BYTES) return 'starving';
    if (bufferedBytes < RELAXED_BYTES) return 'guarded';
    return 'relaxed';
  }

  #tick() {
    const queue = this.library.queue;
    const settings = this.settings.settings;
    const stream = this.streams.active();
    const watchingEntry = stream?.entry ?? null;
    const watchingKey = watchingEntry?.infoHash ?? null;
    const pressure = this.#pressure(stream);
    const maxActive = settings.bandwidth.maxDownloads > 0 ? settings.bandwidth.maxDownloads : null;

    const offlineItems = this.offline?.items ?? [];
    const offlineIds = new Set(offlineItems.map((item) => item.id));
    const ordered = [...offlineItems, ...this.ranked(queue)];
    const offlineHasSpace = !offlineItems.length || this.offline.hasSpace();
    const activeTorrents = new Set();
    if (watchingKey) activeTorrents.add(watchingKey);
    const decisions = new Map();
    const now = Date.now();
    this.offline?.refreshSavedFiles?.(now);

    const fileLists = new Map();
    const savedFiles = new Map(offlineItems.map((item) => [item.infoHash + ':' + item.fileIndex, item]));
    const offlineHashes = new Set(offlineItems.map((item) => item.infoHash));
    const unfinishedHashes = new Set();
    for (const item of ordered) {
      const key = Downloads.groupKey(item);
      const explicit = offlineIds.has(item.id);
      const entry = this.entryOf(item);
      const found = this.fileOf(item, entry, fileLists);
      const file = found?.file ?? null;
      const verifiedOffline = explicit && file && isVerifiedFile(file);
      const failure = this.failed.get(key);
      const backingOff = !entry && failure && now < failure.until;
      const isWatching = stream && entry === watchingEntry && found && found.summary.index === stream.fileIndex;
      const hash = entry?.infoHash ?? item.infoHash;
      const index = found?.summary.index ?? item.fileIndex;
      const shared = savedFiles.get(hash + ':' + index);
      const offlineFile = explicit ? item : shared;
      const expiredFile = offlineFile && this.offline.isExpired?.(offlineFile, now);
      const expired = expiredFile && (explicit || item.id === queue.current);
      const saved = !entry && offlineFile && !expiredFile ? this.offline.savedFileStatus?.(offlineFile) : false;
      const dormant = saved === true;
      // A playlist row can also refer to an explicit download, including a default file
      // whose index is only known when its torrent opens.
      const storageHold = !offlineHasSpace && (explicit || shared || (index == null && offlineHashes.has(hash)));
      let decision;
      if (!isWatching && expired) decision = { download: false, state: 'queued', waitReason: 'expired' };
      else if (dormant) decision = { download: false, state: 'complete' };
      else if (saved === null) decision = { download: false, state: 'starting' };
      else if (isWatching && (!storageHold || verifiedOffline || file.done || isComplete(file, found.downloaded))) {
        decision = { download: Boolean(explicit && !storageHold && !expired && !verifiedOffline && !item.paused && !item.skipped), state: 'watching' };
      } else if (item.skipped) decision = { download: false, state: 'skipped' };
      else if (item.paused) decision = { download: false, state: 'paused' };
      else if (explicit && entry?.ready && !found) decision = { download: false, state: 'failed', error: 'This file is not in the torrent.', retry: false };
      else if (file && (explicit ? verifiedOffline : isComplete(file, found.downloaded))) decision = { download: false, state: 'complete' };
      else if (storageHold) decision = { download: false, state: 'queued', waitReason: 'storage' };
      else if (!explicit && !settings.bandwidth.backgroundDownloads) decision = { download: false, state: 'queued', waitReason: 'off' };
      else if (backingOff) decision = { download: false, state: 'failed', error: failure.error };
      else if (pressure === 'starving' && (!watchingKey || key !== watchingKey)) decision = { download: false, state: 'queued', waitReason: 'playback' };
      else if (maxActive !== null && !activeTorrents.has(key) && activeTorrents.size >= maxActive) decision = { download: false, state: 'queued', waitReason: 'limit' };
      else {
        activeTorrents.add(key);
        decision = { download: true };
      }
      if (explicit && !expired && !dormant && (!verifiedOffline || item.completedAt == null || !item.filePath ||
          (this.offlineSaved.has(item.id) && !this.offlineSaved.get(item.id).complete))) unfinishedHashes.add(key);
      decisions.set(item.id, { decision, entry, found, key, verifiedOffline, dormant });
    }

    // Reconcile the engine with the decisions.
    const wanted = new Map();
    if (stream && !stream.offlineOnly && settings.bandwidth.backgroundDownloads && !stream.file.done && !isComplete(stream.file) &&
        (offlineHasSpace || !savedFiles.has(watchingKey + ':' + stream.fileIndex))) {
      wanted.set(watchingEntry, new Set([stream.fileIndex]));
    }
    for (const item of ordered) {
      const { decision, entry, found, key } = decisions.get(item.id);
      if (!decision.download) continue;
      if (!entry) {
        if (this.starting.has(key)) continue;
        if (this.starting.size >= MAX_STARTING) continue;
        this.#add(item, key);
        continue;
      }
      if (!entry.ready || !found) continue;
      if (!wanted.has(entry)) wanted.set(entry, new Set());
      wanted.get(entry).add(found.summary.index);
    }
    const queuedKeys = settings.bandwidth.seedAfterWatching ? new Set(queue.items.map(Downloads.groupKey)) : null;
    for (const entry of this.engine.entries.values()) {
      if (!entry.ready) continue;
      const want = wanted.get(entry) ?? new Set();
      for (const index of want) {
        if (!entry.bgSelected.has(index)) {
          try {
            const file = this.engine.file(entry, index);
            file.select(0);
            this.#startableFirst(entry, index, file);
            entry.bgSelected.add(index);
            entry.wake?.();
          } catch {
            // The torrent may have been removed under us.
          }
        }
      }
      for (const index of [...entry.bgSelected]) {
        if (!want.has(index)) {
          entry.bgSelected.delete(index);
          for (const focus of entry.bgFoci?.get(index) ?? []) removeFocus(entry.torrent, focus);
          entry.bgFoci?.delete(index);
          try {
            this.engine.file(entry, index).deselect();
          } catch {
            // The torrent may have been removed.
          }
        }
      }
      this.#seeding(entry, queuedKeys, stream, settings.bandwidth);
    }

    // Snapshot for the queue rows.
    const items = queue.items.map((item) => this.#describe(item, decisions.get(item.id), stream, pressure));
    const offlineSaved = new Map();
    const readyBatches = new Map();
    this.offlineSnapshot = new Map(offlineItems.map((item) => {
      const info = decisions.get(item.id);
      const status = this.#describe(item, info, stream, pressure);
      if (info.verifiedOffline && info.decision.waitReason !== 'expired') {
        let saved = this.offlineSaved.get(item.id);
        if (saved?.entry !== info.entry || (saved.retryAt && saved.retryAt <= now)) {
          let batch = readyBatches.get(info.entry);
          if (!batch) {
            batch = { ids: [], state: { entry: info.entry, complete: false, retryAt: 0 } };
            readyBatches.set(info.entry, batch);
          }
          batch.ids.push(item.id);
          saved = batch.state;
        }
        offlineSaved.set(item.id, saved);
        status.state = saved.complete ? 'complete' : saved.retryAt ? 'savingFailed' : 'saving';
      } else if (info.dormant) {
        status.downloaded = status.length;
        status.startable = true;
      } else if (status.state === 'complete') {
        status.state = 'downloading';
      }
      return [item.id, status];
    }));
    for (const [entry, { ids, state }] of readyBatches) {
      this.offline.persistReady(entry, ids).then(
        () => { state.complete = true; },
        () => { state.retryAt = Date.now() + RETRY_FAILED_MS; },
      );
    }
    this.offlineSaved = offlineSaved;
    for (const entry of this.engine.entries.values()) {
      if (!offlineHashes.has(entry.infoHash) || unfinishedHashes.has(entry.infoHash) || readyBatches.has(entry)) continue;
      if (entry.ready && entry !== watchingEntry && !entry.warming && !entry.bgSelected.size && (entry.pausedForSeeding || entry.torrent.paused)) {
        this.engine.remove(entry).catch(() => {});
      }
    }
    const totals = this.engine.totals();
    this.peaks.push({ at: now, bps: totals.downloadBps });
    this.peaks = this.peaks.filter((p) => now - p.at <= CAPACITY_WINDOW_MS);
    const capacity = Math.max(0, ...this.peaks.map((p) => p.bps));
    let playbackNeedBps = null;
    if (stream && stream.durationSecs > 0) playbackNeedBps = (stream.file.length / stream.durationSecs) * PLAYBACK_HEADROOM;
    const active = [...items, ...this.offlineSnapshot.values()].filter((d) => d.state === 'downloading' || d.state === 'connecting' || d.state === 'starting').length;
    this.snapshot = {
      items,
      link: {
        capacityBps: capacity,
        usedBps: totals.downloadBps,
        uploadBps: totals.uploadBps,
        active,
        maxActive,
        playbackNeedBps,
        pressure: pressure ?? 'relaxed',
      },
    };
  }

  /** Fetches a queued file's start and end before the rest (they are what playing needs first). */
  #startableFirst(entry, index, file) {
    const t = entry.torrent;
    if (!t?.pieceLength || file.length === 0) return;
    const first = Math.floor(file.offset / t.pieceLength);
    const last = Math.floor((file.offset + file.length - 1) / t.pieceLength);
    const foci = [addFocus(t, first, Math.min(last, first + focusPieces(t) - 1), STARTABLE_PRIORITY), addFocus(t, last, last, STARTABLE_PRIORITY)].filter(Boolean);
    entry.bgFoci ??= new Map();
    entry.bgFoci.set(index, foci);
  }

  #add(item, key) {
    const promise = this.engine
      .add(item.source, { infoHash: item.infoHash, origin: 'queue' })
      .then(() => this.failed.delete(key))
      .catch((err) => {
        this.failed.set(key, { until: Date.now() + RETRY_FAILED_MS, error: err?.message ?? String(err) });
      })
      .finally(() => this.starting.delete(key));
    this.starting.set(key, promise);
  }

  /** Keeps a finished torrent sharing until its target, then pauses it. */
  #seeding(entry, queuedKeys, stream, bandwidth) {
    const t = entry.torrent;
    if (!t || t.destroyed) return;
    const watched = stream && stream.entry === entry;
    // Also a torrent watched before that a title page is getting ready to play again.
    const needed = watched || entry.bgSelected.size > 0 || entry.warming;
    if (needed) {
      if (!watched || !stream.offlineOnly || entry.bgSelected.size > 0 || entry.warming) entry.wake?.();
      entry.pausedForSeeding = false;
      return;
    }
    // Preloads and prefetches look after their own torrents until someone claims them.
    if (!entry.claimed && (entry.origin === 'preload' || entry.origin === 'prefetch')) return;
    let shouldPause = true;
    if (bandwidth.seedAfterWatching) {
      if (!queuedKeys.has(Downloads.groupKey(entry)) && entry.completedAt === null && !t.files.some((file) => isComplete(file))) return;
      const ratioReached = bandwidth.seedRatioTarget > 0 && t.ratio >= bandwidth.seedRatioTarget;
      const timeReached = bandwidth.seedTimeLimitMinutes > 0 && entry.completedAt && Date.now() - entry.completedAt >= bandwidth.seedTimeLimitMinutes * 60_000;
      shouldPause = ratioReached || timeReached;
    }
    if (shouldPause && !entry.pausedForSeeding) {
      entry.pausedForSeeding = true;
      t.pause();
      for (const w of [...t.wires]) w.destroy();
    } else if (!shouldPause && entry.pausedForSeeding) {
      entry.pausedForSeeding = false;
      entry.wake?.();
    }
  }

  #describe(item, info, stream, pressure) {
    const d = {
      id: item.id,
      state: 'queued',
      downloadBps: 0,
      uploadBps: 0,
      peersLive: 0,
      peersConnecting: 0,
      peersSeen: 0,
      downloaded: 0,
      length: item.sizeBytes ?? null,
      etaSecs: null,
      startable: false,
      limited: false,
      waitReason: null,
      error: null,
    };
    if (!info) return d;
    const { decision, entry, found, key } = info;
    const t = entry?.torrent;
    if (t && !t.destroyed) {
      d.downloadBps = t.downloadSpeed;
      d.uploadBps = t.uploadSpeed;
      d.peersLive = t.numPeers;
      const seen = t._peersLength ?? t.numPeers;
      d.peersSeen = seen;
      d.peersConnecting = Math.max(0, seen - t.numPeers);
    }
    if (found) {
      d.length = found.summary.length;
      d.downloaded = found.downloaded;
      d.startable = startable(found.file, found.downloaded);
    }
    if (decision.state) {
      d.state = decision.state;
      d.waitReason = decision.waitReason ?? null;
      d.error = decision.error ?? null;
      if (decision.retry === false) d.retry = false;
    } else if (!entry) {
      d.state = this.starting.has(key) ? 'starting' : 'queued';
    } else if (!entry.ready) d.state = 'starting';
    else if (found && isComplete(found.file, found.downloaded)) d.state = 'complete';
    else if (d.peersLive > 0 && d.downloadBps > 0) d.state = 'downloading';
    else d.state = 'connecting';
    if ((d.state === 'downloading' || d.state === 'watching') && d.length) {
      const remaining = Math.max(0, d.length - d.downloaded);
      d.etaSecs = d.downloadBps >= 1024 ? remaining / d.downloadBps : null;
      d.limited = d.state === 'downloading' && pressure === 'guarded' && entry !== stream?.entry;
    }
    return d;
  }

  /** The latest snapshot. */
  current() {
    return this.snapshot;
  }

  offlineItems() {
    return (this.offline?.items ?? []).map((item) => ({
      ...item,
      progress: this.offlineSnapshot.get(item.id) ?? null,
    }));
  }

  /** How ready each queued video is, for "Play ready videos first". */
  readiness(ids) {
    const fileLists = new Map();
    const want = new Set(ids);
    const out = [];
    for (const item of this.library.queue.items) {
      if (!want.has(item.id)) continue;
      const found = this.fileOf(item, this.entryOf(item), fileLists);
      if (!found) continue;
      const downloaded = found.downloaded;
      out.push({
        id: item.id,
        state: isComplete(found.file, downloaded) ? 'complete' : startable(found.file, downloaded) ? 'ready' : 'waiting',
        downloaded,
        length: found.summary.length,
      });
    }
    return out;
  }
}
