// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Cache, diskBytes, managedCacheDir, TORRENT_STORAGE, torrentStoragePath } from '../src/main/cache.js';
import { Engine } from '../src/main/engine.js';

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
  for (const operation of ['enforce', 'clear']) {
    const film = managedFile(owned, 'a'.repeat(40));
    fs.writeFileSync(film, Buffer.alloc(MiB, 42));
    await cache[operation]();
    assert.equal(fs.existsSync(film), false);
    assert.equal(fs.readFileSync(original, 'utf8'), 'keep');
    assert.equal(fs.readFileSync(flatBackup, 'utf8'), 'keep this too');
  }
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
