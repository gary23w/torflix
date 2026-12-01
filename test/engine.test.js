// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import parseTorrent, { toTorrentFile } from 'parse-torrent';
import { Engine, guardHandshake } from '../src/main/engine.js';
import { isVerifiedFile } from '../src/main/pieces.js';
import { ResumeStore } from '../src/main/resume.js';
import { SettingsStore } from '../src/main/settings.js';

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

test('same-name legacy downloads get separate stores and damaged resumed bytes are rechecked', { timeout: 20000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'torflix-storage-'));
  let engine;
  t.after(async () => {
    await engine?.destroy();
    await rm(root, { recursive: true, force: true });
  });
  const oldRoot = path.join(root, 'selected');
  const cache = path.join(oldRoot, 'managed');
  const dataDir = path.join(root, 'data');
  await mkdir(cache, { recursive: true });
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
  assert.notEqual(engine.storagePath(legacy.infoHash), engine.storagePath(previousManaged.infoHash));
  await assert.rejects(engine.add(previousManaged.magnet, { infoHash: legacy.infoHash }), { kind: 'torrent' });
  await Promise.all(fixtures.map(async ({ infoHash, magnet, content }) => {
    const entry = await engine.add(magnet, { infoHash });
    assert.equal(entry.torrent.path, engine.storagePath(infoHash));
    assert.equal(isVerifiedFile(engine.file(entry, 0)), true);
    assert.deepEqual(Buffer.from(await engine.file(entry, 0).arrayBuffer()), content);
    await resume.saveBitfield(entry.torrent);
  }));
  assert.deepEqual(await readFile(path.join(oldRoot, name)), legacy.content);
  assert.deepEqual(await readFile(path.join(cache, name)), previousManaged.content);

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
  assert.equal(isVerifiedFile(engine.file(clearedEntry, 0)), false, 'cleanup cannot reimport a preserved original');
  assert.deepEqual(await readFile(path.join(cache, name)), previousManaged.content);
});
