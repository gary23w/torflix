// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { managedCacheDir } from '../main/cache.js';

/** A piece map belongs to the drive where its pieces were saved. */
export function volumeResumeDir(dataDir, id, directory) {
  const root = path.join(dataDir, 'resume');
  if (!id || id === 'primary') return root;
  const key = createHash('sha256').update(JSON.stringify([id, directory])).digest('hex');
  return path.join(root, key);
}

async function inactiveLocation(dataDir, target, activeDirectory) {
  const directory = await fsp.realpath(target.directory).catch(() => null);
  if (directory === null || directory === activeDirectory || directory !== target.canonical) return null;
  const stat = await fsp.lstat(directory, { bigint: true }).catch(() => null);
  if (!stat?.isDirectory() || String(stat.dev) !== target.device || String(stat.ino) !== target.inode) return null;
  const owned = await managedCacheDir(dataDir, directory, { inspect: true }).catch(() => null);
  if (owned === null) return null;
  if (owned === directory) return { directory, managedDir: null, managedIdentity: null };
  const managed = await fsp.lstat(owned, { bigint: true }).catch(() => null);
  return managed?.isDirectory()
    ? { directory, managedDir: owned, managedIdentity: `${managed.dev}:${managed.ino}` }
    : null;
}

async function discardPieceMaps(directory, entries) {
  // Legacy files have no individual hash. Their old piece maps must all be rechecked.
  const names = entries.every((entry) => entry.infoHash)
    ? entries.flatMap(({ infoHash }) => [infoHash + '.bitfield', infoHash + '.verified'])
    : await fsp.readdir(directory).catch((err) => {
      if (err.code === 'ENOENT') return [];
      throw err;
    });
  await Promise.all(names.filter((name) => /^[0-9a-f]{40}\.(?:bitfield|verified)$/.test(name))
    .map((name) => fsp.rm(path.join(directory, name), { force: true })));
}

/** Targets come from Android's own storage inventory on the native-only bridge. */
export async function storageCache({ cache, dataDir, downloadDir }, targets, clearId) {
  const active = await fsp.realpath(downloadDir).catch(() => path.resolve(downloadDir));
  const volumes = [];
  let cleared = null;
  for (const target of targets) {
    const location = await inactiveLocation(dataDir, target, active);
    if (!location || location.managedDir === cache.downloadDir) continue;
    const { directory, managedDir } = location;
    const verify = async () => {
      const current = await inactiveLocation(dataDir, target, active);
      return current?.directory === directory && current.managedDir === managedDir &&
        current.managedIdentity === location.managedIdentity;
    };
    if (target.id === clearId && target.writable) {
      const resumeDir = volumeResumeDir(dataDir, target.id, target.directory);
      cleared = await cache.clearInactive(directory, managedDir, {
        verify,
        beforeRemoval: (entries) => discardPieceMaps(resumeDir, entries),
      });
    }
    const usage = await cache.inactiveUsage(directory, managedDir, target.writable);
    if (await verify()) volumes.push({ id: target.id, directory: target.directory, usage });
  }
  return { volumes, cleared };
}
