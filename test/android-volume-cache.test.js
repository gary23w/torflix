// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { storageCache, volumeResumeDir } from '../src/android/volume-cache.js';
import { Cache, diskBytes, managedCacheDir, torrentStoragePath } from '../src/main/cache.js';
import { OfflineDownloads } from '../src/main/offline-downloads.js';
import { emptyQueue } from '../src/main/library.js';

test('selecting previous Android recovery downloads restores the original offline item', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'torflix-recovery-volume-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const recovery = path.join(dataDir, 'downloads');
  const current = path.join(root, 'downloads', 'Torflix');
  await fsp.mkdir(recovery, { recursive: true });
  await fsp.mkdir(current, { recursive: true });
  const cacheRoot = await managedCacheDir(dataDir, recovery);
  const infoHash = 'a'.repeat(40);
  const directory = torrentStoragePath(cacheRoot, infoHash);
  await fsp.mkdir(directory, { recursive: true });
  const file = path.join(directory, 'Saved.mkv');
  await fsp.writeFile(file, 'fixture');
  const item = { id: 'saved', source: 'magnet:?xt=urn:btih:' + infoHash, infoHash, fileIndex: 0,
    title: 'Saved', torrentName: 'Saved.mkv', sizeBytes: 7, filePath: 'Saved.mkv', storageRoot: recovery, cacheRoot };
  await fsp.writeFile(path.join(dataDir, 'offline.json'), JSON.stringify({ ...emptyQueue(), items: [item] }));
  const open = async (downloadDir) => new OfflineDownloads({
    dataDir, downloadDir, engine: { downloadDir: await managedCacheDir(dataDir, downloadDir) },
  });
  const offline = await open(current);
  assert.equal(offline.items.length, 0);
  const cache = cacheFor(offline.cacheRoot, [], offline);
  const { volumes } = await storageCache({ cache, dataDir, downloadDir: current }, [await target('recovery', recovery)]);
  assert.equal(volumes[0].usage.reclaimableDownloads, 0);
  const restored = await open(recovery);
  assert.deepEqual(restored.items.map((row) => row.id), ['saved']);
  assert.equal(restored.items[0].cacheRoot, cacheRoot);
  assert.equal(await fsp.readFile(file, 'utf8'), 'fixture');
});

async function target(id, directory) {
  const canonical = await fsp.realpath(directory);
  const { dev, ino } = await fsp.stat(canonical, { bigint: true });
  return { id, directory, canonical, writable: true, device: String(dev), inode: String(ino) };
}

function cacheFor(managedDir, items, offline = null) {
  return new Cache({
    managedDir,
    engine: { entries: new Map() },
    library: { queue: { items } },
    settings: { settings: { storage: { cacheLimitGb: null } } },
    offline,
  });
}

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
  const cache = cacheFor(await managedCacheDir(dataDir, external), [{ title: 'Queued.mkv' }]);
  const context = { cache, dataDir, downloadDir: external };
  const primary = await target('primary', internal);
  const active = await target('sd', external);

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

test('clearing a managed cache on an inactive drive keeps queued and saved downloads', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'torflix-managed-volume-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const active = path.join(root, 'internal', 'Torflix');
  const inactive = path.join(root, 'usb', 'Torflix');
  await Promise.all([active, inactive].map((dir) => fsp.mkdir(dir, { recursive: true })));
  const activeCache = await managedCacheDir(dataDir, active);
  const inactiveCache = await managedCacheDir(dataDir, inactive);
  const resumeDir = volumeResumeDir(dataDir, 'usb', inactive);
  const queued = 'a'.repeat(40);
  const clearable = 'b'.repeat(40);
  const saved = 'c'.repeat(40);
  const queuedDir = torrentStoragePath(inactiveCache, queued);
  const clearableDir = torrentStoragePath(inactiveCache, clearable);
  const savedDir = torrentStoragePath(inactiveCache, saved);
  const otherCache = path.join(inactive, 'Torflix-cache-other');
  await Promise.all([resumeDir, queuedDir, clearableDir, savedDir, otherCache].map((dir) => fsp.mkdir(dir, { recursive: true })));
  const queuedFile = path.join(queuedDir, 'Queued.mkv');
  const clearableFile = path.join(clearableDir, 'Watched.mkv');
  const savedFile = path.join(savedDir, 'Saved.mkv');
  const foreignFile = path.join(otherCache, 'Unregistered.mkv');
  const activeFile = path.join(activeCache, 'Active.mkv');
  const sibling = path.join(root, 'usb', 'Personal.mkv');
  const invalidatedMaps = ['bitfield', 'verified'].map((ext) => path.join(resumeDir, `${clearable}.${ext}`));
  const preserve = [queuedFile, savedFile, foreignFile, activeFile, sibling, path.join(resumeDir, queued + '.verified'),
    path.join(resumeDir, clearable + '.torrent')];
  await Promise.all([clearableFile, ...invalidatedMaps, ...preserve].map((file) => fsp.writeFile(file, 'sample')));
  const offline = { items: [], otherRoots: [{ storageRoot: inactive, infoHash: saved, filePath: 'Saved.mkv' }] };
  const context = { cache: cacheFor(activeCache, [{ infoHash: queued }], offline), dataDir, downloadDir: active };
  const targets = [await target('usb', inactive)];

  let attached = true;
  const interrupted = await context.cache.clearInactive(inactive, inactiveCache, {
    verify: async () => attached,
    beforeRemoval: async () => { attached = false; },
  });
  assert.equal(attached, false);
  assert.equal(interrupted.removedDownloads, 0);
  await fsp.access(clearableFile);
  const before = await storageCache(context, targets, '');
  const clearedBytes = diskBytes(await fsp.stat(clearableFile));
  assert.equal(before.volumes[0].usage.reclaimableBytes, clearedBytes);
  assert.equal(before.volumes[0].usage.bytes, clearedBytes + diskBytes(await fsp.stat(queuedFile)) + diskBytes(await fsp.stat(savedFile)));
  assert.deepEqual((await storageCache(context, targets, 'usb')).cleared, {
    removedBytes: clearedBytes, removedDownloads: 1,
  });
  await Promise.all([clearableFile, ...invalidatedMaps]
    .map((file) => assert.rejects(fsp.access(file), { code: 'ENOENT' })));
  await Promise.all(preserve.map((file) => fsp.access(file)));
  assert.equal(await managedCacheDir(dataDir, inactive, { inspect: true }), inactiveCache);
});

test('a replacement at the same mount path is never cleared by an earlier request', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'torflix-replaced-volume-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const active = path.join(root, 'active');
  const inactive = path.join(root, 'usb');
  await Promise.all([active, inactive].map((dir) => fsp.mkdir(dir)));
  const context = { cache: cacheFor(await managedCacheDir(dataDir, active), []), dataDir, downloadDir: active };
  await managedCacheDir(dataDir, inactive);
  const original = await target('usb', inactive);
  await fsp.rename(inactive, path.join(root, 'detached'));
  await fsp.mkdir(inactive);
  const replacement = path.join(inactive, 'Keep.mkv');
  await fsp.writeFile(replacement, 'replacement');

  for (const row of [original, await target('usb', inactive)]) {
    const result = await storageCache(context, [row], 'usb');
    assert.deepEqual(result, { volumes: [], cleared: null });
  }
  assert.equal(await fsp.readFile(replacement, 'utf8'), 'replacement');
});
