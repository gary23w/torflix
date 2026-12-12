// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Preloader } from '../src/main/preloader.js';
import { Library } from '../src/main/library.js';

const WATCHED = 'a'.repeat(40);
const NEW = 'b'.repeat(40);
const LENGTH = 4 * 1024 ** 3;

/** A preloader over a fake engine that records what it removes. */
function rig(library) {
  const removed = [];
  const engine = {
    // A fresh start of the app: the torrent is added again, as a preload nobody claimed yet.
    async add(_link, { infoHash }) {
      return { infoHash, origin: 'preload', claimed: false, torrent: { numPeers: 0 }, claim() {} };
    },
    files: () => [{ index: 0, path: 'Film.mkv', length: LENGTH, kind: 'video' }],
    file: () => ({ length: LENGTH, offset: 0, _torrent: { pieceLength: 1024 * 1024, pieces: { length: LENGTH / (1024 * 1024) } } }),
    async remove(entry, { destroyStore }) {
      removed.push({ infoHash: entry.infoHash, destroyStore });
    },
  };
  const settings = { settings: { playback: { prebufferTitles: true }, search: { preloadTopResult: false } } };
  return { preloader: new Preloader({ engine, settings, library }), removed };
}

test('leaving a title page keeps the data of a film played before, and deletes a new one', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'torflix-preload-'));
  const library = new Library(dir);
  library.opened({ infoHash: WATCHED, fileIndex: 0, source: `magnet:?xt=urn:btih:${WATCHED}`, title: 'Film', torrentName: 'Film' });
  const { preloader, removed } = rig(library);
  t.after(async () => {
    await preloader.destroy();
    await library.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (const hash of [WATCHED, NEW]) {
    await preloader.preload({ link: `magnet:?xt=urn:btih:${hash}`, infoHash: hash, reason: 'title', owner: 'movie:film:', positionSecs: 265, durationSecs: 9421 });
    await preloader.cancel({ owner: 'movie:film:' });
  }
  assert.deepEqual(removed, [
    { infoHash: WATCHED, destroyStore: false },
    { infoHash: NEW, destroyStore: true },
  ]);
});

test('switching a preview within a pack warms the chosen episode and leaves missing episodes unselected', async (t) => {
  const { preloader } = rig(null);
  t.after(() => preloader.destroy());
  preloader.engine.files = () => [1, 2].map((n) => ({ index: n, path: `Season 1/Episode ${n}.mp4`, kind: 'video', length: LENGTH }));
  const warm = (episode) => preloader.preload({ link: 'fixture', infoHash: NEW, reason: 'title', pick: { season: 1, episode } });
  assert.equal((await warm(1)).fileIndex, 1);
  assert.equal((await warm(2)).fileIndex, 2);
  const missing = await warm(3);
  assert.equal(missing.phase, 'failed');
  assert.equal(missing.fileIndex, null);
});

test('a preview waits for its playback ranges even when other pieces are already downloaded', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { preloader } = rig(null);
  t.after(() => preloader.destroy());
  const pieceLength = 1024 * 1024;
  const have = new Set(Array.from({ length: 25 }, (_, i) => i + 13));
  const torrent = { pieceLength, pieces: { length: 80 }, bitfield: { get: (i) => have.has(i) } };
  preloader.engine.file = () => ({ offset: 0, length: 80 * pieceLength, downloaded: have.size * pieceLength, _torrent: torrent });
  await preloader.preload({ link: 'fixture', infoHash: NEW, reason: 'title', positionSecs: 50, durationSecs: 80 });
  t.mock.timers.tick(1000);
  assert.equal(preloader.status().phase, 'buffering');
  assert.equal(preloader.status().bufferedBytes, 0);

  for (let i = 0; i < 12; i++) have.add(i);
  have.add(78).add(79);
  t.mock.timers.tick(1000);
  assert.equal(preloader.status().phase, 'buffering');
  assert.equal(preloader.status().bufferedBytes, 14 * pieceLength);

  // Seek coverage includes one byte in the final piece at the requested inclusive end.
  for (let i = 48; i <= 58; i++) have.add(i);
  t.mock.timers.tick(1000);
  assert.equal(preloader.status().phase, 'ready');
  assert.equal(preloader.status().progress, 1);
});

test('a short preview selects the missing end without counting its overlap with the start', async (t) => {
  const { preloader } = rig(null);
  t.after(() => preloader.destroy());
  const selected = [];
  const pieceLength = 1024 * 1024;
  const torrent = {
    ready: true, pieceLength, pieces: { length: 13 }, bitfield: { get: () => false },
    _selections: { _items: selected, insert: (selection) => selected.push(selection), sort() {} },
    critical() {},
  };
  preloader.engine.file = () => ({ offset: 0, length: 13 * pieceLength, _torrent: torrent });
  const status = await preloader.preload({ link: 'fixture', infoHash: NEW, reason: 'title' });
  assert.deepEqual(selected.map(({ from, to }) => [from, to]), [[0, 11], [12, 12]]);
  assert.equal(status.targetBytes, 13 * pieceLength);
});
