// SPDX-License-Identifier: MIT OR Apache-2.0
// Several relays: each torrent has its own order of them, the same in every tab, and a tab
// turns to the next when one does not answer.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Relay, relayOrder } from '../src/web/relay.js';

const A = 'https://a.test/v1/relay';
const B = 'https://b.test/v1/relay';
const C = 'https://c.test/v1/relay';
const hashOf = (n) => n.toString(16).padStart(40, '0');
const answer = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer });
const member = () => ({ account: { address: 'Member', token: 's' }, signIn: async () => {} });

test('a torrent has one order of the relays, whatever order they are listed in', () => {
  const hash = hashOf(77);
  assert.deepEqual(relayOrder([A, B, C], hash), relayOrder([C, A, B], hash));
  assert.deepEqual(relayOrder([A, B, C], hash.toUpperCase()), relayOrder([A, B, C], hash));
  assert.equal(relayOrder([A, B, C], hash).length, 3);
  assert.deepEqual(relayOrder([], hash), []);
});

test('the torrents spread over the relays, none left idle or carrying most', () => {
  const first = { [A]: 0, [B]: 0, [C]: 0 };
  for (let n = 0; n < 600; n++) first[relayOrder([A, B, C], hashOf(n * 7919 + 13))[0]] += 1;
  for (const count of Object.values(first)) assert.ok(count > 140 && count < 260, `a third each, roughly: ${JSON.stringify(first)}`);
});

test('losing a relay moves only the torrents that were its own', () => {
  for (let n = 0; n < 200; n++) {
    const hash = hashOf(n * 31 + 5);
    const before = relayOrder([A, B, C], hash);
    const after = relayOrder([A, B], hash);
    if (before[0] !== C) assert.equal(after[0], before[0]);
    else assert.equal(after[0], before[1]);
  }
});

test('a relay that gives no ticket is passed over, and tried last for a while', async () => {
  let at = 1_000_000;
  const asked = [];
  const hash = hashOf(1);
  const [first, second] = relayOrder([A, B, C], hash);
  const relay = new Relay({
    addresses: [A, B, C],
    reach: null,
    social: member(),
    now: () => at,
    fetchImpl: async (url) => {
      asked.push(url);
      if (url.startsWith(first)) throw new Error('down');
      return answer(200, { ticket: `t-${url}`, expires: at + 12 * 3600_000 });
    },
  });
  const picked = await relay.pick(hash);
  assert.equal(picked.address, second);
  assert.deepEqual(asked, [`${first}/ticket`, `${second}/ticket`]);
  // Meanwhile every torrent tries it last, its own included.
  assert.equal(relay.order(hash).at(-1), first);
  assert.equal(relay.order(hash)[0], second);
  // A minute on it is given another chance.
  at += 61_000;
  assert.equal(relay.order(hash)[0], first);
});

test('details are asked of the next relay when one fails, not when one found nothing', async () => {
  const hash = hashOf(2);
  const [first, second] = relayOrder([A, B], hash);
  const make = (statusOfFirst) => {
    const asked = [];
    const relay = new Relay({
      addresses: [A, B],
      reach: null,
      social: member(),
      fetchImpl: async (url) => {
        if (url.endsWith('/ticket')) return answer(200, { ticket: 't', expires: Date.now() + 12 * 3600_000 });
        asked.push(url);
        return url.startsWith(first) ? answer(statusOfFirst, {}) : answer(200, {});
      },
    });
    return { relay, asked };
  };
  // The relay's host failed: the other relay is asked, and answers.
  const failed = make(503);
  assert.deepEqual([...(await failed.relay.details(hash))], [1, 2, 3]);
  assert.deepEqual(failed.asked, [`${first}/t/${hash}.torrent`, `${second}/t/${hash}.torrent`]);
  // The relay looked and found nobody: asking another would only wait as long again.
  const nothing = make(404);
  assert.equal(await nothing.relay.details(hash), null);
  assert.equal(nothing.asked.length, 1);
});

test('with one relay everything is as it was', async () => {
  const relay = new Relay({ address: A, reach: null, social: member(), fetchImpl: async (url) => (url.endsWith('/health') ? answer(200, { ok: true }) : answer(200, { ticket: 't', expires: Date.now() + 12 * 3600_000 })) });
  assert.equal(relay.address, A);
  assert.equal(await relay.available(), true);
  assert.deepEqual(await relay.pick(hashOf(3)), { address: A, ticket: 't' });
});
