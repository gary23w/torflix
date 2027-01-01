// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as settled } from 'node:timers/promises';
import { Engine } from '../src/main/engine.js';
import { Preloader } from '../src/main/preloader.js';
import { Prefetch } from '../src/main/prefetch.js';

const row = { key: 'one', link: 'fixture' };

function setup() {
  const adds = [];
  const removed = [];
  const engine = {
    entries: new Map(),
    add() {
      const lookup = Promise.withResolvers();
      adds.push(lookup);
      return lookup.promise;
    },
    files: () => [],
    remove: async (entry) => removed.push(entry),
  };
  const prefetch = new Prefetch({ engine });
  const events = [];
  prefetch.on('prefetched', (result) => events.push(result.key));
  prefetch.on('thumbnail', (result) => events.push(result.image));
  return { engine, prefetch, events, adds, removed };
}

test('late metadata after reset cannot publish results or suppress a retry', async () => {
  const { prefetch, events, adds, removed } = setup();
  const entry = { origin: 'prefetch' };
  prefetch.request([row]);
  await prefetch.reset();
  adds[0].resolve(entry);
  await settled();
  assert.deepEqual(removed, [entry]);
  assert.deepEqual(events, []);
  assert.deepEqual(prefetch.snapshot([row.key]).prefetched, []);
  prefetch.request([row]);
  await prefetch.reset();
  adds[1].reject(new Error('cancelled'));
  await settled();
  prefetch.request([row]);
  assert.equal(adds.length, 3);
  adds[2].resolve(entry);
  await settled();
  assert.deepEqual(events, [row.key]);
});

test('progress updates reuse pending lookups and stale jobs leave a new search alone', async () => {
  const { prefetch, events, adds, removed } = setup();
  const entry = { origin: 'prefetch' };
  prefetch.request([row]);
  await prefetch.reset();
  prefetch.request([row]);
  adds[0].resolve(entry);
  await settled();
  prefetch.request([row]);
  assert.equal(adds.length, 2);
  assert.deepEqual(events, []);
  assert.deepEqual(removed, []);
  adds[1].resolve(entry);
  await settled();
  assert.deepEqual(events, [row.key]);
});

test('reset during image fetch suppresses late thumbnails and keeps a warming preview', async () => {
  const { engine, prefetch, events, adds, removed } = setup();
  const image = Promise.withResolvers();
  const torrent = { pieceLength: 4096, pieces: [0], select() {}, deselect() {} };
  const entry = { origin: 'prefetch', torrent };
  engine.entries.set(1, entry);
  engine.files = () => [{ path: 'cover.jpg', index: 0, length: 2048 }];
  engine.file = () => ({ _torrent: torrent, offset: 0, length: 2048, arrayBuffer: () => image.promise });
  prefetch.request([row]);
  adds[0].resolve(entry);
  await settled();
  entry.warming = true;
  await prefetch.reset();
  image.resolve(new ArrayBuffer(2048));
  await settled();
  assert.deepEqual(events, [row.key]);
  assert.deepEqual(removed, []);
  assert.deepEqual(prefetch.snapshot([row.key]).thumbnails, {});
});

test('a resolving preview survives search reset and owns cleanup after cancellation', async (t) => {
  const engine = new Engine({ downloadDir: '.', settings: {} });
  engine.client = {};
  const infoHash = 'a'.repeat(40);
  engine.infoHashOf = async () => infoHash;
  const metadata = Promise.withResolvers();
  const entry = { infoHash, origin: 'prefetch', readyPromise: metadata.promise, deadline() {} };
  engine.entries.set(1, entry);
  const removed = [];
  engine.remove = async (e) => removed.push(e);
  const settings = { settings: { playback: { prebufferTitles: true } } };
  const preview = new Preloader({ engine, settings });
  t.after(() => preview.destroy());
  const pending = preview.preload({ infoHash, link: 'magnet:?xt=urn:btih:' + infoHash, reason: 'title' });
  await settled();
  await new Prefetch({ engine }).reset();
  assert.deepEqual(removed, []);
  await preview.cancel();
  metadata.resolve(entry);
  await pending;
  assert.deepEqual(removed, [entry]);
});
