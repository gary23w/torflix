// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The native torrent store. The browser keeps WebTorrent's own private file system store.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import FSChunkStore from 'fs-chunk-store';
import { distinctStoragePaths, storedRelativePath, torrentStoragePath } from './cache.js';
import { EngineError } from './engine-error.js';

const STORAGE_UNAVAILABLE = 'The active download folder is unavailable. Reconnect the drive or choose a different folder.';
const AMBIGUOUS_FILES = 'This release contains file names that cannot be stored separately. Choose another copy.';

/** A piece map belongs to these files in this cache, on this volume. */
export async function storageFingerprint(directory, files) {
  try {
    const root = await fs.promises.lstat(directory);
    if (!root.isDirectory()) return null;
    const canonical = await fs.promises.realpath(directory);
    const fingerprint = createHash('sha256');
    fingerprint.update(JSON.stringify([canonical, root.dev, root.ino, root.birthtimeMs]));
    for (const file of files) {
      const relative = storedRelativePath(file.path);
      if (!relative) return null;
      const target = path.join(canonical, relative);
      const stat = await fs.promises.lstat(target).catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (stat && (!stat.isFile() || stat.nlink > 1 || path.relative(target, await fs.promises.realpath(target)))) return null;
      fingerprint.update(JSON.stringify([relative, stat && [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]]));
    }
    return fingerprint.digest('hex');
  } catch {
    return null;
  }
}

/** Compare an old interrupted import with the corresponding prefix of its original file. */
async function prefixDigest(file, length) {
  const digest = createHash('sha256');
  if (length > 0) {
    for await (const chunk of fs.createReadStream(file, { end: length - 1 })) digest.update(chunk);
  }
  return digest.digest('hex');
}

function missingFile(error) {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
  throw error;
}

/** The original path must still name this file when it is moved. */
function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

async function legacyFile(root, file) {
  const relative = storedRelativePath(file.path);
  if (!relative || !file.length) return null;
  const head = relative.split(path.sep)[0].toLowerCase();
  if (head === '.torrents' || head === '.imports' || head.startsWith('.torflix-volume-')) return null;
  const source = path.join(root, relative);
  const stat = await fs.promises.lstat(source).catch(missingFile);
  if (!stat?.isFile() || stat.nlink > 1 || !stat.size || stat.size > file.length) return null;
  const canonical = await fs.promises.realpath(source).catch(missingFile);
  if (!canonical || path.relative(source, canonical)) return null;
  return { relative, source, stat, file };
}

/** Read only the piece that can establish a legacy file's ownership. */
async function matchesPiece(torrent, files, fileIndex, piece) {
  const start = piece * torrent.pieceLength;
  const end = Math.min(start + torrent.pieceLength, torrent.length);
  const size = end - start;
  if (!Number.isInteger(size) || size <= 0 || size > 16 * 1024 * 1024) return false;
  const digest = createHash('sha1');
  let index = fileIndex;
  while (index > 0 && torrent.files[index].offset > start) index--;
  let consumed = 0;
  for (; index < files.length; index++) {
    const file = torrent.files[index];
    if (file.offset >= end) break;
    const from = Math.max(start, file.offset);
    const length = Math.min(end, file.offset + file.length) - from;
    if (length <= 0) continue;
    const entry = files[index];
    if (!entry || from - file.offset + length > entry.stat.size) return false;
    const segment = Buffer.allocUnsafe(length);
    const handle = await fs.promises.open(entry.source, 'r').catch(missingFile);
    if (!handle) return false;
    try {
      if (!sameFile(entry.stat, await handle.stat())) return false;
      const { bytesRead } = await handle.read(segment, 0, length, from - file.offset);
      if (bytesRead !== length) return false;
    } finally {
      await handle.close();
    }
    digest.update(segment);
    consumed += length;
  }
  return consumed === size && digest.digest('hex') === torrent.pieces[piece];
}

async function legacyMatches(torrent, files, bitfield) {
  const checked = new Map();
  const matched = [];
  for (const [index, entry] of files.entries()) {
    if (!entry) continue;
    const { offset, length } = entry.file;
    const first = Math.floor(offset / torrent.pieceLength);
    const last = Math.floor((offset + length - 1) / torrent.pieceLength);
    // A sparse file can have pieces far from its start. The old map is a hint
    // about what to read, so the piece still has to match the metainfo.
    let sample = first;
    if (bitfield) {
      for (let piece = first; piece <= last; piece++) {
        if (bitfield[piece >> 3] & (0x80 >> (piece & 7))) { sample = piece; break; }
      }
    }
    for (const piece of new Set([sample, first, last])) {
      if (!checked.has(piece)) checked.set(piece, await matchesPiece(torrent, files, index, piece));
      if (checked.get(piece)) { matched.push(entry); break; }
    }
  }
  return matched;
}

// The file store creates parent directories on first access. A file descriptor stays
// on its original device, but opening another file after a USB swap must not recreate
// the old torrent directory on the replacement volume.
class ManagedChunkStore extends FSChunkStore {
  constructor(pieceLength, options) {
    super(pieceLength, options);
    // WebTorrent constructs its store before emitting metadata. Deny file opens
    // here too, so even a pending piece check cannot touch an ambiguous path.
    if (options.files && !distinctStoragePaths(options.files)) {
      for (const file of this.files) file.open = (done) => queueMicrotask(() => done(new EngineError('storage', AMBIGUOUS_FILES)));
      return;
    }
    for (const file of this.files) {
      const open = file.open;
      let handle;
      file.open = (done) => {
        if (this.closed || (handle?.opened && !handle.suspended)) return open(done);
        fs.lstat(this.path, (err, dir) => {
          if (err || !dir.isDirectory()) return done(new EngineError('storage', STORAGE_UNAVAILABLE));
          open((openError, fileHandle) => {
            if (!openError) handle = fileHandle;
            done(openError, fileHandle);
          });
        });
      };
    }
  }
}

export class TorrentStorage {
  constructor({ downloadDir, legacyDir, legacyHashes, resume }) {
    this.downloadDir = downloadDir;
    this.legacyDir = legacyDir;
    this.legacyHashes = legacyHashes;
    this.resume = resume;
  }

  options(directory) {
    return { path: directory, store: ManagedChunkStore };
  }

  fingerprint(directory, files) {
    return storageFingerprint(directory, files);
  }

  storagePath(infoHash) {
    return torrentStoragePath(this.downloadDir, infoHash);
  }

  checkFiles(files) {
    if (!distinctStoragePaths(files)) throw new EngineError('storage', AMBIGUOUS_FILES);
  }

  async hasFiles(directory) {
    return (await fs.promises.readdir(directory)).length > 0;
  }

  /** Only the unfinished copies from a previous process can be discarded here. */
  async clearImportTemps() {
    const directory = path.join(this.downloadDir, '.imports');
    try {
      if (!(await fs.promises.lstat(this.downloadDir)).isDirectory() ||
          !(await fs.promises.lstat(directory)).isDirectory()) return;
      for (const entry of await fs.promises.readdir(directory, { withFileTypes: true })) {
        if (entry.isFile() && /^[0-9a-f]{40}\.copying$/.test(entry.name)) {
          await fs.promises.rm(path.join(directory, entry.name), { force: true });
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') console.error('[engine] could not clear unfinished imports:', error.code ?? error.name);
    }
  }

  async prepare(storage) {
    // Startup established the cache root. Recreating it after a USB swap would
    // start this drive's jobs on whichever drive now occupies the mount path.
    const root = await fs.promises.lstat(this.downloadDir).catch((err) => {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
      throw err;
    });
    if (!root?.isDirectory()) throw new EngineError('storage', STORAGE_UNAVAILABLE);
    for (const dir of [path.dirname(storage), storage]) {
      await fs.promises.mkdir(dir).catch((err) => {
        if (err.code !== 'EEXIST') throw err;
      });
      if (!(await fs.promises.lstat(dir)).isDirectory()) throw new EngineError('storage', 'Invalid torrent storage directory.');
    }
  }

  async flatCacheRoots(hash, metadataKnown = false) {
    // The managed cache previously held files directly. The user-selected root is
    // eligible only for hashes recorded at the original layout upgrade.
    const hasReceipt = async (file) => {
      try {
        await fs.promises.access(file);
        return true;
      } catch (e) {
        if (e.code === 'ENOENT') return false;
        throw e;
      }
    };
    if (!this.storagePath(hash) || await hasReceipt(path.join(this.downloadDir, '.imports', hash))) return [];
    if (!metadataKnown && (!this.resume?.dir || !await hasReceipt(path.join(this.resume.dir, hash + '.torrent')))) return [];
    const roots = [this.downloadDir];
    if (this.legacyDir && this.legacyHashes.has(hash) && !await hasReceipt(path.join(this.resume.dir, hash + '.imported'))) {
      // An unimported legacy hash belongs to the original selected folder.
      roots.unshift(this.legacyDir);
    }
    return roots;
  }

  async importFlatCache(hash, storage, torrent, bitfield) {
    const roots = await this.flatCacheRoots(hash, true);
    if (!roots.length) return false;
    const canonicalCache = await fs.promises.realpath(this.downloadDir);
    const canonicalStorage = torrentStoragePath(canonicalCache, hash);
    const receipts = path.join(canonicalCache, '.imports');
    let moved = false;
    for (const root of roots) {
      const canonicalRoot = await fs.promises.realpath(root);
      const files = [];
      for (const file of torrent.files) files.push(await legacyFile(canonicalRoot, file));
      for (const { relative, source, stat, file } of await legacyMatches(torrent, files, bitfield)) {
        await this.prepare(storage);
        if (path.relative(await fs.promises.realpath(storage), canonicalStorage)) {
          throw new EngineError('storage', 'Invalid torrent import directory.');
        }
        const destination = path.join(canonicalStorage, relative);
        const parent = path.dirname(destination);
        await fs.promises.mkdir(parent, { recursive: true });
        if (path.relative(await fs.promises.realpath(parent), parent)) continue;
        const existing = await fs.promises.lstat(destination).catch((error) => {
          if (error.code === 'ENOENT') return null;
          throw error;
        });
        // An earlier importer may have stopped partway. Only replace that copy
        // if the move preserves its bytes and completes the file.
        if (existing && (!existing.isFile() || existing.size >= stat.size || stat.size !== file.length ||
          await prefixDigest(destination, existing.size) !== await prefixDigest(source, existing.size))) continue;
        const current = await fs.promises.lstat(source).catch(missingFile);
        if (!current || !sameFile(stat, current)) continue;
        // Both layouts are on the selected volume. Rename keeps sparse allocation
        // and avoids spending space on a second copy of a completed download.
        await fs.promises.rename(source, destination);
        moved = true;
      }
    }
    if (moved) {
      await fs.promises.mkdir(receipts, { recursive: true });
      if (!(await fs.promises.lstat(receipts)).isDirectory()) throw new EngineError('storage', 'Invalid torrent import directory.');
      await fs.promises.writeFile(path.join(receipts, hash), '', { flag: 'wx' }).catch((error) => {
        if (error.code !== 'EEXIST') throw error;
      });
    }
    return moved;
  }

  /** The chunk store may sanitise a filename, so check its dedicated directory. */
  anyFileOnDisk(torrent) {
    try {
      return fs.readdirSync(torrent.path).length > 0;
    } catch {
      // Let the engine check existing data if storage could not be inspected.
      return true;
    }
  }

  async remove(directory, beforeRemove, inspect, onRemove) {
    for (const dir of [this.downloadDir, path.dirname(directory), directory]) {
      const stat = await fs.promises.lstat(dir).catch((err) => {
        if (err.code === 'ENOENT') return null;
        throw err;
      });
      if (!stat?.isDirectory()) return false;
    }
    // Inspect while reopening is excluded. The final check and any catalogue write
    // run synchronously just before removal, so a newer user choice can veto it.
    if (inspect && !await inspect(directory)) return false;
    if (!beforeRemove()) return false;
    try {
      await fs.promises.rm(directory, { recursive: true, force: true });
    } finally {
      // A partial removal can also invalidate a concurrent size-cap measurement.
      onRemove();
    }
    return true;
  }
}
