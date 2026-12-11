// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

/** A piece map belongs to the drive where its pieces were saved. */
export function volumeResumeDir(dataDir, id, directory) {
  const root = path.join(dataDir, 'resume');
  if (!id || id === 'primary') return root;
  const key = createHash('sha256').update(JSON.stringify([id, directory])).digest('hex');
  return path.join(root, key);
}

async function inactiveDirectory(target, activeDirectory) {
  const directory = await fsp.realpath(target.directory).catch(() => null);
  if (directory === null || directory === activeDirectory || directory !== target.canonical) return null;
  const stat = await fsp.lstat(directory).catch(() => null);
  return stat?.isDirectory() ? directory : null;
}

async function discardPieceMaps(directory) {
  const entries = await fsp.readdir(directory).catch((err) => {
    if (err.code === 'ENOENT') return [];
    throw err;
  });
  await Promise.all(entries.filter((name) => /^[0-9a-f]{40}\.bitfield$/.test(name))
    .map((name) => fsp.rm(path.join(directory, name), { force: true })));
}

/** Targets come from Android's own storage inventory on the native-only bridge. */
export async function storageCache({ cache, dataDir, downloadDir }, targets, clearId) {
  const active = await fsp.realpath(downloadDir).catch(() => path.resolve(downloadDir));
  const volumes = [];
  let cleared = null;
  for (const target of targets) {
    const directory = await inactiveDirectory(target, active);
    if (!directory) continue;
    if (target.id === clearId && target.writable) {
      cleared = await cache.clear(directory, async () => {
        if (!await inactiveDirectory(target, active)) throw new Error('The storage location changed.');
        await discardPieceMaps(volumeResumeDir(dataDir, target.id, target.directory));
      });
    }
    volumes.push({ id: target.id, directory: target.directory, usage: await cache.usage(directory) });
  }
  return { volumes, cleared };
}
