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

/** Compare an old interrupted import with the corresponding prefix of its original file. */
async function prefixDigest(file, length) {
  const digest = createHash('sha256');
  if (length > 0) {
    for await (const chunk of fs.createReadStream(file, { end: length - 1 })) digest.update(chunk);
  }
  return digest.digest('hex');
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

  async importFlatCache(hash, storage, files) {
    const roots = await this.flatCacheRoots(hash, true);
    if (!roots.length) return;
    // A profile may be reached through a Windows short path or an aliased system temp folder.
    const canonicalStorage = torrentStoragePath(await fs.promises.realpath(this.downloadDir), hash);
    if (await fs.promises.realpath(storage) !== canonicalStorage) {
      throw new EngineError('storage', 'Invalid torrent import directory.');
    }
    const receipts = path.join(this.downloadDir, '.imports');
    await fs.promises.mkdir(receipts, { recursive: true });
    if (!(await fs.promises.lstat(receipts)).isDirectory()) throw new EngineError('storage', 'Invalid torrent import directory.');
    const temporary = path.join(receipts, hash + '.copying');
    await fs.promises.rm(temporary, { force: true });
    for (const root of roots) {
      const canonicalRoot = await fs.promises.realpath(root);
      for (const file of files) {
        const relative = storedRelativePath(file.path);
        if (!relative) continue;
        // Reserved storage roots and receipts cannot be historical media files.
        if (['.torrents', '.imports'].includes(relative.split(path.sep)[0].toLowerCase())) continue;
        const destination = path.join(canonicalStorage, relative);
        try {
          const source = await fs.promises.realpath(path.join(canonicalRoot, relative)).catch((err) => {
            if (err.code === 'ENOENT') return null;
            throw err;
          });
          if (!source || path.relative(canonicalRoot, source) !== relative) continue;
          const original = await fs.promises.stat(source);
          if (!original.isFile()) continue;
          const parent = path.dirname(destination);
          await fs.promises.mkdir(parent, { recursive: true });
          if (await fs.promises.realpath(parent) !== parent) continue;
          const existing = await fs.promises.lstat(destination).catch((err) => {
            if (err.code === 'ENOENT') return null;
            throw err;
          });
          // Old builds copied directly into the store. Only replace a short file if the
          // recovered copy preserves every byte already there.
          if (existing && (!existing.isFile() || existing.size >= original.size || original.size !== file.length ||
            await prefixDigest(destination, existing.size) !== await prefixDigest(source, existing.size))) continue;
          await fs.promises.copyFile(source, temporary, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
          if ((await fs.promises.stat(temporary)).size !== original.size) {
            throw new EngineError('storage', 'The old cached file changed while it was being imported.');
          }
          await fs.promises.rename(temporary, destination);
        } catch (err) {
          if (err.code === 'ENOSPC') {
            throw new EngineError('storage', 'There is not enough free space to import the old cached file. The original file is still available.');
          }
          throw err;
        } finally {
          await fs.promises.rm(temporary, { force: true }).catch(() => {});
        }
      }
    }
    await fs.promises.writeFile(path.join(receipts, hash), '');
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
