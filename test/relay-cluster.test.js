// SPDX-License-Identifier: MIT OR Apache-2.0
// Several relays: each torrent has its own order of them, the same in every tab, and a tab
// turns to the next when one does not answer.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Relay, relayOrder } from '../src/web/relay.js';
import { nobodyMessage, relayDayEnds } from '../src/web/patience.js';
import { limitedText } from '../src/renderer/views/browse.js';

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

test('a relay that refuses for its allowance says so, and the viewer is told that, not "nobody is sharing"', async () => {
  const hash = hashOf(4);
  let refusal = { status: 429, error: 'relayAllowance' };
  const relay = new Relay({
    addresses: [A, B],
    reach: null,
    social: member(),
    fetchImpl: async (url) => {
      if (url.endsWith('/ticket')) return refusal ? answer(refusal.status, { error: refusal.error }) : answer(200, { ticket: 't', expires: Date.now() + 12 * 3600_000 });
      return answer(504, { error: 'noDetails' });
    },
  });
  assert.equal(await relay.details(hash), null);
  assert.equal(relay.refused, 'relayAllowance');
  const at = new Date(Date.UTC(2026, 11, 10, 21, 50));
  assert.match(nobodyMessage({ refused: relay.refused }, at), /^The Torflix relay has used up today's allowance for all members \(it starts again at .+\), and nobody a browser can reach/);
  assert.equal(relayDayEnds(at), new Date(Date.UTC(2026, 11, 11)).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }));
  // A member's own allowance, and a ban, are said too; anything else is not a refusal to explain.
  const fresh = () => {
    relay.down.clear();
    relay.spent = null;
  };
  refusal = { status: 429, error: 'memberAllowance' };
  fresh();
  await relay.details(hash);
  assert.match(nobodyMessage({ refused: relay.refused }, at), /^You have used up your Torflix relay allowance for today/);
  refusal = { status: 503, error: 'notConfigured' };
  fresh();
  await relay.details(hash);
  assert.equal(relay.refused, null);
  assert.match(nobodyMessage({ refused: relay.refused }), /^Nobody is sharing this copy right now/);
  // A relay that gives a ticket but has nothing: no refusal to tell.
  refusal = null;
  fresh();
  await relay.details(hash);
  assert.equal(relay.refused, null);
  assert.match(nobodyMessage({ needsAccount: true }), /create a free account under Social/);
});

test('a used-up 30-day budget names the day the relay is back', async () => {
  const at = Date.UTC(2026, 11, 24, 12);
  const back = Date.UTC(2027, 0, 8);
  const relay = new Relay({ addresses: [A, B], reach: null, social: member(), now: () => at, fetchImpl: async () => answer(429, { error: 'relayAllowance', resetsAt: back }) });
  await relay.details(hashOf(7));
  assert.equal(relay.spentNow().resetsAt, back);
  const day = new Date(back).toLocaleDateString([], { day: 'numeric', month: 'long' });
  assert.ok(nobodyMessage({ refused: relay.refused, resetsAt: back }, new Date(at)).startsWith(`The Torflix relay has used up this month's allowance for all members (it starts again on ${day}), `));
  assert.ok(limitedText({ refused: 'relayAllowance', resetsAt: back }, at).startsWith(`The Torflix relay has used up this month's allowance for all members. It starts again on ${day}.`));
});

test('a ticket given before the allowance ran out is refused at the details, and that is said too', async () => {
  const relay = new Relay({
    addresses: [A],
    reach: null,
    social: member(),
    fetchImpl: async (url) => (url.endsWith('/ticket') ? answer(200, { ticket: 't', expires: Date.now() + 12 * 3600_000 }) : answer(429, { error: 'relayAllowance' })),
  });
  assert.equal(await relay.details(hashOf(5)), null);
  assert.equal(relay.refused, 'relayAllowance');
});

test('a spent allowance stands: no relay is asked again for half an hour, and the relay is not available', async () => {
  let at = Date.UTC(2026, 11, 10, 21, 50);
  const tickets = [];
  let refuse = true;
  const relay = new Relay({
    addresses: [A, B],
    reach: null,
    social: member(),
    now: () => at,
    fetchImpl: async (url) => {
      if (url.endsWith('/health')) return answer(200, { ok: true });
      if (url.endsWith('/ticket')) return (tickets.push(url), refuse ? answer(429, { error: 'memberAllowance' }) : answer(200, { ticket: 't', expires: at + 12 * 3600_000 }));
      return answer(200, {});
    },
  });
  assert.equal(await relay.available(), false, 'healthy, but not for this member today');
  assert.equal(tickets.length, 1, 'one refusal is enough: the relays share one count');
  assert.deepEqual([relay.spentNow().code, relay.spentNow().resetsAt], ['memberAllowance', Date.UTC(2026, 11, 11)]);
  assert.equal(await relay.pick(hashOf(6)), null);
  assert.equal(await relay.details(hashOf(6)), null);
  assert.equal(relay.refused, 'memberAllowance', 'said again without asking');
  assert.equal(tickets.length, 1);
  // Half an hour on, a relay is asked again: an allowance raised meanwhile shows.
  at += 31 * 60_000;
  refuse = false;
  relay.health.at = -Infinity;
  assert.equal(await relay.available(), true);
  assert.equal(relay.spentNow(), null);
  assert.equal(tickets.length, 2);
});
