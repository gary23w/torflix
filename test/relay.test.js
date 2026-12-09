// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Relay } from '../src/web/relay.js';
import { Reach, onlyPlayable } from '../src/web/reach.js';
import { createRelay } from '../relay/relay.js';

const A = 'aa'.repeat(20);
const answer = (status, body) => ({ ok: status < 400, status, json: async () => body, arrayBuffer: async () => body });

test('the relay is asked whether it answers at most once a minute', async () => {
  let asked = 0;
  let at = 0;
  const relay = new Relay({ address: 'https://relay.test/v1/relay', reach: null, now: () => at, fetchImpl: async (url) => (asked++, assert.equal(url, 'https://relay.test/v1/relay/health'), answer(200, { ok: true })) });
  assert.equal(await relay.available(), true);
  assert.equal(await relay.available(), true);
  assert.equal(asked, 1);
  at = 61_000;
  await relay.available();
  assert.equal(asked, 2);
  assert.equal(await new Relay({ address: '', reach: null }).available(), false);
  assert.equal(await new Relay({ address: 'https://x', reach: null, fetchImpl: async () => Promise.reject(new Error('down')) }).available(), false);
});

test('with the relay answering, the community lists leave nothing out', async () => {
  const social = { call: async () => ({ posts: [{ id: '1', infoHash: A }] }) };
  let up = true;
  onlyPlayable(social, new Reach({ trackers: [] }), { everything: async () => up });
  assert.equal((await social.call('feed')).posts.length, 1);
  up = false;
  assert.deepEqual(await social.call('feed'), { posts: [], unplayable: 1 });
});

test('a torrent nobody in reach has gets the relay as a source once its details are known', async () => {
  const engine = new EventEmitter();
  const seeds = [];
  const torrent = Object.assign(new EventEmitter(), { ready: false, destroyed: false, addWebSeed: (url) => seeds.push(url) });
  const relay = new Relay({ address: 'https://relay.test/v1/relay', reach: { playable: async () => new Set() } });
  relay.watch(engine);
  const entry = { infoHash: A, torrent, metadataKnown: true };
  engine.emit('added', entry);
  torrent.emit('ready');
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(seeds, [`https://relay.test/v1/relay/${A}/`]);
  assert.equal(entry.relayed, true);
});

/** A torrent client that has one torrent of two files, every piece held. */
function fakeClient() {
  const data = Buffer.from('0123456789abcdefghij');
  return {
    add(_id, opts) {
      const torrent = Object.assign(new EventEmitter(), {
        metadata: true, pieceLength: 8, destroyed: false, numPeers: 1, torrentFile: Buffer.from('d4:infoe'),
        files: [{ path: 'Film\\a.mp4', offset: 0, length: 12 }, { path: 'Film\\b.srt', offset: 12, length: 8 }],
        bitfield: { get: () => true }, select() {}, critical() {}, deselect() {}, destroy() { this.destroyed = true; },
      });
      torrent.store = new opts.store(8, { torrent });
      for (let i = 0; i < 3; i++) torrent.store.put(i, data.subarray(i * 8, i * 8 + 8));
      return torrent;
    },
  };
}

test('the relay answers a range of a file, and only to the pages it serves', async () => {
  const handle = createRelay({ origins: ['https://app.test'], makeClient: fakeClient });
  const get = (path, range, origin = 'https://app.test') => handle({ method: 'GET', path, range, origin });
  const details = await get(`${A}.torrent`);
  assert.equal(details.status, 200);
  assert.equal(details.body.toString(), 'd4:infoe');
  // Across two pieces of the first file, then the second file by its path.
  const part = await get(`${A}/Film/a.mp4`, 'bytes=6-11');
  assert.equal(part.status, 206);
  assert.equal(part.body.toString(), '6789ab');
  assert.equal(part.headers['Content-Range'], 'bytes 6-11/12');
  assert.equal((await get(`${A}/Film/b.srt`, 'bytes=0-99')).body.toString(), 'cdefghij');
  assert.equal((await get(`${A}/Film/a.mp4`, '')).status, 416);
  assert.equal((await get(`${A}/Film/none.mp4`, 'bytes=0-1')).status, 404);
  assert.equal((await get('nonsense/x', 'bytes=0-1')).status, 404);
  assert.equal((await get('health', '', 'https://other.test')).status, 403);
  assert.equal((await handle({ method: 'POST', path: 'health' })).status, 405);
});
