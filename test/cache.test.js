// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import parseTorrent, { toTorrentFile } from 'parse-torrent';
import { Cache, diskBytes, managedCacheDir, originalCache, TORRENT_STORAGE, torrentStoragePath, verifyDownloadFolder } from '../src/main/cache.js';
import { ResumeStore } from '../src/main/resume.js';
import { Library } from '../src/main/library.js';
import { Engine } from '../src/main/engine.js';
import { createCore } from '../src/main/core.js';
import { MediaTools } from '../src/main/media-tools.js';
import { StreamServer } from '../src/main/stream-server.js';

const MiB = 1024 * 1024;

function cacheOf(dir, { limitGb, open = [] }) {
  const engine = new Engine({ downloadDir: dir });
  engine.entries = new Map(open.map((infoHash, i) => [i, { infoHash, torrent: { name: 'SameName.mkv' } }]));
  return new Cache({
    managedDir: dir,
    engine,
    library: { queue: { items: [] } },
    settings: { settings: { storage: { cacheLimitGb: limitGb, cleanupAfterDays: null } } },
  });
}

function managedFile(dir, infoHash, name = 'SameName.mkv') {
  const storage = torrentStoragePath(dir, infoHash);
  fs.mkdirSync(storage, { recursive: true });
  return path.join(storage, name);
}

/** A file `length` long with only its first `written` bytes on disk, as a partial download is. */
function sparseFile(file, length, written) {
  fs.writeFileSync(file, '');
  if (process.platform === 'win32') execFileSync('fsutil', ['sparse', 'setflag', file], { stdio: 'ignore' });
  const fd = fs.openSync(file, 'r+');
  fs.writeSync(fd, Buffer.alloc(written, 1), 0, written, 0);
  fs.ftruncateSync(fd, length);
  fs.closeSync(fd);
}

test('clearing idle streaming data keeps episode progress and protects an explicitly queued file', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'torflix-stream-cache-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cache = cacheOf(dir, { limitGb: null });
  const library = new Library(path.join(dir, 'profile'));
  cache.library = library;
  const hash = 'c'.repeat(40), queuedHash = 'd'.repeat(40);
  const row = { id: 'last', source: 'magnet:?xt=urn:btih:' + hash, infoHash: hash, fileIndex: 0,
    torrentName: 'Fixture', title: 'Fixture.S01E02.mkv', sizeBytes: 6, playbackOnly: true };
  const manual = { ...row, id: 'manual', infoHash: queuedHash, source: 'magnet:?xt=urn:btih:' + queuedHash, playbackOnly: false };
  library.saveQueue({ items: [row, manual], current: row.id });
  library.opened(row);
  library.progress(hash, 0, { positionSecs: 32, durationSecs: 80, watchedSecs: 12 });
  const streamFile = managedFile(dir, hash), queuedFile = managedFile(dir, queuedHash);
  fs.writeFileSync(streamFile, 'pieces');
  fs.writeFileSync(queuedFile, 'queued');
  await cache.clear();
  await library.flush();
  const reopened = new Library(path.join(dir, 'profile'));
  assert.equal(fs.existsSync(streamFile), false);
  assert.equal(fs.existsSync(queuedFile), true);
  assert.equal(reopened.get(hash, 0).watchTimeSecs, 12);
  assert.equal(reopened.get(hash, 0).episode.episode, 2);
  assert.equal(reopened.resumePosition(hash, 0), 32);
  assert.equal(reopened.queue.current, row.id);
});

test('a partial download counts what it holds, not its length, against the size limit', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'torflix-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const film = managedFile(dir, 'a'.repeat(40));
  try {
    sparseFile(film, 3_000_000_000, MiB);
  } catch {
    return t.skip('no sparse files here');
  }
  if (diskBytes(fs.statSync(film)) >= 1_000_000_000) return t.skip('no sparse files here');
  // Nothing is open, as at start-up: only the limit decides.
  const cache = cacheOf(dir, { limitGb: 1 });
  assert.ok((await cache.usage()).bytes < 100 * MiB);
  await cache.enforce();
  assert.ok(fs.existsSync(film), 'a film watched for a while is kept, with its resume point');
});

test('cache measures every episode and expires a torrent only after its newest file ages out', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'torflix-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = managedFile(dir, 'a'.repeat(40), 'episode1.mkv');
  const next = path.join(path.dirname(first), 'extras', 'episode2.mkv');
  fs.mkdirSync(path.dirname(next));
  fs.writeFileSync(first, Buffer.alloc(MiB, 1));
  fs.writeFileSync(next, Buffer.alloc(MiB, 2));
  const old = new Date(Date.now() - 2 * 86_400_000);
  fs.utimesSync(first, old, old);
  const cache = cacheOf(dir, { limitGb: null });
  cache.settings.settings.storage.cleanupAfterDays = 1;
  const usage = await cache.usage();
  assert.equal(usage.files, 2);
  assert.equal(usage.bytes, diskBytes(fs.statSync(first)) + diskBytes(fs.statSync(next)));
  await cache.enforce();
  assert.ok(fs.existsSync(first) && fs.existsSync(next));
  fs.utimesSync(next, old, old);
  await cache.enforce();
  assert.equal(fs.existsSync(path.dirname(first)), false);
});

test('over the limit, the oldest download nothing has open goes first', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'torflix-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const hashes = ['a', 'b', 'c', 'd'].map((letter) => letter.repeat(40));
  hashes.forEach((infoHash, i) => {
    const file = managedFile(dir, infoHash);
    fs.writeFileSync(file, Buffer.alloc(2 * MiB, 1));
    const at = new Date(Date.now() - (hashes.length - i) * 60_000);
    fs.utimesSync(file, at, at);
  });
  // 8 MiB on disk, 5 MB allowed. Every torrent has the same filename.
  await cacheOf(dir, { limitGb: 0.005, open: [hashes[1]] }).enforce();
  assert.deepEqual(fs.readdirSync(path.join(dir, TORRENT_STORAGE)).sort(), [hashes[1], hashes[3]]);
});

test('both cleanup paths leave unrelated files in the selected folder alone', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'torflix-managed-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const shared = path.join(root, 'shared');
  fs.mkdirSync(shared);
  fs.mkdirSync(path.join(shared, 'Family'));
  const original = path.join(shared, 'Family', 'photo.txt');
  fs.writeFileSync(original, 'keep');
  const owned = await managedCacheDir(profile, shared);
  assert.equal(await managedCacheDir(profile, shared), owned);
  const { device } = await cacheOf(owned, { limitGb: 1 }).usage();
  assert.ok(device.capacityBytes > 0);
  assert.ok(device.availableBytes >= 0 && device.availableBytes <= device.capacityBytes);
  const cache = cacheOf(owned, { limitGb: 0 });
  const flatBackup = path.join(owned, 'PreviousLayout.mp4');
  fs.writeFileSync(flatBackup, 'keep this too');
  const flatUsage = await cache.usage();
  assert.equal(flatUsage.files, 1);
  assert.equal(flatUsage.bytes, diskBytes(fs.statSync(flatBackup)));
  assert.equal(flatUsage.legacyBytes, flatUsage.bytes);
  assert.equal(flatUsage.reclaimableBytes, 0);
  for (const operation of ['enforce', 'clear']) {
    const film = managedFile(owned, 'a'.repeat(40));
    fs.writeFileSync(film, Buffer.alloc(MiB, 42));
    await cache[operation]();
    assert.equal(fs.existsSync(film), false);
    assert.equal(fs.readFileSync(original, 'utf8'), 'keep');
    assert.equal(fs.readFileSync(flatBackup, 'utf8'), 'keep this too');
  }
});

test('a cache deleted from the same volume can be rebuilt, and a replacement needs an explicit selection', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'torflix-cache-volume-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const mount = path.join(root, 'mount');
  fs.mkdirSync(mount);
  const owned = await managedCacheDir(dataDir, mount);
  fs.rmdirSync(owned);
  await verifyDownloadFolder(dataDir, mount);
  assert.equal(await managedCacheDir(dataDir, mount), owned);
  assert.ok(fs.statSync(owned).isDirectory());

  const original = path.join(root, 'original');
  fs.renameSync(mount, original);
  fs.mkdirSync(mount);
  const personal = path.join(mount, 'personal.txt');
  fs.writeFileSync(personal, 'personal');
  await assert.rejects(verifyDownloadFolder(dataDir, mount), /registered Torflix cache is missing/);
  await assert.rejects(managedCacheDir(dataDir, mount), /registered Torflix cache is missing/);
  assert.deepEqual(fs.readdirSync(mount), ['personal.txt']);
  const replacement = await managedCacheDir(dataDir, mount, { replaceMissing: true });
  assert.notEqual(replacement, owned);
  assert.equal(await managedCacheDir(dataDir, mount), replacement);
  assert.ok(fs.existsSync(path.join(original, path.basename(owned))));
  assert.equal(fs.readFileSync(personal, 'utf8'), 'personal');
});

test('the first cache scan moves legacy downloads into the size limit and Clear cache', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'torflix-legacy-scan-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const selected = path.join(root, 'selected');
  fs.mkdirSync(selected);
  const owned = await managedCacheDir(dataDir, selected);
  const resume = new ResumeStore(path.join(dataDir, 'resume'));
  const old = Buffer.alloc(MiB, 42);
  const hashes = new Set();
  const changed = Buffer.from(old);
  changed[MiB / 2] = 0;
  for (const [name, actual] of [['Film.mkv', old], ['Different contents.mkv', Buffer.alloc(MiB, 84)],
    ['Edited.mkv', changed], ['Partial.mkv', old.subarray(0, MiB / 4)]]) {
    const source = path.join(selected, name);
    fs.writeFileSync(source, actual);
    const torrentFile = Buffer.from(toTorrentFile({
      info: { name, length: old.length, 'piece length': MiB / 4, private: 1,
        pieces: Buffer.concat(Array(4).fill(createHash('sha1').update(old.subarray(0, MiB / 4)).digest())) },
    }));
    const { infoHash } = await parseTorrent(torrentFile);
    hashes.add(infoHash);
    await resume.saveMetadata({ infoHash, torrentFile });
  }
  const engine = new Engine({ downloadDir: owned, legacyDir: selected, legacyHashes: hashes, resume });
  engine.parseTorrent = parseTorrent;
  const library = { queue: { items: [] } };
  const settings = { settings: { storage: { cacheLimitGb: null, cleanupAfterDays: null } } };
  const cache = new Cache({ managedDir: owned, engine, library, settings });
  const [hash] = hashes;
  const usage = await cache.usage();
  assert.equal(usage.files, 1);
  assert.equal(usage.reclaimableDownloads, 1);
  assert.equal(usage.bytes, diskBytes(fs.statSync(path.join(engine.storagePath(hash), 'Film.mkv'))));
  assert.equal(fs.existsSync(path.join(selected, 'Film.mkv')), false);
  assert.equal((await cache.clear()).removedDownloads, 1);
  assert.deepEqual(fs.readFileSync(path.join(selected, 'Edited.mkv')), changed);
  assert.deepEqual(fs.readFileSync(path.join(selected, 'Partial.mkv')), old.subarray(0, MiB / 4));
  assert.deepEqual(fs.readFileSync(path.join(selected, 'Different contents.mkv')), Buffer.alloc(MiB, 84));
});

test('shared startup registers the cache, records legacy hashes and clears only managed files', async (t) => {
  t.mock.method(Engine.prototype, 'start', async () => {});
  t.mock.method(StreamServer.prototype, 'listen', async () => {});
  t.mock.method(MediaTools.prototype, 'tools', async () => ({}));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'torflix-cache-startup-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'profile');
  const downloadDir = path.join(root, 'downloads');
  fs.mkdirSync(path.join(dataDir, 'resume'), { recursive: true });
  fs.mkdirSync(downloadDir);
  const hash = 'b'.repeat(40);
  fs.writeFileSync(path.join(dataDir, 'resume', hash + '.torrent'), 'fixture metadata');
  const personal = path.join(downloadDir, 'photo.jpg');
  fs.writeFileSync(personal, 'personal');
  const init = () => createCore({ dataDir, defaultDownloadDir: downloadDir, platform: 'desktop', send() {} });
  const first = await init();
  t.after(() => first.preloader.destroy());
  const cache = first.engine.downloadDir;
  assert.equal(fs.realpathSync.native(path.dirname(cache)), fs.realpathSync.native(downloadDir));
  assert.ok(first.engine.legacyHashes.has(hash));
  const film = managedFile(cache, hash);
  fs.writeFileSync(film, Buffer.alloc(MiB, 1));
  const reopened = await init();
  t.after(() => reopened.preloader.destroy());
  const usage = await reopened.cache.usage();
  assert.equal(usage.cacheDirectory, cache);
  assert.ok(usage.device.availableBytes > 0);
  assert.equal(usage.bytes, diskBytes(fs.statSync(film)));
  assert.equal((await reopened.cache.clear()).removedDownloads, 1);
  assert.equal(fs.existsSync(film), false);
  assert.equal(fs.readFileSync(personal, 'utf8'), 'personal');
});

test('temporary expiry waits for every downloaded episode sharing the same torrent', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'torflix-episode-expiry-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const infoHash = 'b'.repeat(40);
  const file = managedFile(root, infoHash);
  fs.writeFileSync(file, 'fixture');
  const cache = cacheOf(root, { limitGb: null });
  cache.offline = { items: [{ infoHash, expired: true }, { infoHash, expired: false }],
    isExpired: (item) => item.expired, isCachedTemporary: () => true, evictCached: (_hash, remove) => remove() };
  await cache.enforce();
  assert.equal(fs.existsSync(file), true);
  cache.offline.items[1].expired = true;
  await cache.enforce();
  assert.equal(fs.existsSync(file), false);
});

test('an expiry scan rechecks a pack when a fresh sibling arrives during the scan', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'torflix-expiry-race-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const infoHash = 'e'.repeat(40);
  const file = managedFile(root, infoHash);
  fs.writeFileSync(file, 'keep the fresh episode');
  const cache = cacheOf(root, { limitGb: null });
  cache.offline = { items: [{ infoHash, expired: true }],
    isExpired: (item) => item.expired, isCachedTemporary: () => true, evictCached: (_hash, remove) => remove() };
  const scan = cache.enforce();
  cache.offline.items.push({ infoHash, expired: false });
  await scan;
  assert.equal(fs.readFileSync(file, 'utf8'), 'keep the fresh episode');
});

test('Android can register a cache and preserve the original volume when hard links are denied', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'torflix-android-cache-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const drive = path.join(root, 'drive');
  fs.mkdirSync(drive);
  t.mock.method(fs.promises, 'link', async () => {
    throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
  });
  const [first, second] = await Promise.all([managedCacheDir(profile, drive), managedCacheDir(profile, drive)]);
  assert.equal(first, second);
  assert.equal(await managedCacheDir(profile, drive), first);
  assert.equal(fs.readdirSync(drive).length, 2);
  for (const name of ['drive-one', 'drive-two']) {
    fs.renameSync(drive, path.join(root, name));
    fs.mkdirSync(drive);
    await assert.rejects(managedCacheDir(profile, drive), /registered Torflix cache is missing/);
    const current = await managedCacheDir(profile, drive, { replaceMissing: true });
    assert.notEqual(current, first);
    assert.equal(originalCache(profile, current), first);
    assert.equal(await managedCacheDir(profile, drive), current);
  }
});

test('an interrupted cache registration can be retried without overwriting a concurrent winner', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'torflix-registration-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, 'profile');
  const registry = path.join(data, 'cache-roots');
  const write = fs.promises.writeFile;
  const fail = t.mock.method(fs.promises, 'writeFile', async (file, value, options) => {
    if (path.dirname(file) !== registry) return write(file, value, options);
    await write(file, value.slice(0, 6), options);
    throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' });
  });
  await assert.rejects(managedCacheDir(data, root), { code: 'ENOSPC' });
  fail.mock.restore();
  assert.deepEqual(fs.readdirSync(registry), []);
  const [a, b] = await Promise.all([managedCacheDir(data, root), managedCacheDir(data, root)]);
  assert.equal(a, b);
  const [record] = fs.readdirSync(registry);
  fs.writeFileSync(path.join(registry, record), 'broken');
  await assert.rejects(managedCacheDir(data, root), /Invalid Torflix/);
  const replacement = await managedCacheDir(data, root, { replaceMissing: true });
  assert.notEqual(replacement, a);
  assert.equal(await managedCacheDir(data, root), replacement);
});
