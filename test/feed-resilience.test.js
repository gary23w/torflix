// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Browse and title information when the network or a service lets them down: one bad moment
// must not leave the feed empty (for half an hour, or across a restart), and a failure must be
// reported as what it was.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { Browse } from '../src/main/browse.js';
import { Metadata } from '../src/main/metadata.js';
import { SearchService } from '../src/main/search.js';
import { parseQuality } from '../src/shared/quality.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'torflix-feed-'));

const result = (title, seeders) => ({
  title,
  key: title,
  link: `magnet:?xt=urn:btih:${'a'.repeat(40)}`,
  magnet: null,
  infoHash: null,
  seeders,
  peers: 1,
  sizeBytes: 2e9,
  quality: parseQuality(title, 'Movies', 2e9),
  reason: '',
  indexers: ['x'],
  published: null,
});

/** What the index answers: one film and one series. */
const index = { results: [result('Hope.2026.1080p.WEBRip.x265-NeoNoir', 100), result('Some.Show.S01E02.1080p.WEB', 80)] };

const timeout = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });

/** A Browse over a fake index; `state.up` says whether the index answers. */
function makeBrowse(dir, state, extra = {}) {
  const settings = { settings: { browse: { fetchInfo: false }, search: { hideAdult: true, resultsPerSearch: 100 } } };
  const search = {
    quick: async () => {
      state.calls = (state.calls ?? 0) + 1;
      if (!state.up) throw timeout();
      return index;
    },
  };
  const metadata = { schedule: async () => [], peek: () => undefined, title: async () => null };
  return new Browse({ dataDir: dir, search, metadata, settings, ...extra });
}

const ids = (view) => view.rows.map((r) => r.id);

test('a build that failed is trusted for a minute, not half an hour', async () => {
  const state = { up: false };
  const browse = makeBrowse(tmp(), state);
  const first = await browse.rows();
  assert.deepEqual(first.rows, []);
  assert.equal(first.error, 'The torrent indexes did not answer in time.', 'the error is readable');
  state.up = true;
  const calls = state.calls;
  assert.deepEqual((await browse.rows()).rows, [], 'inside the minute the failure is shown, not asked again');
  assert.equal(state.calls, calls);
  // A minute later the page asks again, and gets the rows pushed to it.
  browse.cachedRows.checkedAt = browse.cachedRows.fetchedAt = Date.now() - 61_000;
  const pushed = once(browse, 'rows');
  assert.deepEqual((await browse.rows()).rows, [], 'what was there comes back at once');
  const [view] = await pushed;
  assert.equal(view.error, null);
  assert.ok(ids(view).includes('top-films') && ids(view).includes('top-series'));
});

test('rows already read stay when the index fails on a later build', async () => {
  const state = { up: true };
  const browse = makeBrowse(tmp(), state);
  const good = await browse.rows();
  assert.ok(ids(good).includes('top-films'));
  state.up = false;
  const again = await browse.rows({ refresh: true });
  assert.ok(ids(again).includes('top-films'), 'the torrent rows are still there');
  assert.equal(again.error, 'The torrent indexes did not answer in time.');
  assert.equal(again.fetchedAt, good.fetchedAt, 'and still dated by when they were read');
  state.up = true;
  const recovered = await browse.rows({ refresh: true });
  assert.equal(recovered.error, null);
  assert.ok(recovered.fetchedAt >= good.fetchedAt);
});

test('rows saved with an error by an earlier run are asked for again, not trusted for half an hour', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'browse-cache.json'), JSON.stringify({ fetchedAt: Date.now() - 5 * 60_000, error: 'The operation was aborted due to timeout', hero: null, rows: [] }));
  const browse = makeBrowse(dir, { up: true });
  const pushed = once(browse, 'rows');
  const shown = await browse.rows();
  assert.deepEqual(shown.rows, [], 'what was saved shows at once');
  const [view] = await pushed;
  assert.equal(view.error, null);
  assert.ok(ids(view).includes('top-films'));
});

test('a good build is still trusted for half an hour', async () => {
  const state = { up: true };
  const browse = makeBrowse(tmp(), state);
  await browse.rows();
  const calls = state.calls;
  await browse.rows();
  assert.equal(state.calls, calls, 'no new searches');
});

test('Browse replaces cached shelves when the preferred audio language changes', async () => {
  const config = { browse: { fetchInfo: false }, search: { hideAdult: true, resultsPerSearch: 100 } };
  const settings = Object.assign(new EventEmitter(), { settings: config });
  const sources = [{ id: 'fixture', name: 'Fixture', host: 'fixture.invalid', gapMs: 0, search: async () => [
    { title: 'Example.2026.1080p.French', categories: [2000], infohash: 'a'.repeat(40), seeders: 20 },
    { title: 'Sample.2026.1080p.English', categories: [2000], infohash: 'b'.repeat(40), seeders: 10 },
  ] }];
  const search = new SearchService({ settings, sources });
  const browse = makeBrowse(tmp(), {}, { search, settings });
  assert.equal((await browse.rows()).hero.title, 'Example');
  const previous = settings.settings;
  settings.settings = { ...previous, search: { ...previous.search, audioLanguage: 'en' } };
  settings.emit('change', settings.settings, previous);
  const refreshed = await browse.rows();
  assert.equal(refreshed.audioLanguage, 'en');
  assert.equal(refreshed.hero.title, 'Sample');
  assert.ok(refreshed.rows.every((row) => row.items.every((title) => title.title === 'Sample')));
  await browse.flush();
});

test('switching the only provider evicts its saved shelves and title copies, including after a restart', async () => {
  const settings = Object.assign(new EventEmitter(), { settings: { browse: { fetchInfo: false },
    search: { knaben: false, thePirateBay: false, kickassTorrents: true, resultsPerSearch: 100 } } });
  const dir = tmp(), sources = [['kickassTorrents', 'First', 'a'], ['theRarBg', 'Second', 'b']].map(([option, name, hash]) => ({
    id: option, option, host: option, name, gapMs: 0, search: async () => [
      { title: name + '.1995.1080p.WEBRip', categories: [2000], infohash: hash.repeat(40), seeders: 10 },
    ],
  }));
  const search = new SearchService({ settings, sources });
  const browse = makeBrowse(dir, {}, { search, settings });
  const first = await browse.rows(); await browse.flush();
  const previous = settings.settings;
  settings.settings = { ...previous, search: { ...previous.search, kickassTorrents: false, theRarBg: true } };
  settings.emit('change', settings.settings, previous);
  assert.equal(browse.titles.has(first.hero.key), false);
  const reopened = makeBrowse(dir, {}, { search, settings });
  assert.equal(reopened.titles.has(first.hero.key), false);
  const second = await reopened.rows();
  assert.notEqual(second.indexScope, first.indexScope);
  assert.equal(second.hero.title, 'Second');
  assert.equal(reopened.titles.has(first.hero.key), false);
  await reopened.flush();
});

test('on screen after an error, Browse asks again by itself; a retry that fails again stays quiet', async () => {
  const state = { up: false };
  const browse = makeBrowse(tmp(), state, { retryDelaysMs: [20] });
  browse.setVisible(true);
  const first = await browse.rows();
  assert.equal(first.rows.length, 0);
  const events = [];
  browse.on('rows', (v) => events.push(v));
  await sleep(150);
  assert.ok(state.calls > 6, 'it asked again');
  assert.equal(events.length, 0, 'the same failure is not pushed: a redraw would drop the remote\'s focus');
  state.up = true;
  const [view] = await once(browse, 'rows', { signal: AbortSignal.timeout(3000) });
  assert.equal(view.error, null);
  assert.ok(ids(view).includes('top-films'));
  browse.setVisible(false);
});

test('off screen it does not ask again, and does as soon as it is shown', async () => {
  const state = { up: false };
  const browse = makeBrowse(tmp(), state, { retryDelaysMs: [20] });
  await browse.rows();
  const calls = state.calls;
  await sleep(100);
  assert.equal(state.calls, calls, 'nobody is looking: no searches');
  state.up = true;
  const pushed = once(browse, 'rows', { signal: AbortSignal.timeout(3000) });
  browse.setVisible(true);
  const [view] = await pushed;
  assert.ok(ids(view).includes('top-films'));
  browse.setVisible(false);
});

test('disabled Browse skips cached retries and suppresses an outstanding refresh', async () => {
  const state = { up: false };
  const browse = makeBrowse(tmp(), state);
  await browse.rows();
  clearTimeout(browse.retryTimer);
  browse.retryTimer = null;
  browse.settings.settings.browse.enabled = false;
  const previous = state.calls;
  const pushes = [];
  browse.on('rows', (view) => pushes.push(view));
  browse.setVisible(true);
  assert.equal((await browse.rows({ refresh: true })).disabled, true);
  assert.equal(state.calls, previous);
  const pending = Promise.withResolvers();
  browse.search.quick = () => pending.promise;
  browse.settings.settings.browse.enabled = true;
  browse.setVisible(true);
  const outstanding = browse.building;
  assert.ok(outstanding);
  browse.settings.settings.browse.enabled = false;
  pending.resolve(index);
  await outstanding;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(pushes, []);
  assert.equal((await browse.rows()).disabled, true);
});

test('the previous Browse cache separates remakes even while the index is offline', async () => {
  const dir = tmp();
  const hits = ['Fixture.Show.1998.S01E01.WEB', 'Fixture.Show.2022.S01E01.WEB'].map((title, i) => result(title, 2 - i));
  const group = { key: 'tv:fixtureshow', kind: 'tv', title: 'Fixture Show', year: 1998,
    seeders: 3, torrents: hits, best: hits[0], meta: { source: 'tvmaze', sourceId: 1, year: 1998, v: 1 } };
  fs.writeFileSync(path.join(dir, 'browse-cache.json'), JSON.stringify({ fetchedAt: Date.now(), error: null, hero: group,
    rows: [{ id: 'top-series', title: 'TV', items: [group] }] }));
  const state = { up: false, calls: 0 };
  const browse = makeBrowse(dir, state);
  const view = await browse.rows();
  assert.equal(state.calls, 0);
  assert.deepEqual(view.rows[0].items.map((t) => [t.key, t.torrents.length, t.meta?.sourceId]), [
    ['tv:fixtureshow:1998', 1, 1], ['tv:fixtureshow:2022', 1, undefined],
  ]);
});

test('switching off Browse cancels its queued provider requests and keeps independent searches usable', async () => {
  const settings = Object.assign(new EventEmitter(), { settings: { browse: { enabled: true, fetchInfo: false },
    search: { hideAdult: true, resultsPerSearch: 100 } } });
  const first = Promise.withResolvers();
  const queries = [];
  const source = { id: 'fixture', host: 'fixture.invalid', name: 'Fixture', gapMs: 25, search: async ({ query, signal }) => {
    queries.push(query);
    if (queries.length === 1) {
      first.resolve();
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    }
    return [];
  } };
  const search = new SearchService({ settings, sources: [source] });
  const browse = new Browse({ dataDir: tmp(), settings, search, metadata: {} });
  const opening = browse.rows();
  await first.promise;
  const separate = search.quick('independent title');
  settings.settings.browse.enabled = false;
  settings.emit('change');
  assert.equal((await opening).disabled, true);
  assert.deepEqual((await separate).results, []);
  assert.deepEqual(queries, ['1080p', 'independent title']);
});

test('the metadata service failing mid-answer is "could not be reached", not "another format"', async () => {
  const realFetch = globalThis.fetch;
  const realWarn = console.warn;
  const warnings = [];
  console.warn = (m) => warnings.push(String(m));
  const settings = { settings: { browse: { fetchInfo: true, metaService: 'https://meta.test' } } };
  const sources = async (url) => ({ status: 200, ok: true, headers: new Headers(), json: async () => (url.includes('wikipedia') ? { query: { pages: [] } } : []) });
  const answer = (text) => async () => ({ status: 200, ok: true, headers: new Headers(), text });
  const cases = [
    ['a body that breaks off', answer(async () => { throw new TypeError('terminated'); }), /could not be reached/],
    ['a body that stalls', answer(async () => { throw timeout(); }), /could not be reached/],
    ['a page that is not JSON', answer(async () => '<html>Sign in</html>'), /not JSON/],
    ['an answer of another version', answer(async () => JSON.stringify({ v: 99, found: false })), /answered in another format/],
    ['an answer of this version', answer(async () => JSON.stringify({ v: 1, found: false })), null],
  ];
  try {
    for (const [name, serve, expected] of cases) {
      warnings.length = 0;
      globalThis.fetch = async (url, init) => (String(url).startsWith('https://meta.test') ? serve(url, init) : sources(String(url)));
      const metadata = new Metadata({ dataDir: tmp(), settings, version: '9.9.9' });
      await metadata.title({ kind: 'movie', title: `Dune ${name}`, year: 2021 });
      if (expected) assert.match(warnings.join('\n'), expected, name);
      else assert.deepEqual(warnings, [], name);
      assert.ok(!(expected && !/another format/.test(expected.source)) || !/another format/.test(warnings.join('\n')), `${name} is not misreported`);
    }
  } finally {
    globalThis.fetch = realFetch;
    console.warn = realWarn;
  }
});
