// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import parseTorrent from 'parse-torrent';
import { createCore } from '../src/main/core.js';
import { managedCacheDir, verifyDownloadFolder } from '../src/main/cache.js';
import { createCommands } from '../src/main/commands.js';
import { Engine } from '../src/main/engine.js';
import { emptyQueue, Library } from '../src/main/library.js';
import { MediaTools } from '../src/main/media-tools.js';
import { OfflineDownloads } from '../src/main/offline-downloads.js';
import { SettingsStore } from '../src/main/settings.js';
import { JsonStore } from '../src/main/store.js';
import { StreamServer } from '../src/main/stream-server.js';

test('the download folder picker verifies a write and leaves the folder clean', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'torflix-check-folder-'));
  const writable = path.join(root, 'download');
  const unavailable = path.join(root, 'file-instead-of-folder');
  await mkdir(writable);
  await writeFile(unavailable, 'fixture');
  t.after(async () => {
    await fsp.unlink(unavailable);
    await fsp.rmdir(writable);
    await fsp.rmdir(root);
  });
  let choice = writable;
  const dataDir = path.join(root, 'profile');
  const commands = createCommands({ verifyDownloadFolder: (folder) => verifyDownloadFolder(dataDir, folder) }, {
    chooseFolder: async () => choice,
  });
  assert.equal(await commands.chooseDownloadDir(), writable);
  assert.deepEqual(await readdir(writable), []);
  choice = unavailable;
  await assert.rejects(commands.chooseDownloadDir(), { kind: 'storage' });
  assert.equal(await readFile(unavailable, 'utf8'), 'fixture');
  choice = null;
  assert.equal(await commands.chooseDownloadDir(), null);
});

test('a failed atomic save leaves the previous catalogue readable', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'torflix-store-'));
  const file = path.join(root, 'offline.json');
  t.after(async () => { await fsp.unlink(file); await fsp.rmdir(root); });
  const store = new JsonStore(file, () => ({ items: [] }));
  const previous = { items: ['first', 'second'] };
  store.saveSync(previous);
  const renameFailure = Object.assign(new Error('File locked'), { code: 'EPERM' });
  t.mock.method(console, 'error', () => {});
  const renameAttempt = t.mock.method(fsp, 'rename', async () => { throw renameFailure; });
  const write = fsp.writeFile.bind(fsp);
  t.mock.method(fsp, 'writeFile', async (destination, ...args) => {
    assert.notEqual(destination, file, 'an unsuccessful rename never overwrites the catalogue');
    return write(destination, ...args);
  });
  await assert.rejects(store.save({ items: ['second'] }, { strict: true }), renameFailure);
  assert.equal(renameAttempt.mock.callCount(), 4);
  assert.deepEqual(new JsonStore(file, () => null).loadSync(), previous);
  assert.deepEqual(await readdir(root), ['offline.json']);
});

test('removing or clearing watch history acknowledges only a durable change', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'torflix-history-deletion-'));
  const file = path.join(root, 'library.json');
  t.after(async () => { await fsp.unlink(file); await fsp.rmdir(root); });
  const library = new Library(root);
  const commands = createCommands({ library }, {});
  const first = 'a'.repeat(40);
  const second = 'b'.repeat(40);
  library.opened({ infoHash: first, fileIndex: 0, title: 'First' });
  library.opened({ infoHash: second, fileIndex: 0, title: 'Second' });
  await library.flush();
  const original = await readFile(file, 'utf8');
  let changes = 0;
  library.on('library-changed', () => changes++);
  const failure = Object.assign(new Error('Disk I/O failure'), { code: 'EIO' });
  const renameSync = fs.renameSync.bind(fs);
  const blocked = t.mock.method(fs, 'renameSync', (source, destination) => {
    if (destination === file) throw failure;
    return renameSync(source, destination);
  });
  await assert.rejects(commands.libraryRemove(first, 0), failure);
  await assert.rejects(commands.libraryClear(), failure);
  assert.equal(changes, 0);
  assert.equal(library.list().length, 2);
  assert.equal(await readFile(file, 'utf8'), original);
  blocked.mock.restore();

  assert.equal(await commands.libraryRemove(first, 0), true);
  assert.deepEqual(new Library(root).list().map(({ infoHash }) => infoHash), [second]);
  assert.equal(await commands.libraryClear(), true);
  assert.deepEqual(new Library(root).list(), []);
  assert.equal(changes, 2);
});

test('clearing watch history drains checkpoints queued during the wait', { timeout: 5000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'torflix-history-checkpoint-'));
  const file = path.join(root, 'library.json');
  const library = new Library(root);
  const hash = 'a'.repeat(40);
  library.opened({ infoHash: hash, fileIndex: 0, title: 'Fixture' });
  await library.flush();
  const entered = [Promise.withResolvers(), Promise.withResolvers()];
  const release = [Promise.withResolvers(), Promise.withResolvers()];
  t.after(async () => {
    for (const gate of release) gate.resolve();
    await library.flush();
    await fsp.unlink(file);
    await fsp.rmdir(root);
  });
  let calls = 0;
  const rename = fsp.rename.bind(fsp);
  t.mock.method(fsp, 'rename', async (source, destination) => {
    if (destination === file && calls < entered.length) {
      const index = calls++;
      entered[index].resolve();
      await release[index].promise;
    }
    return rename(source, destination);
  });

  library.progress(hash, 0, { positionSecs: 50, watchedSecs: 5 });
  await entered[0].promise;
  const commands = createCommands({ library }, {});
  const clearing = commands.libraryClear();
  assert.equal(library.list().length, 1);
  library.progress(hash, 0, { positionSecs: 60, watchedSecs: 5 });
  release[0].resolve();
  await entered[1].promise;
  assert.equal(library.list()[0].positionSecs, 60);
  release[1].resolve();

  assert.equal(await clearing, true);
  await library.flush();
  assert.deepEqual(new Library(root).list(), []);
});

test('a failed legacy catalogue migration keeps the existing downloads on the next save', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'torflix-migration-'));
  const file = path.join(root, 'offline.json');
  t.after(async () => { await fsp.unlink(file); await fsp.rmdir(root); });
  const hash = 'a'.repeat(40);
  const newHash = 'b'.repeat(40);
  const magnet = (id) => 'magnet:?xt=urn:btih:' + id;
  const old = { id: 'old', source: magnet(hash), infoHash: hash, fileIndex: 0,
    title: 'Original', torrentName: 'Original', sizeBytes: 20, retention: 'permanent' };
  const fixture = { ...emptyQueue(), items: [old] };
  await writeFile(file, JSON.stringify(fixture));

  const engine = {
    add: async () => ({ infoHash: newHash, torrent: { name: 'New' } }),
    files: () => [{ index: 0, kind: 'video', length: 10, path: 'New.mkv' }],
    magnetOf: () => magnet(newHash),
    byInfoHash: () => null,
  };
  const options = { dataDir: root, downloadDir: root, engine, preloader: { claim() {} }, freeBytes: () => 1024 ** 3 };
  const failure = Object.assign(new Error('File locked'), { code: 'EBUSY' });
  t.mock.method(console, 'error', () => {});
  const save = t.mock.method(JsonStore.prototype, 'saveSync', () => { throw failure; });
  const offline = new OfflineDownloads(options);
  assert.deepEqual(offline.items.map((item) => item.id), ['old']);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), fixture);
  assert.throws(() => new OfflineDownloads({ ...options, legacyDownloadDir: path.join(root, 'other') }), failure);
  save.mock.restore();

  const added = await offline.add({ source: magnet(newHash) });
  const saved = JSON.parse(await readFile(file, 'utf8')).items;
  assert.deepEqual(saved.map((item) => item.id), ['old', added.item.id]);
  assert.deepEqual(saved.map((item) => item.storageRoot), [root, root]);
});

test('an unreadable existing offline catalogue prevents startup until it is readable again', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'torflix-catalogue-read-'));
  const file = path.join(root, 'offline.json');
  t.after(async () => { await fsp.unlink(file); await fsp.rmdir(root); });
  const options = { dataDir: root, downloadDir: root, engine: {} };
  assert.deepEqual(new OfflineDownloads(options).items, []);
  const hash = 'a'.repeat(40);
  const saved = JSON.stringify({ ...emptyQueue(), items: [{ id: 'saved', source: 'magnet:?xt=urn:btih:' + hash,
    infoHash: hash, fileIndex: 0, title: 'Fixture', torrentName: 'Fixture', sizeBytes: 100, storageRoot: root }] });
  await writeFile(file, saved);

  const read = fs.readFileSync.bind(fs);
  const blocked = t.mock.method(fs, 'readFileSync', (target, ...args) => {
    if (target === file) throw Object.assign(new Error('File locked'), { code: 'EBUSY' });
    return read(target, ...args);
  });
  assert.throws(() => new OfflineDownloads(options), { kind: 'offlineCatalogue' });
  assert.equal(await readFile(file, 'utf8'), saved);
  blocked.mock.restore();

  assert.deepEqual(new OfflineDownloads(options).items.map(({ id }) => id), ['saved']);
});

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
  assert.deepEqual(changed.library.queue.items, [row]);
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

test('starting TV on a fallback volume preserves the playback queue without rebinding offline files', async (t) => {
  t.mock.method(Engine.prototype, 'start', async () => {});
  t.mock.method(StreamServer.prototype, 'listen', async () => {});
  t.mock.method(MediaTools.prototype, 'tools', async () => ({}));
  const temp = await mkdtemp(path.join(os.tmpdir(), 'torflix-tv-fallback-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const dataDir = path.join(temp, 'profile');
  const defaultDownloadDir = path.join(temp, 'primary');
  const hash = 'c'.repeat(40);
  const row = { id: 'queued', title: 'Fixture', torrentName: 'Fixture', source: 'magnet:?xt=urn:btih:' + hash, infoHash: hash, fileIndex: 0,
    paused: false, sizeBytes: 100, skipped: false, played: false };
  new Library(dataDir).saveQueue({ ...emptyQueue(), items: [row] });
  const file = path.join(dataDir, 'offline.json');
  await writeFile(file, JSON.stringify({ ...emptyQueue(), items: [{ ...row, retention: 'permanent' }] }));
  const ctx = await createCore({ dataDir, defaultDownloadDir, platform: 'android-tv', fallbackDownloadVolume: true, send() {} });
  t.after(() => ctx.preloader.destroy());
  assert.deepEqual(ctx.library.queue.items, [row]);
  assert.equal(ctx.offline.items.length, 0);
  assert.equal(ctx.offline.otherRoots[0].storageRoot, null);
  await assert.rejects(readFile(path.join(dataDir, 'legacy-cache.json')), { code: 'ENOENT' });
  const recovered = await createCore({ dataDir, defaultDownloadDir: path.join(temp, 'usb'), platform: 'android-tv', send() {} });
  t.after(() => recovered.preloader.destroy());
  assert.equal(recovered.offline.items[0].id, 'queued');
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

  // Android must reject the same path too. Its native volume picker can then use a fallback.
  await assert.rejects(createCore({ dataDir, defaultDownloadDir: mount, platform: 'android-tv', send() {} }),
    /registered Torflix cache is missing/);
  assert.equal(starts, 0);
  assert.deepEqual(await readdir(mount), []);
  assert.equal(await readFile(offlineFile, 'utf8'), catalogue);

  const commands = createCommands({ verifyDownloadFolder: (folder) => verifyDownloadFolder(dataDir, folder) }, {
    chooseFolder: async () => mount,
  });
  await assert.rejects(commands.chooseDownloadDir(), {
    kind: 'storage', message: /registered Torflix cache is missing/,
  });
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
  assert.deepEqual(recovered.library.queue.items, [queued]);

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
  assert.equal(offline.storageWaitReason(), 'storageUnavailable');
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
