// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fsp from 'node:fs/promises';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import parseTorrent from 'parse-torrent';
import { createCore } from '../src/main/core.js';
import { managedCacheDir } from '../src/main/cache.js';
import { Engine } from '../src/main/engine.js';
import { emptyQueue, Library } from '../src/main/library.js';
import { MediaTools } from '../src/main/media-tools.js';
import { OfflineDownloads } from '../src/main/offline-downloads.js';
import { SettingsStore } from '../src/main/settings.js';
import { StreamServer } from '../src/main/stream-server.js';

test('desktop can cancel, reconnect or choose a replacement without fetching old downloads onto it', async (t) => {
  let engineStarts = 0;
  t.mock.method(Engine.prototype, 'start', async () => { engineStarts++; });
  t.mock.method(StreamServer.prototype, 'listen', async () => {});
  t.mock.method(MediaTools.prototype, 'tools', async () => ({}));
  const temp = await mkdtemp(path.join(os.tmpdir(), 'torflix-drive-recovery-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const dataDir = path.join(temp, 'profile');
  const defaultDownloadDir = path.join(temp, 'default');
  const unavailable = path.join(temp, 'drive');
  const savedDir = path.join(unavailable, 'media');
  await mkdir(defaultDownloadDir);
  await writeFile(unavailable, 'synthetic unavailable drive');
  const opts = { dataDir, defaultDownloadDir, platform: 'desktop', send() {} };
  const settings = new SettingsStore(dataDir, defaultDownloadDir);
  settings.update({ storage: { downloadDir: savedDir } });
  const hash = 'd'.repeat(40);
  const row = {
    id: 'saved', source: 'magnet:?xt=urn:btih:' + hash, infoHash: hash, fileIndex: 0,
    title: 'Fixture', torrentName: 'Fixture', sizeBytes: 100, paused: false, skipped: false, played: false,
  };
  new Library(dataDir).saveQueue({ ...emptyQueue(), items: [row], current: row.id });
  const offlineFile = path.join(dataDir, 'offline.json');
  const catalogue = JSON.stringify({ ...emptyQueue(), items: [{ ...row, retention: 'permanent' }] });
  await writeFile(offlineFile, catalogue);

  const cancelled = await createCore({ ...opts, recoverFolder: async (folder) => {
    assert.equal(folder, savedDir);
    return null;
  } });
  assert.equal(cancelled, null);
  assert.equal(engineStarts, 0);
  assert.equal(new SettingsStore(dataDir, defaultDownloadDir).activeDownloadDir, savedDir);
  assert.equal(await readFile(offlineFile, 'utf8'), catalogue);

  const changed = await createCore({ ...opts, recoverFolder: async () => defaultDownloadDir });
  t.after(() => changed.preloader.destroy());
  assert.equal(changed.settings.view().activeDownloadDir, defaultDownloadDir);
  assert.deepEqual(changed.settings.view().restartRequired, []);
  assert.equal(new SettingsStore(dataDir, defaultDownloadDir).activeDownloadDir, defaultDownloadDir);
  assert.equal(changed.library.queue.items[0].paused, true);
  assert.deepEqual(changed.offline.items, []);
  const persisted = JSON.parse(await readFile(offlineFile, 'utf8'));
  assert.equal(persisted.items[0].storageRoot, savedDir);

  changed.settings.update({ storage: { downloadDir: savedDir } });
  const reconnected = await createCore({ ...opts, recoverFolder: async (folder) => {
    await rm(unavailable);
    await mkdir(savedDir, { recursive: true });
    return folder;
  } });
  t.after(() => reconnected.preloader.destroy());
  assert.equal(reconnected.settings.view().activeDownloadDir, savedDir);
  assert.deepEqual(reconnected.offline.items.map((item) => item.id), [row.id]);
  assert.equal(engineStarts, 2);
});

test('a different drive mounted at the saved path cannot inherit the original drive’s download jobs', async (t) => {
  let starts = 0;
  t.mock.method(Engine.prototype, 'start', async () => { starts++; });
  t.mock.method(StreamServer.prototype, 'listen', async () => {});
  t.mock.method(MediaTools.prototype, 'tools', async () => ({}));
  const temp = await mkdtemp(path.join(os.tmpdir(), 'torflix-mount-identity-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const dataDir = path.join(temp, 'profile');
  const mount = path.join(temp, 'mount');
  const original = path.join(temp, 'unmounted-original');
  await mkdir(mount);
  await managedCacheDir(dataDir, mount);
  const infoHash = 'e'.repeat(40);
  const queued = { id: 'episode', source: 'magnet:?xt=urn:btih:' + infoHash, infoHash, fileIndex: 0,
    title: 'Episode', torrentName: 'Series', sizeBytes: 100, paused: false, skipped: false, played: false };
  new Library(dataDir).saveQueue({ ...emptyQueue(), items: [queued], current: queued.id });
  const catalogue = JSON.stringify({ ...emptyQueue(), items: [{ ...queued, storageRoot: mount, retention: 'permanent' }] });
  const offlineFile = path.join(dataDir, 'offline.json');
  await writeFile(offlineFile, catalogue);
  await rename(mount, original);
  await mkdir(mount);

  const opts = { dataDir, defaultDownloadDir: mount, platform: 'desktop', send() {} };
  const cancelled = await createCore({ ...opts, recoverFolder: async (folder, reason) => {
    assert.equal(folder, mount);
    assert.match(reason, /registered Torflix cache is missing/);
    return null;
  } });
  assert.equal(cancelled, null);
  assert.equal(starts, 0);
  assert.deepEqual(await readdir(mount), []);
  assert.equal(await readFile(offlineFile, 'utf8'), catalogue);

  const replacement = path.join(mount, 'Separate downloads');
  await mkdir(replacement);
  const recovered = await createCore({ ...opts, recoverFolder: async () => replacement });
  t.after(() => recovered.preloader.destroy());
  assert.equal(starts, 1);
  assert.deepEqual(recovered.offline.items, []);
  assert.equal(recovered.offline.otherRoots[0].storageRoot, mount);
  assert.equal(recovered.library.queue.items[0].paused, true);

  await rename(mount, path.join(temp, 'unmounted-replacement'));
  await rename(original, mount);
  recovered.settings.update({ storage: { downloadDir: null } });
  const reconnected = await createCore({ ...opts, recoverFolder: assert.fail });
  t.after(() => reconnected.preloader.destroy());
  assert.deepEqual(reconnected.offline.items.map(({ id }) => id), [queued.id]);
});

test('a running app holds queued downloads and refuses new torrent storage after the drive is exchanged', async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'torflix-live-drive-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const dataDir = path.join(temp, 'profile');
  const mount = path.join(temp, 'mount');
  await mkdir(mount);
  const cache = await managedCacheDir(dataDir, mount);
  const engine = new Engine({ downloadDir: cache });
  engine.client = {}; // Storage is checked before any client operation.
  engine.parseTorrent = parseTorrent;
  const offline = new OfflineDownloads({ dataDir, downloadDir: mount, engine });
  await rename(mount, path.join(temp, 'original'));
  await mkdir(mount);
  assert.equal(offline.hasSpace(), false);
  const infoHash = 'a'.repeat(40);
  await assert.rejects(engine.add('magnet:?xt=urn:btih:' + infoHash, { infoHash, offlineOnly: true }), { kind: 'storage' });
  assert.deepEqual(await readdir(mount), []);
});

test('a torrent already open cannot create its next episode on a replacement drive', async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'torflix-active-drive-'));
  const mount = path.join(temp, 'usb');
  await mkdir(mount);
  const cache = await managedCacheDir(path.join(temp, 'profile'), mount);
  const engine = new Engine({ downloadDir: cache });
  const hash = 'b'.repeat(40);
  let store;
  t.after(async () => {
    if (store) await promisify(store.close.bind(store))();
    await rm(temp, { recursive: true, force: true });
  });
  engine.parseTorrent = parseTorrent;
  engine.client = { add(_torrentId, opts) {
    const files = [{ path: 'first.mp4', length: 4 }, { path: 'second.mp4', length: 4 }];
    store = new opts.store(4, { path: opts.path, files });
    const torrent = Object.assign(new EventEmitter(), { name: 'Two episodes', files, infoHash: hash });
    queueMicrotask(() => torrent.emit('ready'));
    return torrent;
  } };
  await engine.add('magnet:?xt=urn:btih:' + hash);
  const write = promisify(store.put.bind(store));
  const read = promisify(store.get.bind(store));
  const original = path.join(temp, 'original');
  await rename(mount, original);
  await mkdir(mount);
  await assert.rejects(write(1, Buffer.from('TEST')), { kind: 'storage' });
  await assert.rejects(read(0), { kind: 'storage' });
  assert.deepEqual(await readdir(mount), []);
  await rename(mount, path.join(temp, 'replacement'));
  await rename(original, mount);
  await write(1, Buffer.from('TEST'));
  assert.equal(Buffer.from(await read(1)).toString(), 'TEST');
});

test('an existing read-only cache permits TV startup and offers a recovery folder on desktop', async (t) => {
  t.mock.method(Engine.prototype, 'start', async () => {});
  t.mock.method(StreamServer.prototype, 'listen', async () => {});
  t.mock.method(MediaTools.prototype, 'tools', async () => ({}));
  const temp = await mkdtemp(path.join(os.tmpdir(), 'torflix-full-volume-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const dataDir = path.join(temp, 'profile');
  const original = path.join(temp, 'original');
  const replacement = path.join(temp, 'replacement');
  await Promise.all([mkdir(original), mkdir(replacement)]);
  const cache = await managedCacheDir(dataDir, original);
  let writes = 0;
  t.mock.method(fsp, 'mkdtemp', (prefix) => {
    if (path.dirname(prefix) !== cache) return mkdtemp(prefix);
    writes++;
    return Promise.reject(Object.assign(new Error('Read-only fixture volume'), { code: 'EROFS' }));
  });
  const opts = { dataDir, defaultDownloadDir: original, send() {} };
  const tv = await createCore({ ...opts, platform: 'android-tv' });
  t.after(() => tv.preloader.destroy());
  assert.equal(tv.downloadDir, original);
  assert.equal(writes, 0);
  const desktop = await createCore({ ...opts, platform: 'desktop', recoverFolder: async (folder, reason) => {
    assert.equal(folder, original);
    assert.match(reason, /Read-only fixture volume/);
    return replacement;
  } });
  t.after(() => desktop.preloader.destroy());
  assert.equal(writes, 1);
  assert.equal(desktop.downloadDir, replacement);
});
