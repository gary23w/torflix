// SPDX-License-Identifier: MIT OR Apache-2.0
// What a browser tab can play, and Browse showing only that; links from a tab to the app.

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Watchable, limitRows, hashesOf, BRIDGES_FOR_ALL, watchCatalogue } from '../src/web/watchable.js';
import { appLink, linkFromAppUrl, APP_URL } from '../src/shared/app-link.js';
import { limitedText } from '../src/renderer/views/browse.js';
import { BRIDGE_SWARM } from '../src/shared/social/pass.js';

const hash = (n) => n.toString(16).padStart(40, '0');
const torrent = (n, seeders = 10) => ({ infoHash: hash(n), link: `magnet:?xt=urn:btih:${hash(n)}`, seeders, peers: 1, sizeBytes: 2e9, quality: { kind: 'video', playable: 'yes' } });
const title = (key, ...torrents) => ({ key, title: key, kind: 'movie', torrents, best: torrents[0] ?? null });

function view() {
  const a = title('a', torrent(1, 900), torrent(2, 5));
  const b = title('b', torrent(3));
  const c = title('c', torrent(4));
  return { fetchedAt: 1, error: null, hero: a, rows: [{ id: 'top', title: 'Top', items: [a, b] }, { id: 'new', title: 'New', items: [b, c] }, { id: 'none', title: 'Gone', items: [title('d', torrent(5))] }] };
}

test('Browse keeps only titles a tab can play, each with only its playable copies', () => {
  const v = view();
  assert.deepEqual(hashesOf(v).length, 5);
  const out = limitRows(v, new Set([hash(2), hash(4)]), { refused: 'memberAllowance', resetsAt: 123 });
  assert.deepEqual(out.rows.map((r) => [r.id, r.items.map((t) => t.key)]), [['top', ['a']], ['new', ['c']]], 'an emptied row goes');
  assert.equal(out.hero.key, 'a');
  assert.deepEqual(out.hero.torrents.map((t) => t.infoHash), [hash(2)]);
  assert.equal(out.hero.best.infoHash, hash(2), 'the best copy is one that plays, however less seeded');
  assert.deepEqual(out.limited, { refused: 'memberAllowance', resetsAt: 123, hidden: 2 });
  // A hero that does not play gives way to the first title that does.
  assert.equal(limitRows(view(), new Set([hash(4)])).hero.key, 'c');
  assert.equal(limitRows(view(), new Set()).hero, null);
});

/** A tab's standing: a member or not, the relay usable or not, bridges online. */
function watchable({ member = true, relayOk = false, spent = null, bridges = 0, playable = [] } = {}) {
  const asked = [];
  const w = new Watchable({
    relay: { available: async () => relayOk, spentNow: () => spent },
    reach: {
      seeds: async (h) => (asked.push(['seeds', h]), bridges),
      playable: async (hashes) => (asked.push(['playable', hashes.length]), new Set(hashes.filter((h) => playable.includes(h)))),
    },
    social: { account: member ? { address: 'M' } : null },
  });
  return { w, asked };
}

test('a member whose relay allowance is used up, with no bridge online, sees only what plays, and why', async () => {
  const { w, asked } = watchable({ spent: { code: 'relayAllowance', resetsAt: 99 }, playable: [hash(3)] });
  const s = await w.status();
  assert.deepEqual(s, { member: true, everything: false, refused: 'relayAllowance', resetsAt: 99, bridges: 0 });
  assert.deepEqual(asked[0], ['seeds', BRIDGE_SWARM], 'bridges online are counted in the bridge swarm');
  const out = await w.rows(view());
  assert.deepEqual(out.rows.flatMap((r) => r.items.map((t) => t.key)), ['b', 'b']);
  assert.equal(out.limited.refused, 'relayAllowance');
  // A title page's copies: only those that play, when some do; all of them when none does.
  const page = await w.copies({ torrents: [torrent(1, 900), torrent(3, 2)], best: torrent(1, 900) });
  assert.deepEqual([page.torrents.length, page.best.infoHash], [1, hash(3)]);
  assert.equal((await w.copies({ torrents: [torrent(1)], best: null })).torrents.length, 1);
});

test('bridges online lift the limit, as does a relay that serves the member', async () => {
  for (const standing of [{ bridges: BRIDGES_FOR_ALL }, { relayOk: true }]) {
    const { w } = watchable({ spent: { code: 'relayAllowance', resetsAt: 99 }, ...standing });
    assert.equal(await w.everything(), true);
    const v = view();
    assert.equal(await w.rows(v), v, 'Browse whole');
    assert.equal((await w.status()).refused, standing.relayOk ? null : 'relayAllowance');
  }
});

test('a visitor sees Browse whole (joining is what lets them play it), and the relay not answering is said', async () => {
  const visitor = watchable({ member: false });
  const v = view();
  assert.equal(await visitor.w.rows(v), v);
  assert.equal(await visitor.w.everything(), false, 'the community lists stay limited for a visitor, as before');
  assert.equal((await watchable({}).w.status()).refused, 'unavailable');
});

test('catalogue pages and incremental results use the browser playable-copy check', async () => {
  const source = new EventEmitter();
  const items = [title('a', torrent(1), torrent(2)), title('b', torrent(3))];
  source.catalogue = async () => ({ items, cursor: { movie: 2 }, hasMore: true });
  const { w } = watchable({ playable: [hash(2)] });
  const progress = Promise.withResolvers();
  watchCatalogue(source, w, (event, payload) => progress.resolve({ event, payload }));
  const result = await source.catalogue({ page: 1 });
  assert.deepEqual(result.items.map((t) => t.key), ['a']);
  assert.equal(result.items[0].best.infoHash, hash(2));
  assert.deepEqual(result.cursor, { movie: 2 });
  assert.equal(result.hasMore, true);
  source.emit('catalogue-progress', { id: 'request', page: 1, items });
  const update = await progress.promise;
  assert.equal(update.event, 'catalogue-progress');
  assert.equal(update.payload.id, 'request');
  assert.deepEqual(update.payload.items.map((t) => t.key), ['a']);

  for (const standing of [{ member: false }, { relayOk: true }]) {
    const unrestricted = new EventEmitter();
    unrestricted.catalogue = async () => ({ items });
    watchCatalogue(unrestricted, watchable(standing).w, () => {});
    assert.deepEqual((await unrestricted.catalogue({})).items, items);
  }
});

test('what Browse says when it is limited names the reason and where the rest plays', () => {
  const at = Date.UTC(2026, 11, 11);
  const time = new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  assert.equal(limitedText({ refused: 'relayAllowance', resetsAt: at }).startsWith(`The Torflix relay has used up today's allowance for all members. It starts again at ${time}.`), true);
  assert.match(limitedText({ refused: 'memberAllowance', resetsAt: at }), /^You have used up your Torflix relay allowance for today\./);
  assert.match(limitedText({ refused: 'unavailable' }), /not answering right now, and no Torflix bridge is online/);
  assert.match(limitedText({}), /Torflix on your computer plays all of it now\.$/);
});

test('a link from a tab opens the torrent in the app, and the app takes nothing but a magnet link from one', () => {
  const magnet = `magnet:?xt=urn:btih:${hash(7)}&dn=A%20Film&tr=wss%3A%2F%2Ftracker.test`;
  const link = appLink({ source: magnet });
  assert.match(link, /^torflix:\/\/open\?link=magnet%3A/);
  assert.equal(linkFromAppUrl(link), magnet);
  assert.equal(linkFromAppUrl(appLink({ source: 'https://example.test/a.torrent', infoHash: hash(8).toUpperCase() })), `magnet:?xt=urn:btih:${hash(8)}`, 'an address is not passed on; its hash is');
  assert.equal(appLink({}), 'torflix://open');
  assert.equal(linkFromAppUrl('torflix://open'), '', 'the app only comes forward');
  assert.equal(linkFromAppUrl('torflix://open/?link=' + encodeURIComponent(magnet)), magnet, 'as some browsers pass it');
  for (const bad of ['torflix://open?link=https%3A%2F%2Fexample.test%2Fx.torrent', 'torflix://delete?link=x', 'magnet:?xt=urn:btih:' + hash(1), 'not a url', null]) assert.equal(linkFromAppUrl(bad), null, String(bad));
  assert.ok(APP_URL.endsWith('/releases/latest'));
});
