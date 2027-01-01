// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Metadata } from '../src/main/metadata.js';
import { Titles } from '../src/main/titles.js';
import { META_VERSION } from '../src/shared/meta/resolve.js';

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'torflix-metadata-'));
  const browse = { fetchInfo: true, metaService: 'https://metadata.invalid' };
  const metadata = new Metadata({ dataDir, settings: { settings: { browse } } });
  t.after(async () => {
    try { await metadata.flush(); }
    finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
  });
  return { metadata, browse, dataDir };
}

test('queued metadata stops when disabled and can retry immediately when enabled', async (t) => {
  const { metadata, browse } = fixture(t);
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }));
  const want = { title: 'Example', kind: 'movie' };
  const pending = metadata.title(want);
  browse.fetchInfo = false;
  await assert.rejects(pending, { kind: 'disabled' });
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(metadata.peek(want), undefined);
  browse.fetchInfo = true;
  assert.equal(await metadata.title(want), null);
  assert.equal(fetch.mock.callCount(), 1);
});

test('queued direct metadata requests recheck the setting before contacting TVmaze', async (t) => {
  const { metadata, browse } = fixture(t);
  browse.metaService = '';
  metadata.direct = t.mock.fn(async () => []);
  const pending = metadata.episodes(42);
  browse.fetchInfo = false;
  await assert.rejects(pending, { kind: 'disabled' });
  assert.equal(metadata.direct.mock.callCount(), 0);
  browse.fetchInfo = true;
  assert.deepEqual(await metadata.episodes(42), []);
  assert.equal(metadata.direct.mock.callCount(), 1);
});

test('a direct lookup failing while disabled does not delay the next retry', async (t) => {
  const { metadata, browse } = fixture(t);
  browse.metaService = '';
  const want = { kind: 'tv', title: 'Example', tvmazeId: 42 };
  const started = Promise.withResolvers();
  const request = Promise.withResolvers();
  metadata.direct = () => {
    started.resolve();
    return request.promise;
  };
  const pending = metadata.title(want);
  await started.promise;
  browse.fetchInfo = false;
  request.reject(new Error('Network unavailable'));
  await assert.rejects(pending, { kind: 'disabled' });
  browse.fetchInfo = true;
  metadata.direct = async () => ({ id: 42, name: 'Example' });
  assert.equal((await metadata.title(want)).sourceId, 42);
});

test('concurrent episode lists share one request and retain the cached answer', async (t) => {
  const { metadata } = fixture(t);
  const episodes = [{ season: 1, number: 2 }];
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ v: META_VERSION, episodes }));
  const results = await Promise.all([metadata.episodes(1), metadata.episodes(1)]);
  assert.deepEqual(results, [episodes, episodes]);
  assert.deepEqual(await metadata.episodes(1), episodes);
  assert.equal(fetch.mock.callCount(), 1);
});

test('metadata prunes expired and excess titles before writing during a session', async (t) => {
  const { metadata, dataDir } = fixture(t);
  const at = Date.now() - 5000;
  for (let i = 0; i < 3000; i++) metadata.entries[i] = { at: at + i, ttl: 60000, value: null };
  metadata.entries.expired = { at, ttl: 1, value: null };
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }));
  const want = { title: 'Example', kind: 'movie' };
  await metadata.title(want);
  await metadata.flush();
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'metadata-cache.json'), 'utf8'));
  assert.equal(Object.keys(metadata.entries).length, 3000);
  assert.equal(metadata.entries.expired, undefined);
  assert.equal(metadata.entries[0], undefined);
  assert.equal(metadata.peek(want), null);
  assert.deepEqual(saved.entries, metadata.entries);
});

test('new title lookups discard expired copies even for titles never revisited', async () => {
  const titles = new Titles({ browse: { titles: new Map() }, search: { quick: async () => ({ results: [] }) } });
  titles.copies.set('old', { at: 0, torrents: [] });
  await titles.findCopies({ key: 'fresh', title: 'Example', kind: 'movie' });
  assert.deepEqual([...titles.copies.keys()], ['fresh']);
});
