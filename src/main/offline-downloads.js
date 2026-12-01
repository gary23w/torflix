// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Explicit downloads use the playback cache and have their own catalogue. The existing scheduler handles peers, priorities and piece verification.

import { randomUUID } from 'node:crypto';
import { existsSync, statfsSync } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { episodeFile, episodeOf, episodeTag } from '../shared/episodes.js';
import { tvmazeIdOf } from '../shared/meta/tvmaze.js';
import { fileName, isExtra, MAX_TORRENT_LINK_LENGTH, playTarget } from '../shared/files.js';
import { EngineError } from './engine.js';
import { storedRelativePath } from './cache.js';
import { emptyQueue, validateQueue } from './library.js';
import { downloadedOf } from './pieces.js';
import { JsonStore } from './store.js';

const STORAGE_RESERVE = 256 * 1024 * 1024;
const TEMPORARY_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const DISK_CHECK_INTERVAL = 30_000;
const DISK_CHECK_WORKERS = 8;

export function episodeDetails(value) {
  if (typeof value?.series !== 'string' || !value.series.trim() ||
    typeof value.seriesKey !== 'string' || !value.seriesKey ||
    !Number.isInteger(value.season) || value.season < 0 || value.season >= 200 ||
    !Number.isInteger(value.episode) || value.episode < 0 || value.episode >= 5000) return null;
  const tvmazeId = tvmazeIdOf({ seriesKey: value.seriesKey, tvmazeId: value.tvmazeId });
  return { series: value.series.trim().slice(0, 300), seriesKey: value.seriesKey.slice(0, 300),
    season: value.season, episode: value.episode,
    ...(Number.isInteger(value.year) && value.year >= 1870 && value.year <= 2100 ? { year: value.year } : {}),
    ...(tvmazeId ? { tvmazeId } : {}) };
}

const fileKey = (item) => item.infoHash + ':' + item.fileIndex;
const episodeSeries = (episode) => tvmazeIdOf(episode) ?? episode.seriesKey;
const episodeKey = (episode) => episode && JSON.stringify([episodeSeries(episode), episode.season, episode.episode]);

function sameSeries(a, b) {
  const first = tvmazeIdOf(a), second = tvmazeIdOf(b);
  return first && second ? first === second : a.seriesKey === b.seriesKey &&
    (!Number.isInteger(a.year) || !Number.isInteger(b.year) || a.year === b.year);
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
  const checked = validateQueue(value, 50_000);
  return {
    ...checked,
    items: checked.items.map((item, i) => {
      const original = value.items[i];
      return {
        ...item,
        episode: episodeDetails(original.episode),
        filePath: typeof original.filePath === 'string' ? original.filePath : null,
        storageRoot: typeof original.storageRoot === 'string' ? original.storageRoot : null,
        retention: original.retention === 'temporary' ? 'temporary' : 'permanent',
        completedAt: Number.isSafeInteger(original.completedAt) && original.completedAt > 0 ? original.completedAt : null,
      };
    }),
  };
}

export class OfflineDownloads {
  constructor({ dataDir, downloadDir, legacyDownloadDir = downloadDir, engine, preloader, freeBytes = () => {
    // A replacement drive may have the same mount path but lack this cache.
    const { bavail, bsize } = statfsSync(engine.downloadDir ?? downloadDir);
    return bavail * bsize;
  } }) {
    this.engine = engine;
    this.downloadDir = downloadDir;
    this.preloader = preloader;
    this.freeBytes = freeBytes;
    this.store = new JsonStore(path.join(dataDir, 'offline.json'), emptyQueue);
    this.otherRoots = [];
    this.savedFiles = new Map();
    this.nextDiskCheck = 0;
    this.checkingDisk = null;
    const recovering = path.relative(legacyDownloadDir, downloadDir) !== '';
    try {
      const raw = this.store.loadSync();
      if (recovering && this.store.problems.length) throw new Error(this.store.problems.join(' '));
      const loaded = catalogue(raw);
      this.items = [];
      let migrated = false;
      for (const item of loaded.items) {
        // A recovery launch must keep unscoped, pre-upgrade rows on their original volume.
        const bound = item.storageRoot ?? (recovering ? legacyDownloadDir : null);
        const visible = bound
          ? path.relative(bound, downloadDir) === ''
          : !this.isCachedTemporary(item) || this.#cachedLocation(item);
        if (visible) {
          this.items.push({ ...item, storageRoot: downloadDir });
          if (!item.storageRoot) migrated = true;
        } else {
          this.otherRoots.push(bound ? { ...item, storageRoot: bound } : item);
          if (bound && !item.storageRoot) migrated = true;
        }
      }
      if (migrated) {
        this.store.saveSync({ ...loaded, items: [...this.items, ...this.otherRoots] });
      }
    } catch (err) {
      if (recovering) throw err;
      console.error('[offline] Could not read downloads:', err.message);
      this.items = [];
    }
    this.pending = Promise.resolve();
  }

  hasSpace() {
    try {
      return this.freeBytes() > STORAGE_RESERVE;
    } catch {
      return false;
    }
  }

  async add(request) {
    const result = await this.#commit(await this.#prepare(request));
    return { added: result.added > 0, item: result.items[0] };
  }

  async addSeason({ series, seriesKey, year, tvmazeId, season, episodes, copies, resolveEpisode, retention }) {
    const details = (episode) => episodeDetails({ series, seriesKey, year, tvmazeId, season, episode });
    const identity = { seriesKey, tvmazeId, year };
    const prepared = [];
    const savedNumbers = () => new Set(this.items.filter((item) =>
      item.episode && sameSeries(item.episode, identity) && item.episode.season === season && !this.#replaceable(item))
      .map((item) => item.episode.episode));
    const known = savedNumbers();
    const missing = new Map(episodes.filter(({ number }) => !known.has(number))
      .map((episode) => [episode.number, episode]));
    const assigned = new Map(this.items.filter((item) => item.episode).map((item) => [fileKey(item), item.episode]));
    const accept = (item) => {
      const key = fileKey(item);
      const earlier = assigned.get(key);
      if (earlier && (!sameSeries(earlier, item.episode) || earlier.season !== season || earlier.episode !== item.episode.episode)) return false;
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
    if (infoHash) this.preloader.claim(infoHash);
    const entry = await this.engine.add(source, { infoHash, origin: 'queue', timeoutMs });
    this.preloader.claim(entry.infoHash);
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
      episode,
      retention,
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
      const files = new Set(candidates.map(fileKey));
      const episodes = new Set(candidates.filter((item) => item.episode).map((item) => episodeKey(item.episode)));
      const existing = this.items.filter((item) => {
        const matches = files.has(fileKey(item)) || episodes.has(episodeKey(item.episode));
        return !matches || !this.#replaceable(item);
      });
      const byFile = new Map(existing.map((item) => [fileKey(item), item]));
      const byEpisode = new Map(existing.filter((item) => item.episode).map((item) => [episodeKey(item.episode), item]));
      const saved = new Map(existing.map((item) => [item.id, item]));
      let added = 0;
      let changed = existing.length !== this.items.length;
      const items = candidates.map((item) => {
        const key = episodeKey(item.episode);
        let previous = byFile.get(fileKey(item)) ?? byEpisode.get(key);
        if (previous) {
          const old = previous.episode;
          const addsIdentity = item.episode && old && !tvmazeIdOf(old) && tvmazeIdOf(item.episode) &&
            old.seriesKey === item.episode.seriesKey && old.season === item.episode.season && old.episode === item.episode.episode;
          if (item.episode && (!old || addsIdentity)) {
            previous = { ...previous, episode: item.episode, title: item.title };
            saved.set(previous.id, previous);
            byFile.set(fileKey(previous), previous);
            byEpisode.set(key, previous);
            changed = true;
          }
          return previous;
        }
        added++;
        saved.set(item.id, item);
        byFile.set(fileKey(item), item);
        if (key) byEpisode.set(key, item);
        return item;
      });
      const next = [...saved.values()];
      if (!added) {
        if (changed) await this.#save(next);
        return { added, items };
      }
      let remaining = 0;
      for (const saved of next) {
        if (this.isExpired(saved)) continue;
        const open = this.engine.byInfoHash(saved.infoHash);
        let file = null;
        if (open?.ready) {
          try {
            file = this.engine.file(open, saved.fileIndex);
          } catch (error) {
            if (error.kind !== 'noSuchFile') throw error;
            continue; // An invalid stored index cannot download from this torrent.
          }
        }
        if (!file && await this.isSavedOnDisk(saved)) continue;
        remaining += Math.max(0, saved.sizeBytes - (file ? downloadedOf(file) : 0));
      }
      let free;
      try {
        free = this.freeBytes();
      } catch {
        throw new EngineError('storage', 'Could not check available storage.');
      }
      if (remaining > 0 && free < STORAGE_RESERVE + remaining) {
        throw new EngineError('storage', 'There is not enough free space for this download and the downloads already queued.');
      }
      await this.#save(next);
      return { added, items };
    });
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
    return this.#change(async () => {
      if (!await remove()) return false;
      const items = this.items.filter((item) => item.infoHash !== infoHash || !this.isCachedTemporary(item));
      if (items.length !== this.items.length) await this.#save(items);
      return true;
    });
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
      beforeForget(this.items.filter((item) => ids.has(item.id)));
      await this.#save(this.items.filter((item) => !ids.has(item.id)));
    });
  }

  remove(id) {
    return this.#change(async () => {
      const items = this.items.filter((item) => item.id !== id);
      if (items.length === this.items.length) return false;
      await this.#save(items);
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

  async #save(items) {
    const clean = catalogue({ ...emptyQueue(), items });
    const all = catalogue({ ...clean, items: [...clean.items, ...this.otherRoots] });
    await this.store.save(all, { strict: true });
    this.items = clean.items;
    const ids = new Set(clean.items.map((item) => item.id));
    for (const key of this.savedFiles.keys()) if (!ids.has(key)) this.savedFiles.delete(key);
  }
}
