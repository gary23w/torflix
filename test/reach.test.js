// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { Reach, onlyPlayable } from '../src/web/reach.js';

const A = 'aa'.repeat(20);
const B = 'bb'.repeat(20);
const C = '00ff'.repeat(10);
const binary = (hex) => hex.replace(/../g, (p) => String.fromCharCode(parseInt(p, 16)));

/** Trackers that answer a scrape from `seeds` (tracker address -> info hash -> complete copies). */
function sockets(seeds, asked = []) {
  return class {
    constructor(url) {
      this.url = url;
      queueMicrotask(() => (seeds[url] ? this.onopen() : this.onerror()));
    }
    send(text) {
      const { action, info_hash: hashes } = JSON.parse(text);
      asked.push([this.url, action, hashes.length]);
      const files = {};
      for (const h of hashes) for (const [hex, complete] of Object.entries(seeds[this.url])) if (binary(hex) === h) files[h] = { complete, incomplete: 3 };
      queueMicrotask(() => this.onmessage({ data: JSON.stringify({ action: 'scrape', files }) }));
    }
    close() {}
  };
}

test('a torrent is playable in a tab when a tracker lists a complete copy', async () => {
  const asked = [];
  let at = 0;
  const reach = new Reach({ trackers: ['wss://one', 'wss://two', 'wss://down'], Socket: sockets({ 'wss://one': { [A]: 0, [B]: 0 }, 'wss://two': { [A]: 2, [C]: 1 } }, asked), now: () => at });
  assert.deepEqual([...(await reach.playable([A, B, C, A, 'not a hash']))].sort(), [C, A].sort());
  assert.deepEqual(asked, [['wss://one', 'scrape', 3], ['wss://two', 'scrape', 3]]);
  // Known for a minute, then asked again.
  await reach.playable([A, B]);
  assert.equal(asked.length, 2);
  at = 61_000;
  await reach.playable([A]);
  assert.equal(asked.length, 4);
});

test('no tracker answering leaves nothing playable', async () => {
  const reach = new Reach({ trackers: ['wss://down'], Socket: sockets({}) });
  assert.equal((await reach.playable([A])).size, 0);
});

test('the community lists keep only what can be played, and a member’s own posts', async () => {
  const social = { call: async (action) => (action === 'status' ? { available: true } : { posts: [{ id: '1', infoHash: A }, { id: '2', infoHash: B }, { id: '3', infoHash: B, mine: true }] }) };
  onlyPlayable(social, new Reach({ trackers: ['wss://one'], Socket: sockets({ 'wss://one': { [A]: 1 } }) }));
  assert.deepEqual(await social.call('status'), { available: true });
  const out = await social.call('feed');
  assert.deepEqual(out.posts.map((p) => [p.id, p.playable]), [['1', true], ['3', false]]);
  assert.equal(out.unplayable, 1);
});

test('the copies of one torrent are counted as the largest any tracker gives (bridges online, for one)', async () => {
  const reach = new Reach({ trackers: ['wss://one', 'wss://two'], Socket: sockets({ 'wss://one': { [A]: 2 }, 'wss://two': { [A]: 3 } }) });
  assert.equal(await reach.seeds(A), 3, 'the trackers overlap: never their sum');
  assert.equal(await reach.seeds(B), 0);
});
