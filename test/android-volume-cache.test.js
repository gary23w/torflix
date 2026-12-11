// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { storageCache, volumeResumeDir } from '../src/android/volume-cache.js';
import { Cache, diskBytes } from '../src/main/cache.js';

test('Settings can measure and clear the inactive cache after switching to a removable drive', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'torflix-volume-cache-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const internal = path.join(root, 'internal', 'Torflix');
  const external = path.join(root, 'external', 'Torflix');
  const dataDir = path.join(root, 'data');
  const internalResume = volumeResumeDir(dataDir, 'primary', internal);
  const externalResume = volumeResumeDir(dataDir, 'sd', external);
  await Promise.all([internal, external, externalResume].map((dir) => fsp.mkdir(dir, { recursive: true })));
  const bytes = Buffer.alloc(2 * 1024 * 1024, 1);
  const hash = 'a'.repeat(40);
  const pieceMap = `${hash}.bitfield`;
  const metadata = `${hash}.torrent`;
  const clearable = path.join(internal, 'Watched.mkv');
  const protectedFile = path.join(internal, 'Queued.mkv');
  const activeFile = path.join(external, 'Playing.mkv');
  const siblingFile = path.join(root, 'internal', 'Personal.mkv');
  await Promise.all([clearable, protectedFile, activeFile, siblingFile,
    path.join(internalResume, pieceMap), path.join(internalResume, metadata), path.join(externalResume, pieceMap),
  ].map((file) => fsp.writeFile(file, bytes)));
  const settings = { settings: { storage: { cacheLimitGb: null } } };
  const engine = { entries: new Map() };
  const library = { queue: { items: [{ title: 'Queued.mkv' }] } };
  const cache = new Cache({ downloadDir: external, engine, library, settings });
  const context = { cache, dataDir, downloadDir: external };
  const primary = { id: 'primary', directory: internal, canonical: await fsp.realpath(internal), writable: true };
  const active = { id: 'sd', directory: external, canonical: await fsp.realpath(external), writable: true };

  const before = await storageCache(context, [primary, active, { ...primary, id: 'changed', canonical: active.canonical }], '');
  assert.deepEqual(before.volumes.map(({ id }) => id), ['primary']);
  assert.equal(before.volumes[0].usage.bytes, diskBytes(await fsp.stat(clearable)) + diskBytes(await fsp.stat(protectedFile)));
  assert.equal(before.volumes[0].usage.reclaimableDownloads, 1);
  assert.equal((await storageCache(context, [{ ...primary, writable: false }], 'primary')).cleared, null);
  assert.equal((await storageCache(context, [active], 'sd')).cleared, null);

  const after = await storageCache(context, [primary], 'primary');
  assert.equal(after.cleared.removedDownloads, 1);
  assert.equal(after.volumes[0].usage.reclaimableDownloads, 0);
  await assert.rejects(fsp.stat(clearable), { code: 'ENOENT' });
  await assert.rejects(fsp.stat(path.join(internalResume, pieceMap)), { code: 'ENOENT' });
  await Promise.all([protectedFile, activeFile, siblingFile, path.join(internalResume, metadata),
    path.join(externalResume, pieceMap)].map((file) => fsp.access(file)));
});
