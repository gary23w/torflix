// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import parseTorrent, { toTorrentFile } from 'parse-torrent';
import { Engine, guardHandshake } from '../src/main/engine.js';
import { isVerifiedFile } from '../src/main/pieces.js';
import { ResumeStore } from '../src/main/resume.js';
import { SettingsStore } from '../src/main/settings.js';

test('ambiguous torrent filenames are rejected before either file can be written', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'torflix-collision-'));
  const engine = new Engine({ downloadDir: root, settings: new SettingsStore(root, root) });
  t.after(async () => { await engine.destroy(); await rm(root, { recursive: true, force: true }); });
  await engine.start();
  engine.client.tracker = false;
  engine.client.lsd = false;
  const bytes = toTorrentFile({ info: { name: 'Show', private: 1, 'piece length': 16384,
    pieces: createHash('sha1').update('aaaabbbb').digest(), files: ['Clip?.mkv', 'Clip.mkv'].map((name) => ({ path: [name], length: 4 })) } });
  const { infoHash } = await parseTorrent(bytes);
  await assert.rejects(engine.add(null, { bytes }), /cannot be stored separately/);
  assert.deepEqual(await readdir(engine.storagePath(infoHash)), []);
});

test('a destroyed peer whose encrypted handshake finishes late sends nothing, instead of crashing', async () => {
  const { default: Peer } = await import('webtorrent/lib/peer.js');
  const destroyed = Object.assign(Object.create(Peer.prototype), { swarm: null, wire: null });
  guardHandshake(Peer);
  guardHandshake(Peer);
  assert.equal(Peer.prototype.handshake.guarded, true);
  assert.doesNotThrow(() => destroyed.handshake());
  // A live peer still shakes hands.
  const sent = [];
  const live = Object.assign(Object.create(Peer.prototype), {
    swarm: { private: false, client: { dht: {}, peerId: 'p' }, infoHash: 'h' },
    wire: { handshake: (...args) => sent.push(args) },
  });
  live.handshake();
  assert.equal(sent.length, 1);
  assert.equal(live.sentHandshake, true);
});

test('a reused HTTP source must agree with the requested hash', async (t) => {
  const engine = new Engine({ downloadDir: os.tmpdir() });
  engine.client = {};
  engine.parseTorrent = parseTorrent;
  const source = 'https://example.invalid/title.torrent';
  const known = { source, infoHash: 'a'.repeat(40), ready: true, claim() {} };
  engine.entries.set(1, known);
  assert.equal(await engine.add(source, { infoHash: known.infoHash }), known);
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 302,
    headers: { location: 'magnet:?xt=urn:btih:' + known.infoHash } }));
  await assert.rejects(engine.add(source, { infoHash: 'b'.repeat(40) }), { kind: 'torrent', message: 'This link names a different torrent.' });
});

test('an offline HTTP source without saved metadata does not fetch the remote file', async (t) => {
  const engine = new Engine({ downloadDir: os.tmpdir() });
  engine.client = {};
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('Offline playback contacted the provider.'));
  const source = 'https://example.invalid/title.torrent';
  await assert.rejects(engine.add(source, { infoHash: 'a'.repeat(40), offlineOnly: true }), { kind: 'notDownloaded' });
  assert.equal(fetch.mock.callCount(), 0);
});

test('same-name legacy downloads get separate stores and damaged resumed bytes are rechecked', { timeout: 20000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'torflix-storage-'));
  let engine;
  t.after(async () => {
    await engine?.destroy();
    await rm(root, { recursive: true, force: true });
  });
  const realParent = path.join(root, 'storage-root');
  const alias = path.join(root, 'storage-alias');
  await mkdir(realParent);
  await symlink(realParent, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const oldRoot = path.join(alias, 'selected');
  const cache = path.join(oldRoot, 'managed');
  const dataDir = path.join(root, 'data');
  await mkdir(cache, { recursive: true });
  const imports = path.join(cache, '.imports');
  const receipt = 'a'.repeat(40);
  await mkdir(imports);
  await writeFile(path.join(imports, receipt), '');
  await writeFile(path.join(imports, 'b'.repeat(40) + '.copying'), 'unfinished');
  const name = 'SameName.wav';
  const pieceLength = 16384;
  const fixtures = await Promise.all([42, 84].map(async (value) => {
    const content = Buffer.alloc(pieceLength * 5, value);
    const pieces = [];
    for (let start = 0; start < content.length; start += pieceLength) {
      pieces.push(createHash('sha1').update(content.subarray(start, start + pieceLength)).digest());
    }
    const torrentFile = Buffer.from(toTorrentFile({
      info: { name, length: content.length, 'piece length': pieceLength, private: 1, pieces: Buffer.concat(pieces) },
    }));
    const { infoHash } = await parseTorrent(torrentFile);
    return { infoHash, torrentFile, content, magnet: 'magnet:?xt=urn:btih:' + infoHash };
  }));
  const [legacy, previousManaged] = fixtures;
  await writeFile(path.join(oldRoot, name), legacy.content);
  await writeFile(path.join(cache, name), previousManaged.content);
  const resume = new ResumeStore(path.join(dataDir, 'resume'));
  await Promise.all(fixtures.map((fixture) => resume.saveMetadata(fixture)));

  const start = async () => {
    const settings = new SettingsStore(dataDir, oldRoot);
    engine = new Engine({ downloadDir: cache, legacyDir: oldRoot, legacyHashes: new Set([legacy.infoHash]), settings, resume });
    await engine.start();
    engine.client.tracker = false;
    engine.client.lsd = false;
    engine.client.dht?.destroy();
    engine.client.dht = false;
  };

  await start();
  assert.deepEqual(await readdir(imports), [receipt], 'startup clears abandoned copies and keeps import receipts');
  assert.notEqual(engine.storagePath(legacy.infoHash), engine.storagePath(previousManaged.infoHash));
  await assert.rejects(engine.add(previousManaged.magnet, { infoHash: legacy.infoHash }), { kind: 'torrent' });
  const destination = path.join(engine.storagePath(legacy.infoHash), name);
  const partial = legacy.content.subarray(0, pieceLength);
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFile(destination, partial);
  const rename = t.mock.method(fs.promises, 'rename', async () => {
    throw Object.assign(new Error('File is busy'), { code: 'EBUSY' });
  });
  await assert.rejects(engine.add(legacy.magnet, { offlineOnly: true }), { code: 'EBUSY' });
  assert.deepEqual(await readFile(destination), partial);
  assert.deepEqual(await readFile(path.join(oldRoot, name)), legacy.content);
  assert.deepEqual(await readdir(imports), [receipt], 'the failed move leaves the original and no receipt');
  assert.equal((await engine.flatCacheRoots(legacy.infoHash)).length, 2);
  rename.mock.restore();
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('Cached metadata should open without a fetch.'));
  await Promise.all(fixtures.map(async ({ infoHash, magnet, content }, index) => {
    const offlineOnly = index === 0;
    const source = offlineOnly ? 'https://example.invalid/cached.torrent' : magnet;
    const entry = await engine.add(source, { infoHash, offlineOnly });
    assert.equal(entry.torrent.path, engine.storagePath(infoHash));
    assert.equal(isVerifiedFile(engine.file(entry, 0)), true);
    assert.deepEqual(Buffer.from(await engine.file(entry, 0).arrayBuffer()), content);
    await resume.saveBitfield(entry.torrent);
  }));
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(readFile(path.join(oldRoot, name)), { code: 'ENOENT' });
  await assert.rejects(readFile(path.join(cache, name)), { code: 'ENOENT' });

  await engine.destroy();
  await start();
  const unchanged = await engine.add(legacy.magnet, { offlineOnly: true });
  assert.ok(unchanged.torrent._hasStartupBitfield, 'unchanged storage reuses its piece map');
  assert.equal(isVerifiedFile(engine.file(unchanged, 0)), true);

  const damagedFile = path.join(engine.storagePath(legacy.infoHash), name);
  const removedHash = previousManaged.infoHash;
  const removedFolder = engine.storagePath(removedHash);
  await engine.destroy();
  engine = null;
  const damaged = Buffer.from(legacy.content);
  damaged[pieceLength * 3 + 17] ^= 1;
  await writeFile(damagedFile, damaged);

  await start();
  assert.equal(await engine.removeCachedStorage(removedHash), true);
  await assert.rejects(readFile(path.join(removedFolder, name)), { code: 'ENOENT' });
  const [damagedEntry, clearedEntry] = await Promise.all(fixtures.map(({ infoHash, magnet }) => engine.add(magnet, { infoHash })));
  assert.equal(isVerifiedFile(engine.file(damagedEntry, 0)), false);
  assert.equal(damagedEntry.torrent.bitfield.get(3), false);
  assert.equal(damagedEntry.torrent.bitfield.get(0), true);
  assert.equal(isVerifiedFile(engine.file(clearedEntry, 0)), false, 'cleanup leaves no legacy duplicate to reimport');
  await assert.rejects(readFile(path.join(cache, name)), { code: 'ENOENT' });
});
