// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Explicit downloads use the playback cache and have their own catalogue. The existing scheduler handles peers, priorities and piece verification.

import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync, statfsSync } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { episodeDetails, episodeFile, episodeOf, episodeTag, sameSeries } from '../shared/episodes.js';
import { tvmazeIdOf } from '../shared/meta/tvmaze.js';
import { fileName, isExtra, magnetHash, MAX_TORRENT_LINK_LENGTH, playTarget } from '../shared/files.js';
import { titleKey } from '../shared/release.js';
import { fileKey, resumePosition } from '../shared/watch.js';
import { EngineError } from './engine.js';
import { deviceSpace, originalCache, storedRelativePath, watchedCacheBytes } from './cache.js';
import { emptyQueue, validateQueue } from './library.js';
import { downloadedOf } from './pieces.js';
import { JsonStore } from './store.js';

const MAX_CATALOGUE_ITEMS = 50_000;
const STORAGE_RESERVE = 256 * 1024 * 1024;
const TEMPORARY_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const DISK_CHECK_INTERVAL = 30_000;
const DISK_CHECK_WORKERS = 8;

const queuedHash = (row) => row.infoHash ?? magnetHash(row.source, MAX_TORRENT_LINK_LENGTH);

function sameEpisode(a, b) {
  return a.season === b.season && a.episode === b.episode && sameSeries(a, b);
}

function indexEpisodes(items) {
  const byId = new Map();
  const byName = new Map();
  const key = (series, episode) => JSON.stringify([series, episode.season, episode.episode]);
  function add(item) {
    const episode = item.episode;
    if (!episode) return;
    const id = tvmazeIdOf(episode);
    if (id) byId.set(key(id, episode), item);
    const name = key(titleKey(episode.series), episode);
    if (!byName.has(name)) byName.set(name, new Map());
    byName.get(name).set(item.id, item);
  }
  items.forEach(add);
  function find(episode) {
    if (!episode) return null;
    const id = tvmazeIdOf(episode);
    const exact = id && byId.get(key(id, episode));
    if (exact) return exact;
    const named = byName.get(key(titleKey(episode.series), episode));
    if (!named) return null;
    const matches = [...named.values()].filter((item) => sameSeries(item.episode, episode));
    // A legacy row can belong to either of two known editions. Keep both if the match is ambiguous.
    return matches.length === 1 ? matches[0] : null;
  }
  return { add, find };
}

function episodeCopyFile(files, index, { season, episode }) {
  const main = files.filter((file) => file.kind === 'video' && !isExtra(file.path) && file.length > 0);
  if (index !== null) {
    const file = main.find((candidate) => candidate.index === index);
    if (!file) return null;
    const label = episodeOf(file.path);
    if (!label || (label.season === season && label.episode === episode)) return file;
  }
  const match = episodeFile(main, season, episode);
  // Only an individual copy with one unlabelled video can safely use a generic filename.
  return match ?? (main.length === 1 && !episodeOf(main[0].path) ? main[0] : null);
}

function catalogue(value) {
  // The per-device catalogue spans many seasons and storage locations.
  const checked = validateQueue(value, MAX_CATALOGUE_ITEMS);
  return {
    ...checked,
    items: checked.items.map((item, i) => {
      const original = value.items[i];
      return {
        ...item,
        episode: episodeDetails(original.episode),
        filePath: typeof original.filePath === 'string' ? original.filePath : null,
        cacheRoot: typeof original.cacheRoot === 'string' ? original.cacheRoot : null,
        storageRoot: typeof original.storageRoot === 'string' ? original.storageRoot : null,
        retention: original.retention === 'temporary' ? 'temporary' : 'permanent',
        requestedAt: Number.isSafeInteger(original.requestedAt) && original.requestedAt > 0 ? original.requestedAt : null,
        completedAt: Number.isSafeInteger(original.completedAt) && original.completedAt > 0 ? original.completedAt : null,
      };
    }),
  };
}

// Only count rows that would be removed to meet the byte shortage. A watched
// stream can free space without freeing any slots in the download catalogue.
export function plannedCatalogue(items, candidates, needed) {
  const removed = new Set();
  for (const candidate of candidates) {
    if (needed <= 0) break;
    if (!candidate.bytes) continue;
    needed -= candidate.bytes;
    if (!candidate.streamed) for (const item of candidate.items) removed.add(item.id);
  }
  return items.filter((item) => !removed.has(item.id));
}

export class OfflineDownloads {
  constructor({ dataDir, downloadDir, legacyDownloadDir = downloadDir, holdUnscoped = false, engine, preloader, settings, library, freeBytes = () => {
    // A replacement drive may have the same mount path but lack this cache.
    return deviceSpace(statfsSync(engine.downloadDir ?? downloadDir))?.availableBytes;
  } }) {
    this.engine = engine;
    this.downloadDir = downloadDir;
    this.cacheRoot = engine.downloadDir && path.basename(engine.downloadDir).startsWith('Torflix-cache-')
      ? engine.downloadDir : null;
    this.preloader = preloader;
    this.settings = settings;
    this.library = library;
    this.freeBytes = freeBytes;
    this.nextPressureCheck = 0;
    this.checkingPressure = false;
    this.lastWatchedCleanup = null;
    this.store = new JsonStore(path.join(dataDir, 'offline.json'), emptyQueue);
    this.otherRoots = [];
    this.probes = new Set();
    this.admitting = 0;
    this.savedFiles = new Map();
    this.nextDiskCheck = 0;
    this.checkingDisk = null;
    const recovering = path.relative(legacyDownloadDir, downloadDir) !== '';
    const raw = this.store.loadSync();
    let loaded;
    try {
      if (this.store.problems.length === 0) loaded = catalogue(raw);
    } catch {
      // Report an invalid catalogue the same way as an unreadable one.
    }
    if (!loaded) {
      // Cleanup and admission both need the owners in the persisted catalogue.
      throw new EngineError('offlineCatalogue', 'Could not load the offline download list. Check access to offline.json in Torflix’s data folder, then reopen Torflix.');
    }
    this.items = [];
    let migrated = false;
    const roots = new Map();
    const onCurrentDrive = (folder) => {
      if (!this.cacheRoot) return path.relative(folder, downloadDir) === '';
      if (!roots.has(folder)) {
        try {
          // Match the native realpath used when registering the cache, including
          // Windows short names and paths with a device namespace.
          roots.set(folder, path.relative(realpathSync.native(folder), path.dirname(this.cacheRoot)) === '');
        } catch {
          roots.set(folder, false);
        }
      }
      return roots.get(folder);
    };
    const original = this.cacheRoot && loaded.items.some((item) => !item.cacheRoot)
      ? originalCache(dataDir, this.cacheRoot) : null;
    for (const item of loaded.items) {
      // A recovery launch must keep unscoped, pre-upgrade rows on their original volume.
      const bound = item.storageRoot ?? (recovering ? legacyDownloadDir : null);
      const local = bound ? onCurrentDrive(bound)
        : !holdUnscoped && (!this.isCachedTemporary(item) || this.#cachedLocation(item));
      const visible = item.cacheRoot
        ? this.cacheRoot !== null && path.relative(item.cacheRoot, this.cacheRoot) === ''
        : local && original === this.cacheRoot;
      if (visible) {
        this.items.push({ ...item, storageRoot: downloadDir, cacheRoot: this.cacheRoot });
        if (!item.storageRoot || item.cacheRoot !== this.cacheRoot) migrated = true;
      } else {
        this.otherRoots.push(bound ? { ...item, storageRoot: bound } : item);
        if (bound && !item.storageRoot) migrated = true;
      }
    }
    if (migrated) {
      try {
        this.store.saveSync({ ...loaded, items: [...this.items, ...this.otherRoots] });
      } catch (err) {
        // Keep readable rows after a transient write failure. The next change
        // can save them again. Recovery must persist the original volume first.
        if (recovering) throw err;
        console.error('[offline] Could not save migrated downloads:', err.message);
      }
    }
    this.pending = Promise.resolve();
  }

  #availableBytes() {
    try {
      const bytes = this.freeBytes();
      return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
    } catch {
      return null;
    }
  }

  /** Called by the scheduler even when Downloads is closed. An absent drive must never trigger cleanup. */
  storageWaitReason(now = Date.now()) {
    const free = this.#availableBytes();
    if (free === null) return 'storageUnavailable';
    if (free > STORAGE_RESERVE) return null;
    if (this.settings?.settings.storage.cleanWatchedOnLowSpace && !this.checkingPressure && now >= this.nextPressureCheck) {
      this.checkingPressure = true;
      this.#change(() => this.#reclaimWatched(() => STORAGE_RESERVE * 2)).catch(() => {
        this.lastWatchedCleanup = { ...this.lastWatchedCleanup, failed: true };
      }).finally(() => {
        this.nextPressureCheck = Date.now() + DISK_CHECK_INTERVAL;
        this.checkingPressure = false;
      });
    }
    return 'storage';
  }

  #lastWatched(hash, items, streamed) {
    let latest = 0;
    for (const item of items) {
      const current = this.library.get(hash, item.fileIndex);
      const time = this.library.finishedWatchingAt(hash, item.fileIndex);
      // A deliberate new download after an earlier viewing stays available to watch again.
      if (!time || resumePosition(current) !== null) return 0;
      if (streamed) {
        if (current?.watchedCacheRoot !== this.engine.downloadDir || current.filePath !== item.filePath) return 0;
      } else if (!this.isCachedTemporary(item) || time < (item.requestedAt ?? item.completedAt)) return 0;
      latest = Math.max(latest, time);
    }
    return latest;
  }

  #queueProtects(hash, items) {
    const queue = this.library.queue;
    return queue.items.some((row) => {
      const id = queuedHash(row);
      if (!id) return true; // An unresolved link could be this release.
      if (id !== hash) return false;
      return !(row.playbackOnly && row.id === queue.current && items.some((item) => item.fileIndex === row.fileIndex));
    });
  }

  #watchedCandidates(requestedHashes) {
    const groups = new Map();
    for (const item of this.items) {
      if (requestedHashes?.has(item.infoHash)) continue;
      if (!groups.has(item.infoHash)) groups.set(item.infoHash, []);
      groups.get(item.infoHash).push(item);
    }
    const explicit = new Set(groups.keys());
    for (const item of this.otherRoots) explicit.add(item.infoHash);
    for (const item of this.library.list()) {
      const hash = item.infoHash;
      if (!item.completed || !item.filePath || !item.watchedCacheRoot || item.watchedCacheRoot !== this.engine.downloadDir ||
          explicit.has(hash) || requestedHashes?.has(hash)) continue;
      if (!groups.has(hash)) groups.set(hash, []);
      groups.get(hash).push(item);
    }
    const candidates = [];
    for (const [hash, items] of groups) {
      const streamed = !explicit.has(hash);
      const watchedAt = this.#lastWatched(hash, items, streamed);
      if (!watchedAt || this.engine.storageBusy(hash) || this.#queueProtects(hash, items)) continue;
      candidates.push({ hash, items, streamed, watchedAt, bytes: 0 });
    }
    return candidates.sort((a, b) => Number(b.streamed) - Number(a.streamed) || a.watchedAt - b.watchedAt);
  }

  // Called with the catalogue mutation lock already held, including during admission.
  // Each deletion also takes the engine's hash lock to exclude concurrent opens.
  async #reclaimWatched(requiredBytes, requestedHashes = null, overCapacity = null) {
    const removed = new Set();
    let removedBytes = 0;
    let removedStreams = 0;
    const bytesNeeded = () => {
      const free = this.#availableBytes();
      if (!this.settings?.settings.storage.cleanWatchedOnLowSpace || free === null) return 0;
      if (!requestedHashes && !removedBytes && free > STORAGE_RESERVE) return 0;
      return Math.max(0, requiredBytes() - free);
    };
    if (!bytesNeeded()) return removed;
    const candidates = this.#watchedCandidates(requestedHashes);
    let reclaimable = 0;
    // Admission needs an estimate before removing anything. A running low-space
    // check can inspect just the oldest releases it actually needs.
    if (requestedHashes) {
      for (const candidate of candidates) {
        if (!bytesNeeded()) return removed;
        candidate.bytes = await watchedCacheBytes(this.engine, candidate.hash, candidate.items, candidate.streamed);
        reclaimable += candidate.bytes;
      }
      if (overCapacity) this.#catalogue(plannedCatalogue(overCapacity, candidates, bytesNeeded()));
    }
    for (const { hash, items, streamed, bytes } of candidates) {
      const needed = bytesNeeded();
      if (!needed) break;
      // Leave watched files in place when even all eligible releases cannot fit the request.
      if (requestedHashes && reclaimable < needed) break;
      if (requestedHashes && !bytes) continue;
      reclaimable -= bytes;
      let measured = 0;
      let cursor;
      try {
        const deleted = await this.#removeCachedRows(streamed ? [] : items, (forget) => this.engine.removeCachedStorage(hash, () => {
          const neededNow = bytesNeeded();
          if (!neededNow || (requestedHashes && measured + reclaimable < neededNow) ||
              !this.#lastWatched(hash, items, streamed) || this.#queueProtects(hash, items)) return false;
          const queue = this.library.queue;
          cursor = queue.items.find((row) => row.id === queue.current && row.playbackOnly && queuedHash(row) === hash);
          forget();
          return true;
        }, async () => {
          measured = await watchedCacheBytes(this.engine, hash, items, streamed);
          return measured > 0;
        }));
        if (!deleted) continue;
      } catch (error) {
        this.lastWatchedCleanup = { removedDownloads: removed.size, removedBytes, ...(removedStreams && { removedStreams }), failed: true };
        throw error;
      }
      if (streamed) removedStreams += items.length;
      else for (const item of items) removed.add(item.id);
      removedBytes += measured;
      this.lastWatchedCleanup = { removedDownloads: removed.size, removedBytes, ...(removedStreams && { removedStreams }) };
      if (cursor && !this.engine.storageBusy(hash)) {
        try {
          this.library.forgetPlaybackCursor(cursor);
        } catch {
          this.lastWatchedCleanup.failed = true;
          break;
        }
      }
      if (bytesNeeded() >= needed) break;
    }
    return removed;
  }

  add(request) {
    return this.#admit(async () => {
      const result = await this.#commit(await this.#prepare(request));
      return { added: result.added > 0, item: result.items[0] };
    });
  }

  addSeason(options) {
    return this.#admit(() => this.#addSeason(options));
  }

  async #admit(operation) {
    this.admitting++;
    try {
      return await operation();
    } finally {
      // Concurrent admissions can share a metadata probe. Adopt it only after a
      // row is durably accepted, and leave unrelated playback or previews alone.
      if (--this.admitting === 0) {
        const saved = new Set(this.items.map((item) => item.infoHash));
        const probes = [...this.probes];
        this.probes.clear();
        await Promise.allSettled(probes.map(async (entry) => {
          if (saved.has(entry.infoHash)) {
            this.preloader.claim(entry.infoHash);
            entry.claim?.();
            entry.releaseWhenIdle = true;
          } else if (entry.origin === 'offline-probe' && !entry.claimed && !entry.bgSelected?.size) {
            await this.engine.remove(entry);
          }
        }));
      }
    }
  }

  async #addSeason({ series, seriesKey, year, tvmazeId, season, episodes, copies, resolveEpisode, retention }) {
    const details = (episode) => episodeDetails({ series, seriesKey, year, tvmazeId, season, episode });
    const prepared = [];
    const savedNumbers = () => {
      const index = indexEpisodes(this.items);
      return new Set(episodes.map(({ number }) => number).filter((number) => {
        const item = index.find(details(number));
        return item && !this.#replaceable(item);
      }));
    };
    const known = savedNumbers();
    const missing = new Map(episodes.filter(({ number }) => !known.has(number))
      .map((episode) => [episode.number, episode]));
    const assigned = new Map(this.items.filter((item) => item.episode).map((item) => [fileKey(item), item.episode]));
    const accept = (item) => {
      const key = fileKey(item);
      const earlier = assigned.get(key);
      if (earlier && !sameEpisode(earlier, item.episode)) return false;
      assigned.set(key, item.episode);
      prepared.push(item);
      missing.delete(item.episode.episode);
      return true;
    };
    for (const copy of copies) {
      if (!missing.size) break;
      const wanted = [...missing.values()].map(({ number, name }) => ({ title: name, episode: details(number), pick: { season, episode: number } }));
      try {
        const matches = await this.#prepare({ ...copy, wanted, retention, timeoutMs: 7000 });
        matches.forEach(accept);
      } catch {
        // Try another release if this pack's metadata is unavailable.
      }
    }
    const pending = [...missing.values()];
    // Bound concurrent lookups and metadata attempts. A bad individual copy should not
    // hide a good alternative or prevent other episodes from being added.
    for (let i = 0; i < pending.length; i += 3) {
      await Promise.allSettled(pending.slice(i, i + 3).map(async ({ number, name }) => {
        let tried = 0;
        for await (const copy of await resolveEpisode(number)) {
          try {
            const [item] = await this.#prepare({ ...copy, title: name, episode: details(number),
              individualEpisode: true, retention, timeoutMs: 7000 });
            if (accept(item)) break;
          } catch {
            // Missing metadata or the wrong file: try the next independent copy.
          }
          if (++tried >= 3) break;
        }
      }));
    }
    const result = await this.#commit(prepared.sort((a, b) => a.episode.episode - b.episode.episode));
    const saved = savedNumbers();
    return { added: result.added, missing: episodes.filter(({ number }) => !saved.has(number)).map(({ number }) => number) };
  }

  async #prepare({ source, infoHash, fileIndex = null, pick, title, episode, wanted, individualEpisode = false, retention = 'temporary', timeoutMs }) {
    const requestedAt = Date.now();
    const entry = await this.engine.add(source, { infoHash, origin: 'offline-probe', timeoutMs });
    this.probes.add(entry);
    const files = this.engine.files(entry);
    const magnet = this.engine.magnetOf(entry);
    const make = (selected, title, episode) => ({
      id: 'offline-' + randomUUID(),
      source: magnet.length <= MAX_TORRENT_LINK_LENGTH ? magnet : 'magnet:?xt=urn:btih:' + entry.infoHash,
      infoHash: entry.infoHash,
      fileIndex: selected.index,
      title: title || fileName(selected.path),
      torrentName: entry.torrent.name ?? entry.infoHash,
      sizeBytes: selected.length,
      filePath: selected.path,
      storageRoot: this.downloadDir,
      cacheRoot: this.cacheRoot,
      episode,
      retention,
      requestedAt,
      completedAt: null,
    });
    if (wanted) {
      const byEpisode = new Map();
      for (const file of files) {
        if (file.kind !== 'video' || !file.length || isExtra(file.path)) continue;
        const parsed = episodeOf(file.path);
        if (!parsed) continue;
        const key = episodeTag(parsed.season, parsed.episode);
        if ((byEpisode.get(key)?.length ?? 0) < file.length) byEpisode.set(key, file);
      }
      return wanted.flatMap((item) => {
        const file = byEpisode.get(episodeTag(item.pick.season, item.pick.episode));
        return file ? [make(file, item.title, item.episode)] : [];
      });
    }
    const selected = individualEpisode
      ? episodeCopyFile(files, fileIndex, episode)
      : fileIndex !== null
      ? files.find((file) => file.index === fileIndex)
      : pick
        ? episodeFile(files, pick.season, pick.episode)
        : playTarget(files);
    if (!selected && pick) throw new EngineError('noEpisode', 'This copy has no ' + episodeTag(pick.season, pick.episode) + '.');
    if (!selected || !['video', 'audio'].includes(selected.kind) || selected.length <= 0) {
      throw new EngineError('notPlayable', 'This download has no playable file.');
    }
    return [make(selected, title, episode)];
  }

  #replaceable(item) {
    if (this.isExpired(item)) return true;
    const open = this.engine.byInfoHash(item.infoHash);
    if (!open?.ready) return false;
    try {
      this.engine.file(open, item.fileIndex);
      return false;
    } catch (error) {
      if (error.kind !== 'noSuchFile') throw error;
      return true;
    }
  }

  #commit(candidates) {
    return this.#change(async () => {
      if (candidates.length === 0) return { added: 0, items: [] };
      const files = new Set(candidates.map(fileKey));
      const episodes = indexEpisodes(candidates);
      const existing = this.items.filter((item) => {
        const matches = files.has(fileKey(item)) || episodes.find(item.episode);
        return !matches || !this.#replaceable(item);
      });
      const byFile = new Map(existing.map((item) => [fileKey(item), item]));
      const byEpisode = indexEpisodes(existing);
      const saved = new Map(existing.map((item) => [item.id, item]));
      let added = 0;
      let changed = existing.length !== this.items.length;
      const items = candidates.map((item) => {
        let previous = byFile.get(fileKey(item)) ?? byEpisode.find(item.episode);
        if (previous) {
          const old = previous.episode;
          const addsIdentity = item.episode && old && !tvmazeIdOf(old) && tvmazeIdOf(item.episode) &&
            sameEpisode(old, item.episode);
          if (item.episode && (!old || addsIdentity)) {
            previous = { ...previous, episode: item.episode, title: item.title };
            saved.set(previous.id, previous);
            byFile.set(fileKey(previous), previous);
            byEpisode.add(previous);
            changed = true;
          }
          return previous;
        }
        added++;
        saved.set(item.id, item);
        byFile.set(fileKey(item), item);
        byEpisode.add(item);
        return item;
      });
      const next = [...saved.values()];
      if (!added) {
        if (changed) await this.#save(next);
        return { added, items };
      }
      const required = await this.#reservation(next);
      let free = this.#availableBytes();
      if (free === null) throw new EngineError('storage', 'Could not check available storage.');
      let removed;
      if (free < required()) {
        // Reject invalid metadata before reclaiming anyone's watched files.
        const full = next.length + this.otherRoots.length > MAX_CATALOGUE_ITEMS;
        if (!full) this.#catalogue(next);
        const requested = new Set([...candidates, ...items].map((item) => item.infoHash));
        removed = await this.#reclaimWatched(required, requested, full ? next : null);
        free = this.#availableBytes();
        if (free === null) throw new EngineError('storage', 'Could not check available storage.');
        if (free < required()) throw new EngineError('storage', 'There is not enough free space for this download and the downloads already queued.');
      }
      await this.#save(removed?.size ? next.filter((item) => !removed.has(item.id)) : next);
      return { added, items };
    });
  }

  /** Inspect dormant files once. Active transfers can advance while cache candidates
   * are inspected, so sample live progress again before each deletion and admission. */
  async #reservation(items) {
    const onDisk = new Set();
    for (const item of items) {
      if (item.completedAt && await this.isSavedOnDisk(item)) onDisk.add(item.id);
    }
    return () => {
      let remaining = 0;
      for (const item of items) {
        if (this.isExpired(item)) continue;
        const open = this.engine.byInfoHash(item.infoHash);
        let downloaded = 0;
        if (open?.ready) {
          try {
            downloaded = downloadedOf(this.engine.file(open, item.fileIndex));
          } catch (error) {
            if (error.kind !== 'noSuchFile') throw error;
            continue;
          }
        } else if (onDisk.has(item.id)) continue;
        remaining += Math.max(0, item.sizeBytes - downloaded);
      }
      return remaining > 0 ? STORAGE_RESERVE + remaining : 0;
    };
  }

  #cachedLocation(item) {
    const isolated = this.engine.storagePath?.(item.infoHash);
    if (isolated && existsSync(isolated)) return true;
    if (!item.torrentName || path.basename(item.torrentName) !== item.torrentName || ['.', '..'].includes(item.torrentName)) return false;
    const roots = this.engine.legacyHashes?.has(item.infoHash) ? [this.engine.downloadDir, this.engine.legacyDir] : [this.engine.downloadDir];
    return roots.some((root) => root && existsSync(path.join(root, item.torrentName)));
  }

  /** Previously verified file still present at its owned path. null means the volume could not be inspected. */
  async isSavedOnDisk(item) {
    const relative = storedRelativePath(item.filePath);
    const isolated = this.engine.storagePath?.(item.infoHash);
    if (item.completedAt == null || !relative || !isolated) return false;
    const exists = async (root) => {
      const file = path.join(root, relative);
      try {
        if (path.relative(file, await fsp.realpath(file)) !== '') return false;
        const stat = await fsp.lstat(file);
        return stat.isFile() && stat.size === item.sizeBytes;
      } catch (err) {
        return err.code === 'ENOENT' || err.code === 'ENOTDIR' ? false : null;
      }
    };
    const present = await exists(isolated);
    if (present !== false) return present;
    if (['.torrents', '.imports'].includes(relative.split(path.sep)[0].toLowerCase())) return false;
    try {
      for (const root of await this.engine.flatCacheRoots?.(item.infoHash) ?? []) {
        const legacy = await exists(await fsp.realpath(root));
        if (legacy !== false) return legacy;
      }
    } catch {
      return null;
    }
    return false;
  }

  /** Disk I/O runs on bounded workers; the scheduler only reads the latest result. */
  refreshSavedFiles(now = Date.now()) {
    if (this.checkingDisk || now < this.nextDiskCheck) return this.checkingDisk;
    this.nextDiskCheck = now + DISK_CHECK_INTERVAL;
    const entries = [];
    for (const item of this.items) {
      if (!item.completedAt || !item.filePath || this.isExpired(item, now) || this.engine.byInfoHash(item.infoHash)) continue;
      const state = this.savedFiles.get(item.id) ?? { present: null };
      this.savedFiles.set(item.id, state);
      entries.push({ item, state });
    }
    const work = entries.values();
    const check = async () => {
      for (const { item, state } of work) state.present = await this.isSavedOnDisk(item).catch(() => null);
    };
    this.checkingDisk = Promise.all(Array.from({ length: Math.min(entries.length, DISK_CHECK_WORKERS) }, check))
      .finally(() => { this.checkingDisk = null; });
    return this.checkingDisk;
  }

  savedFileStatus(item) {
    return item.completedAt && item.filePath ? this.savedFiles.get(item.id)?.present ?? null : false;
  }

  isCachedTemporary(item) {
    return item.retention === 'temporary' && item.completedAt !== null;
  }

  isExpired(item, now = Date.now()) {
    return this.isCachedTemporary(item) && now - item.completedAt >= TEMPORARY_LIFETIME_MS;
  }

  async persistReady(entry, ids) {
    await this.engine.resume.saveMetadata(entry.torrent);
    await this.engine.resume.saveBitfield(entry.torrent);
    const ready = new Set(ids);
    await this.#change(async () => {
      let changed = false;
      const items = this.items.map((item) => {
        if (!ready.has(item.id) || (item.completedAt !== null && item.filePath)) return item;
        changed = true;
        return { ...item, filePath: item.filePath ?? this.engine.file(entry, item.fileIndex)?.path ?? null,
          completedAt: item.completedAt ?? Date.now() };
      });
      if (changed) await this.#save(items);
      for (const id of ready) this.savedFiles.set(id, { present: true });
    });
  }

  evictCached(infoHash, remove) {
    return this.#change(() => {
      const rows = this.items.filter((item) => item.infoHash === infoHash && this.isCachedTemporary(item));
      return this.#removeCachedRows(rows, remove);
    });
  }

  async #removeCachedRows(rows, remove) {
    let detached = false;
    try {
      return await remove(() => {
        if (!rows.length) return;
        const ids = new Set(rows.map((item) => item.id));
        const keep = this.items.filter((item) => !ids.has(item.id));
        // Persist before unlinking. An interrupted removal can leave disposable bytes,
        // but the scheduler must never start downloading a file we just removed.
        this.store.saveSync({ ...emptyQueue(), items: [...keep, ...this.otherRoots] });
        this.items = keep;
        for (const id of ids) this.savedFiles.delete(id);
        detached = true;
      });
    } catch (error) {
      if (detached) {
        const available = this.#availableBytes() !== null;
        const intact = [];
        for (const item of rows) {
          if (!available || await this.isSavedOnDisk(item) !== false) intact.push(item);
        }
        if (intact.length) await this.#save([...this.items, ...intact]);
      }
      throw error;
    }
  }

  pruneMissingExpired(beforeForget) {
    return this.#change(async () => {
      const missing = [];
      for (const item of this.items) {
        if (item.filePath && this.isExpired(item) && !this.engine.storageBusy(item.infoHash) &&
            await this.isSavedOnDisk(item) === false) missing.push(item);
      }
      if (!missing.length) return;
      // An unavailable drive must keep its catalogue.
      if (!(await fsp.lstat(this.engine.downloadDir).catch(() => null))?.isDirectory()) return;
      const ids = new Set(missing.filter((item) => !this.engine.storageBusy(item.infoHash)).map((item) => item.id));
      if (!ids.size) return;
      const forgotten = this.items.filter((item) => ids.has(item.id));
      await this.#save(this.items.filter((item) => !ids.has(item.id)));
      beforeForget(forgotten);
    });
  }

  remove(id) {
    return this.#change(async () => {
      const removed = this.items.find((item) => item.id === id);
      if (!removed) return false;
      const items = this.items.filter((item) => item !== removed);
      await this.#save(items);
      const entry = this.engine.byInfoHash(removed.infoHash);
      if (entry) entry.releaseWhenIdle = true;
      return true;
    });
  }

  flush() {
    return this.pending.then(() => this.store.flush());
  }

  #change(action) {
    const change = this.pending.then(action);
    this.pending = change.catch(() => {});
    return change;
  }

  #catalogue(items) {
    return catalogue({ ...emptyQueue(), items: [...items, ...this.otherRoots] });
  }

  async #save(items) {
    const all = this.#catalogue(items);
    await this.store.save(all, { strict: true });
    this.items = all.items.slice(0, items.length);
    const ids = new Set(this.items.map((item) => item.id));
    for (const key of this.savedFiles.keys()) if (!ids.has(key)) this.savedFiles.delete(key);
  }
}
