// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The download cache: how much space it uses, what can be cleared safely (finished, unqueued
// downloads nothing has open), and the automatic limits (size cap, expiry of old downloads).

import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import filenameReservedRegex from 'filename-reserved-regex';
import { magnetHash, MAX_TORRENT_LINK_LENGTH } from '../shared/files.js';
import { EngineError } from './engine-error.js';
import { checkFolder } from './settings.js';

const CACHE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const cachePath = (root, id) => path.join(root, 'Torflix-cache-' + id);
// This marker lives beside the cache, so clearing its contents keeps the volume identity.
const volumeMarker = (root, id) => path.join(root, '.torflix-volume-' + id);

async function cacheStat(file) {
  return fsp.lstat(file).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

// The selected folder may contain personal files. Only a directory created by this
// installation and identified in its private profile belongs to the cache.
export async function managedCacheDir(dataDir, root, { inspect = false, replaceMissing = false } = {}) {
  const canonical = await fsp.realpath(root);
  const key = createHash('sha256').update(process.platform === 'win32' ? canonical.toLowerCase() : canonical).digest('hex');
  const registry = path.join(dataDir, 'cache-roots');
  const record = path.join(registry, key);
  const previous = await fsp.readFile(record, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (previous !== null) {
    if (!CACHE_ID.test(previous)) throw new Error('Invalid Torflix cache location.');
    const owned = cachePath(canonical, previous);
    const marker = volumeMarker(canonical, previous);
    const folder = await cacheStat(owned);
    if (folder) {
      if (!folder.isDirectory()) throw new Error('Invalid Torflix cache directory.');
      // Earlier builds only kept the private record. Their existing directory
      // proves which volume is mounted, even if the parent is now read-only.
      if (!inspect) await fsp.writeFile(marker, previous, { flag: 'wx' }).catch(() => {});
      return owned;
    }
    if ((await cacheStat(marker))?.isFile() && await fsp.readFile(marker, 'utf8') === previous) {
      if (inspect) return canonical;
      await fsp.mkdir(owned).catch((error) => {
        if (error.code !== 'EEXIST') throw error;
      });
      if (!(await fsp.lstat(owned)).isDirectory()) throw new Error('Invalid Torflix cache directory.');
      return owned;
    }
    if (inspect || !replaceMissing) throw new Error('The previously registered Torflix cache is missing from this folder.');
  } else if (inspect) {
    return canonical;
  }

  await fsp.mkdir(registry, { recursive: true });
  const id = randomUUID();
  const owned = cachePath(canonical, id);
  const marker = volumeMarker(canonical, id);
  const temporary = record + '.' + id + '.tmp';
  await fsp.mkdir(owned);
  try {
    await fsp.writeFile(marker, id, { flag: 'wx' });
    if (previous === null) {
      await fsp.writeFile(record, id, { flag: 'wx' });
    } else {
      // An explicitly chosen replacement gets a separate cache identity. Keep
      // the previous record if the replacement cannot be saved.
      await fsp.writeFile(temporary, id, { flag: 'wx' });
      await fsp.rename(temporary, record);
    }
  } catch (error) {
    await fsp.unlink(marker).catch(() => {});
    await fsp.rmdir(owned).catch(() => {});
    await fsp.unlink(temporary).catch(() => {});
    if (previous === null && error.code === 'EEXIST') return managedCacheDir(dataDir, canonical);
    throw error;
  }
  return owned;
}

const INFO_HASH = /^[0-9a-f]{40}$/;
export const TORRENT_STORAGE = '.torrents';

/** Only hashes recorded for the original location can import its flat files. */
export async function legacyCacheHashes(dataDir, downloadDir, cacheDir, originalDir = downloadDir, resumeDir = path.join(dataDir, 'resume')) {
  const recordDir = resumeDir === path.join(dataDir, 'resume') ? dataDir : resumeDir;
  const file = path.join(recordDir, 'legacy-cache.json');
  let legacy;
  try {
    legacy = JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const files = await fsp.readdir(resumeDir).catch((err) => {
      if (err.code !== 'ENOENT') throw err;
      return [];
    });
    const location = path.relative(originalDir, downloadDir) ? { downloadDir: originalDir } : { cacheDir };
    legacy = { ...location, hashes: files.filter((name) => name.endsWith('.torrent'))
      .map((name) => name.slice(0, -8)).filter((hash) => INFO_HASH.test(hash)) };
    const tmp = file + '.' + randomUUID() + '.tmp';
    await fsp.mkdir(recordDir, { recursive: true });
    await fsp.writeFile(tmp, JSON.stringify(legacy), { flag: 'wx' });
    await fsp.rename(tmp, file);
  }
  const originalLocation = legacy.cacheDir === cacheDir ||
    (typeof legacy.downloadDir === 'string' && path.relative(legacy.downloadDir, downloadDir) === '');
  return new Set(originalLocation && Array.isArray(legacy.hashes) ? legacy.hashes.filter((hash) => INFO_HASH.test(hash)) : []);
}

export function torrentStoragePath(cacheDir, infoHash) {
  return INFO_HASH.test(infoHash ?? '') ? path.join(cacheDir, TORRENT_STORAGE, infoHash) : null;
}

/** fs-chunk-store keeps the torrent's directories and strips reserved characters from the leaf. */
export function storedRelativePath(filePath) {
  if (typeof filePath !== 'string' || path.isAbsolute(filePath)) return null;
  const parts = filePath.split(path.sep === '\\' ? /[\\/]/ : '/');
  const name = parts.pop()?.replace(filenameReservedRegex(), '');
  if (!name || name === '.' || name === '..' || parts.some((p) => !p || p === '.' || p === '..')) return null;
  return path.join(...parts, name);
}

const MAX_FILES_COUNTED = 50_000;
/** Use portable comparisons because a cache may live on case-insensitive removable media. */
export function distinctStoragePaths(files) {
  const leaves = new Set();
  const directories = new Set();
  for (const file of files) {
    const relative = storedRelativePath(file.path);
    if (!relative) return false;
    const parts = relative.normalize('NFC').toLowerCase().split(path.sep).map((part) => part.replace(/[. ]+$/, ''));
    if (parts.some((part) => !part)) return false;
    const key = parts.join('/');
    if (leaves.has(key) || directories.has(key)) return false;
    leaves.add(key);
    let parent = '';
    for (const part of parts.slice(0, -1)) {
      parent = parent ? parent + '/' + part : part;
      if (leaves.has(parent)) return false;
      directories.add(parent);
    }
  }
  return true;
}

const ENFORCE_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Bytes a file takes on disk. A partial download is sparse: a film watched for ten minutes is
 * its full length long but holds only what was fetched, and counting its length would have the
 * size limit delete it (and its resume point's data) at the next start.
 */
export function diskBytes(st) {
  return Number.isFinite(st.blocks) ? st.blocks * 512 : st.size;
}

export function deviceSpace({ bsize, blocks, bavail }) {
  const capacityBytes = blocks * bsize;
  const availableBytes = bavail * bsize;
  return bsize > 0 && Number.isSafeInteger(capacityBytes) && capacityBytes > 0 &&
    Number.isSafeInteger(availableBytes) && availableBytes >= 0 && availableBytes <= capacityBytes
    ? { capacityBytes, availableBytes } : null;
}

async function sizeOf(dir, counter, excludedRootNames = []) {
  let total = 0;
  let newest = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const d = stack.pop();
    let entries;
    try {
      entries = await fsp.readdir(d, { withFileTypes: true });
    } catch {
      counter.complete = false;
      continue;
    }
    for (const e of entries) {
      if (d === dir && excludedRootNames.includes(e.name.toLowerCase())) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) {
        if (counter.files >= MAX_FILES_COUNTED) {
          counter.complete = false;
          return { total, newest };
        }
        counter.files += 1;
        try {
          const st = await fsp.lstat(p);
          if (!st.isFile()) {
            counter.complete = false;
            return { total, newest };
          }
          total += diskBytes(st);
          newest = Math.max(newest, st.mtimeMs);
        } catch {
          counter.complete = false;
        }
        return { total, newest };
      }
    }
  }
  return { total, newest };
}

export async function verifyDownloadFolder(dataDir, directory) {
  const issue = checkFolder(directory);
  if (issue) throw new EngineError('storage', issue);
  const target = await managedCacheDir(dataDir, directory, { inspect: true }).catch((err) => {
    throw new EngineError('storage', err.message);
  });
  const file = path.join(target, `.torflix-write-${randomUUID()}.tmp`);
  try {
    const handle = await fsp.open(file, 'wx+');
    try {
      const marker = Buffer.from('Torflix');
      const actual = Buffer.alloc(marker.length);
      const { bytesWritten } = await handle.write(marker, 0, marker.length, 0);
      const { bytesRead } = await handle.read(actual, 0, actual.length, 0);
      if (bytesWritten !== marker.length || bytesRead !== marker.length || !actual.equals(marker)) {
        throw new Error('The download folder did not return the test data.');
      }
    } finally {
      await handle.close().finally(() => fsp.unlink(file));
    }
  } catch {
    throw new EngineError('storage', 'Torflix could not verify this folder. Choose a folder that can be read and written.');
  }
}

export class Cache {
  constructor({ managedDir, engine, library, settings }) {
    if (!managedDir) throw new TypeError('A managed cache directory is required.');
    this.downloadDir = managedDir;
    this.engine = engine;
    this.library = library;
    this.settings = settings;
    this.timer = null;
  }

  start() {
    this.enforce().catch(() => {});
    this.timer = setInterval(() => this.enforce().catch(() => {}), ENFORCE_INTERVAL_MS);
  }

  stop() {
    clearInterval(this.timer);
  }

  /** Torrent storage kept by the playback queue. */
  #protectedHashes() {
    const hashes = new Set();
    for (const item of this.library.queue.items) {
      const hash = item.infoHash ?? magnetHash(item.source, MAX_TORRENT_LINK_LENGTH);
      if (hash) hashes.add(hash);
    }
    return hashes;
  }

  /** Hash-owned directories of the managed cache with their size and age. */
  async #entries(directory = this.downloadDir) {
    if (directory === this.downloadDir) await this.engine.migrateLegacyStorage();
    let list;
    try {
      if (!(await fsp.lstat(directory)).isDirectory()) return Object.assign([], { complete: false });
    } catch {
      return Object.assign([], { complete: false });
    }
    const storage = path.join(directory, TORRENT_STORAGE);
    const out = [];
    const counter = { files: 0, complete: true };
    try {
      if (!(await fsp.lstat(storage)).isDirectory()) return Object.assign([], { complete: false });
      list = await fsp.readdir(storage, { withFileTypes: true });
    } catch (error) {
      if (error.code !== 'ENOENT') counter.complete = false;
      list = [];
    }
    for (const e of list) {
      if (!INFO_HASH.test(e.name) || !e.isDirectory()) continue;
      const location = torrentStoragePath(directory, e.name);
      const { total, newest } = await sizeOf(location, counter);
      out.push({ infoHash: e.name, path: location, bytes: total, newest, directory: true });
      if (counter.files >= MAX_FILES_COUNTED && !counter.complete) break;
    }
    // Flat files in this installation's cache still take space. Their ownership
    // cannot be assigned to a single torrent safely enough for automatic removal.
    const legacy = await sizeOf(directory, counter, [TORRENT_STORAGE, '.imports']);
    out.legacyBytes = legacy.total;
    out.complete = counter.complete;
    out.files = counter.files;
    return out;
  }

  async usage() {
    const [entries, device] = await Promise.all([
      this.#entries(),
      fsp.statfs(this.downloadDir).then(deviceSpace).catch(() => null),
    ]);
    const protectedHashes = this.#protectedHashes();
    const reclaimable = entries.filter(({ infoHash }) => !protectedHashes.has(infoHash) && !this.engine.storageBusy(infoHash));
    return this.#usage(this.downloadDir, device, entries, reclaimable);
  }

  #usage(directory, device, entries, reclaimable) {
    const limitGb = this.settings.settings.storage.cacheLimitGb;
    return {
      device,
      cacheDirectory: directory,
      bytes: entries.reduce((n, e) => n + e.bytes, entries.legacyBytes ?? 0),
      legacyBytes: entries.legacyBytes ?? 0,
      files: entries.files ?? 0,
      complete: entries.complete ?? true,
      limitBytes: limitGb === null ? null : limitGb * 1_000_000_000,
      reclaimableBytes: reclaimable.reduce((n, e) => n + e.bytes, 0),
      reclaimableDownloads: reclaimable.length,
    };
  }

  /** Files written before managed storage still belong to Android's app-specific folder. */
  async #inactiveEntries(directory, managedDir) {
    const entries = managedDir ? await this.#entries(managedDir) : [];
    const counter = { files: entries.files ?? 0, complete: entries.complete ?? true };
    const flat = await fsp.readdir(directory, { withFileTypes: true }).catch(() => {
      counter.complete = false;
      return [];
    });
    for (const entry of flat) {
      if (entry.name.startsWith('.') || entry.name.toLowerCase().startsWith('torflix-cache-')) continue;
      if (!entry.isFile() && !entry.isDirectory()) continue;
      if (counter.files >= MAX_FILES_COUNTED) {
        counter.complete = false;
        break;
      }
      const location = path.join(directory, entry.name);
      const stat = await fsp.lstat(location).catch(() => {
        counter.complete = false;
        return null;
      });
      if (entry.isDirectory() && stat?.isDirectory()) {
        const { total } = await sizeOf(location, counter);
        entries.push({ name: entry.name, path: location, bytes: total, directory: true });
      } else if (entry.isFile() && stat?.isFile()) {
        counter.files++;
        entries.push({ name: entry.name, path: location, bytes: diskBytes(stat), directory: false });
      }
    }
    entries.files = counter.files;
    entries.complete = counter.complete;
    return entries;
  }

  #inactiveReclaimable(entries) {
    const hashes = this.#protectedHashes();
    const names = new Set();
    const nameKey = (value) => String(value ?? '').normalize('NFC').toLowerCase();
    for (const item of this.library.queue.items) {
      names.add(nameKey(item.torrentName));
      names.add(nameKey(item.title));
    }
    for (const entry of this.engine.entries.values()) names.add(nameKey(entry.torrent?.name));
    return entries.filter((entry) => entry.infoHash ? !hashes.has(entry.infoHash) : !names.has(nameKey(entry.name)));
  }

  async inactiveUsage(directory, managedDir, writable) {
    const [entries, device] = await Promise.all([
      this.#inactiveEntries(directory, managedDir),
      fsp.statfs(directory).then(deviceSpace).catch(() => null),
    ]);
    const reclaimable = writable && entries.complete ? this.#inactiveReclaimable(entries) : [];
    return this.#usage(directory, device, entries, reclaimable);
  }

  /** Explicit cleanup of a previously verified Android volume. */
  async clearInactive(directory, managedDir, { verify, beforeRemoval }) {
    const entries = await this.#inactiveEntries(directory, managedDir);
    const candidates = entries.complete ? this.#inactiveReclaimable(entries) : [];
    let removedBytes = 0;
    let removedDownloads = 0;
    if (candidates.length && await verify()) {
      // A later resume must check any pieces this clear could remove.
      await beforeRemoval(candidates);
      for (const entry of candidates) {
        if (!await verify()) break;
        if (!this.#inactiveReclaimable([entry]).length) continue;
        try {
          // The hash directory's parent must still be part of the managed cache.
          if (entry.infoHash && !(await fsp.lstat(path.dirname(entry.path))).isDirectory()) continue;
          const stat = await fsp.lstat(entry.path);
          if (entry.directory ? !stat.isDirectory() : !stat.isFile()) continue;
          await fsp.rm(entry.path, { recursive: entry.directory });
          removedBytes += entry.bytes;
          removedDownloads++;
        } catch {
          // Locked, moved or disconnected.
        }
      }
    }
    return { removedBytes, removedDownloads };
  }

  /** Removes finished, unqueued downloads nothing has open. */
  async clear() {
    const entries = await this.#entries();
    let removedBytes = 0;
    let removed = 0;
    for (const e of entries) {
      try {
        const allowed = () => !this.#protectedHashes().has(e.infoHash);
        if (!await this.engine.removeCachedStorage(e.infoHash, allowed)) continue;
        removedBytes += e.bytes;
        removed += 1;
      } catch {
        // locked or gone
      }
    }
    return { removedBytes, removedDownloads: removed };
  }

  /** Applies the size limit and the expiry to unprotected downloads. */
  async enforce(retry = true) {
    const { cacheLimitGb, cleanupAfterDays } = this.settings.settings.storage;
    if (cacheLimitGb === null && cleanupAfterDays === null) return;
    let revision = this.engine.cacheRevision;
    const entries = await this.#entries();
    if (entries.complete === false) return; // Partial size and age measurements cannot drive eviction.
    const candidates = entries.sort((a, b) => a.newest - b.newest);
    let total = entries.reduce((n, e) => n + e.bytes, entries.legacyBytes ?? 0);
    for (const e of candidates) {
      const allowed = () => {
        const { cacheLimitGb, cleanupAfterDays } = this.settings.settings.storage;
        const expired = cleanupAfterDays !== null && Date.now() - e.newest > cleanupAfterDays * 86_400_000;
        const over = cacheLimitGb !== null && revision === this.engine.cacheRevision && total > cacheLimitGb * 1_000_000_000;
        return (expired || over) && !this.#protectedHashes().has(e.infoHash);
      };
      if (!allowed()) continue;
      try {
        const removed = await this.engine.removeCachedStorage(e.infoHash, allowed);
        if (removed) {
          total -= e.bytes;
          revision++;
        }
      } catch {
        // skipped
      }
    }
    // A concurrent cleaner may already have brought this drive under its cap.
    if (retry && cacheLimitGb !== null && revision !== this.engine.cacheRevision) await this.enforce(false);
  }
}
