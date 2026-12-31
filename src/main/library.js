// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The play queue and the playback library (watch progress, resume positions), kept in two JSON
// files in the app's data folder. The queue saves playback order. Player reports update
// each file's resume position and measured watch time.

import { EventEmitter } from 'node:events';
import path from 'node:path';
import { JsonStore } from './store.js';
import { MAX_TORRENT_LINK_LENGTH } from '../shared/files.js';
import { watchedRelease } from '../shared/copies.js';
import { seriesKey } from '../shared/release.js';
import { resumePosition, watchCheckpoint } from '../shared/watch.js';

export const QUEUE_VERSION = 2;
const MAX_LIBRARY_ITEMS = 2000;
const MAX_QUEUE_ITEMS = 1000;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const HASH_RE = /^[0-9a-f]{40}$/;

const isStr = (v, max = 2048) => typeof v === 'string' && v.length <= max;
const optStr = (v, max = 2048) => v === null || isStr(v, max);
const optNum = (v) => v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0);

export function emptyQueue() {
  return { version: QUEUE_VERSION, items: [], current: null, order: 'inOrder' };
}

/** Checks a queue sent by the UI; returns the cleaned queue or throws. */
export function validateQueue(q, maxItems = MAX_QUEUE_ITEMS) {
  if (q === null || typeof q !== 'object' || !Array.isArray(q.items)) throw new Error('Not a queue.');
  const playbackRows = q.items.filter((item) => item?.playbackOnly === true).length;
  if (playbackRows > 1 || q.items.length - playbackRows > maxItems) throw new Error('The queue is too long.');
  const ids = new Set();
  const items = q.items.map((it) => {
    if (it === null || typeof it !== 'object') throw new Error('Bad queue item.');
    if (!isStr(it.id, 64) || !ID_RE.test(it.id) || ids.has(it.id)) throw new Error('Bad queue item id.');
    ids.add(it.id);
    if (!isStr(it.source, MAX_TORRENT_LINK_LENGTH) || it.source.length === 0) throw new Error('Bad queue item source.');
    if (!(it.infoHash === null || (isStr(it.infoHash, 40) && HASH_RE.test(it.infoHash)))) throw new Error('Bad info hash.');
    if (!(it.fileIndex === null || (Number.isInteger(it.fileIndex) && it.fileIndex >= 0))) throw new Error('Bad file index.');
    if (!isStr(it.title, 1024)) throw new Error('Bad title.');
    if (!optStr(it.torrentName, 1024)) throw new Error('Bad torrent name.');
    if (!optNum(it.sizeBytes)) throw new Error('Bad size.');
    return {
      id: it.id,
      source: it.source,
      infoHash: it.infoHash ?? null,
      fileIndex: it.fileIndex ?? null,
      title: it.title,
      torrentName: it.torrentName ?? null,
      sizeBytes: it.sizeBytes ?? null,
      paused: Boolean(it.paused),
      skipped: Boolean(it.skipped),
      played: Boolean(it.played),
      ...(it.playbackOnly === true ? { playbackOnly: true } : {}),
    };
  });
  const current = q.current === null || q.current === undefined ? null : ids.has(q.current) ? q.current : null;
  const order = q.order === 'fastest' ? 'fastest' : 'inOrder';
  return { version: QUEUE_VERSION, items, current, order };
}

export class Library extends EventEmitter {
  constructor(dataDir) {
    super();
    this.queueStore = new JsonStore(path.join(dataDir, 'queue.json'), emptyQueue);
    this.libraryStore = new JsonStore(path.join(dataDir, 'library.json'), () => ({ version: 1, items: {} }));
    let q;
    try {
      q = validateQueue(this.queueStore.loadSync());
    } catch (err) {
      this.queueStore.problems.push(`queue.json was invalid (${err.message}) and was reset.`);
      q = emptyQueue();
    }
    this.queue = q;
    const lib = this.libraryStore.loadSync();
    this.items = lib && typeof lib.items === 'object' && lib.items !== null ? lib.items : {};
    // Drop anything that does not look like an item.
    for (const [key, it] of Object.entries(this.items)) {
      if (!it || typeof it !== 'object' || !HASH_RE.test(it.infoHash ?? '') || !Number.isInteger(it.fileIndex)) delete this.items[key];
    }
    this.problems = [...this.queueStore.problems, ...this.libraryStore.problems];
    this.revision = 0;
  }

  // ----- queue -----

  loadQueue() {
    return structuredClone(this.queue);
  }

  saveQueue(q) {
    const clean = validateQueue(q);
    this.queueStore.saveSync(clean);
    this.queue = clean;
    this.emit('queue-changed', clean);
    return clean;
  }

  /** Drop the automatic last-played row only if it is still the one observed before cleanup. */
  forgetPlaybackCursor(row) {
    if (!row?.playbackOnly || this.queue.current !== row.id || !this.queue.items.includes(row)) return;
    this.saveQueue({ ...this.queue, items: this.queue.items.filter((item) => item !== row), current: null });
    this.emit('expired-playback-row', row.id);
  }

  // ----- library -----

  static key(infoHash, fileIndex) {
    return `${infoHash}:${fileIndex}`;
  }

  /** Every item, most recently used first. */
  list() {
    return Object.values(this.items).sort((a, b) => b.updatedAtSecs - a.updatedAtSecs);
  }

  get(infoHash, fileIndex) {
    return this.items[Library.key(infoHash, fileIndex)] ?? null;
  }

  /** Whether a file of this torrent was played (in this session or an earlier one). */
  watched(infoHash) {
    return Object.values(this.items).some((it) => it.infoHash === infoHash);
  }

  /** Previous versions also updated the history date when a file was merely reopened. */
  finishedWatchingAt(infoHash, fileIndex) {
    const item = this.get(infoHash, fileIndex);
    if (item?.completed !== true || item.infoHash !== infoHash || item.fileIndex !== fileIndex) return null;
    const time = item.watchedAt;
    return Number.isSafeInteger(time) && time > 0 ? time : null;
  }

  /** Records that a file was opened; keeps its progress. */
  opened({ infoHash, fileIndex, source, title, torrentName, filePath, cacheRoot, episode, sizeBytes, mediaKind }) {
    const key = Library.key(infoHash, fileIndex);
    const now = Math.floor(Date.now() / 1000);
    const prev = this.items[key];
    const release = watchedRelease({ title, torrentName, filePath, episode: episode ?? prev?.episode });
    const checkpoint = prev ? watchCheckpoint(prev) : null;
    this.items[key] = {
      infoHash,
      fileIndex,
      source,
      title,
      torrentName,
      filePath: filePath ?? prev?.filePath ?? null,
      mediaKind: mediaKind ?? prev?.mediaKind,
      cacheRoot: cacheRoot ?? null,
      watchedCacheRoot: prev?.watchedCacheRoot ?? null,
      ...(release?.kind === 'tv' && Number.isInteger(release.episode) ? {
        episode: { series: release.title, seriesKey: release.seriesKey ?? seriesKey(release.title, release.year),
          ...(Number.isInteger(release.tvmazeId) ? { tvmazeId: release.tvmazeId } : {}),
          year: release.year, season: release.season, episode: release.episode },
      } : {}),
      sizeBytes: sizeBytes ?? prev?.sizeBytes ?? null,
      positionSecs: prev?.positionSecs ?? 0,
      durationSecs: prev?.durationSecs ?? null,
      completed: prev?.completed ?? false,
      ...(prev?.replaying === true && { replaying: true }),
      watchedAt: this.finishedWatchingAt(infoHash, fileIndex),
      watchTimeSecs: Number.isFinite(prev?.watchTimeSecs) ? prev.watchTimeSecs : 0,
      lastPlayedAtSecs: prev?.lastPlayedAtSecs ?? null,
      watchCheckpoint: checkpoint,
      updatedAtSecs: now,
    };
    this.#trim();
    this.#save();
    return this.items[key];
  }

  /** A saved position worth offering to resume, or null. */
  resumePosition(infoHash, fileIndex) {
    return resumePosition(this.get(infoHash, fileIndex));
  }

  /** A playback checkpoint. Out-of-order writes cannot move the playhead backward. */
  progress(infoHash, fileIndex, { positionSecs, durationSecs, ended, seek, revision, watchedSecs = 0, seekedDuringPlayback = false }) {
    const key = Library.key(infoHash, fileIndex);
    const it = this.items[key];
    if (!it) return;
    if (revision !== undefined && it.revision !== undefined && revision <= it.revision) return this.#ensureSaved();
    it.revision = revision ?? (it.revision ?? 0) + 1;
    const previousCheckpoint = watchCheckpoint(it);
    const now = Date.now();
    if (Number.isFinite(watchedSecs) && watchedSecs > 0) {
      it.watchTimeSecs = (Number.isFinite(it.watchTimeSecs) ? it.watchTimeSecs : 0) + watchedSecs;
      it.lastPlayedAtSecs = Math.floor(now / 1000);
    }
    const oldPosition = it.positionSecs;
    const oldDuration = it.durationSecs;
    const wasComplete = it.completed;
    const rewatching = it.completed && (it.replaying || watchedSecs > 0 || seekedDuringPlayback);
    // Initial reports from a newly opened player can carry zero before it has resumed.
    const acceptPosition = !it.completed || ended || watchedSecs > 0 || (rewatching && (positionSecs > 0 || seek));
    if (acceptPosition && Number.isFinite(positionSecs) && positionSecs >= 0) it.positionSecs = positionSecs;
    if (Number.isFinite(durationSecs) && durationSecs > 0) it.durationSecs = durationSecs;
    if (ended) {
      it.completed = true;
      it.watchedAt = now;
      it.watchedCacheRoot = it.cacheRoot;
      it.positionSecs = it.durationSecs ?? it.positionSecs;
      delete it.replaying;
    } else if (rewatching) it.replaying = true;
    if (ended || watchedSecs > 0 || seekedDuringPlayback) {
      const { positionSecs, durationSecs, completed, replaying } = it;
      it.watchCheckpoint = { at: now, positionSecs, durationSecs, completed, replaying };
    } else it.watchCheckpoint = previousCheckpoint;
    if (!ended && !watchedSecs && !seekedDuringPlayback && it.positionSecs === oldPosition && it.durationSecs === oldDuration && it.completed === wasComplete) {
      return this.#ensureSaved();
    }
    it.updatedAtSecs = Math.floor(now / 1000);
    return this.#save();
  }

  remove(infoHash, fileIndex) {
    return this.#deleteHistory(Library.key(infoHash, fileIndex));
  }

  clear() {
    return this.#deleteHistory(null);
  }

  async #deleteHistory(key) {
    // Drain checkpoint writes, including any queued while waiting. The atomic
    // save and the corresponding state change run together before another report.
    let pending;
    do {
      pending = this.libraryStore.flush();
      await pending;
    } while (pending !== this.libraryStore.flush());
    if (key !== null && !Object.hasOwn(this.items, key)) return;
    const items = key === null ? {} : { ...this.items };
    if (key !== null) delete items[key];
    this.libraryStore.saveSync({ version: 1, items });
    this.#retryWrite = false;
    this.items = items;
    this.revision++;
    this.emit('library-changed');
  }

  #trim() {
    const keys = Object.keys(this.items);
    if (keys.length <= MAX_LIBRARY_ITEMS) return;
    const sorted = keys.sort((a, b) => this.items[a].updatedAtSecs - this.items[b].updatedAtSecs);
    for (const key of sorted.slice(0, keys.length - MAX_LIBRARY_ITEMS)) delete this.items[key];
  }

  #pendingWrite;
  #retryWrite = false;

  // An unchanged pause can still be waiting for disk or retrying a failed save.
  #ensureSaved() {
    return this.#retryWrite ? this.#write() : this.#pendingWrite;
  }

  #write() {
    this.#retryWrite = false;
    const write = this.libraryStore.save({ version: 1, items: this.items });
    this.#pendingWrite = write;
    write.then((saved) => {
      // Each newer snapshot includes all previous changes.
      if (this.#pendingWrite !== write) return;
      this.#pendingWrite = undefined;
      this.#retryWrite = saved === false;
    });
    return write;
  }

  #save() {
    this.revision += 1;
    const saved = this.#write();
    this.emit('library-changed');
    return saved;
  }

  flush() {
    return Promise.all([this.queueStore.flush(), this.libraryStore.flush()]);
  }
}
