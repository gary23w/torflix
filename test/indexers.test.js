// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The torrent indexes, asked directly from the device: what each one's answer becomes, the
// requests sent to them, and search when one or all of them fail. Answers below have the
// shapes the two APIs return (fields cut to what is read).

import { indexFetch } from '../src/web/index-fetch.js';
import { encodeRequest, handleIndex } from '../src/shared/meta/indexes.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { SOURCES, fromKickassSearch, fromKnaben, fromKnaben1337xFeed, fromRarbg, fromTpb, knabenCategories, knabenFilter, tpbCategories, tpbFilter, wanted } from '../src/main/indexers.js';
import { SearchService, SearchError, describeError } from '../src/main/search.js';
import { defaultSettings } from '../src/main/settings.js';
import { groupResults } from '../src/main/browse.js';
import { Titles } from '../src/main/titles.js';
import { releaseAudioLanguages } from '../src/shared/languages.js';
import { INDEX_PROVIDERS } from '../src/shared/index-providers.js';

function withIndexes(...enabled) {
  const settings = defaultSettings();
  for (const { key } of INDEX_PROVIDERS) settings.search[key] = enabled.includes(key);
  return { settings };
}

const HASH_A = 'C39FE3EEFBDB62DA9C27EB6398FF4A7D2E26E7AB';
const HASH_B = '9EE38ECC0105ED61B0EF93A875325AFE784B6FB5';

const knabenHit = (over = {}) => ({
  bytes: 928699593,
  cachedOrigin: 'The Pirate Bay (proxy v2)',
  category: 'Movies / HD',
  categoryId: [3001000, 3000000],
  date: '2010-03-09T03:00:44+00:00',
  details: 'https://knaben.xyz/thepiratebay/description.php?id=5421757',
  hash: HASH_B,
  link: null,
  magnetUrl: `magnet:?xt=urn:btih:${HASH_B}&dn=Big.Buck.Bunny.1080p`,
  peers: 2,
  seeders: 31,
  title: 'Big.Buck.Bunny.1080p.Surround',
  tracker: 'The Pirate Bay',
  ...over,
});

const tpbRow = (over = {}) => ({ id: '5316077', name: 'Big.Buck.Bunny.BDRip.XviD-MEDiC', info_hash: HASH_A, leechers: '1', seeders: '12', size: '183567938', added: '1264712003', category: '207', ...over });

test('a Knaben hit becomes a result with Torznab categories', () => {
  const r = fromKnaben(knabenHit());
  assert.equal(r.title, 'Big.Buck.Bunny.1080p.Surround');
  assert.equal(r.infohash, HASH_B.toLowerCase());
  assert.equal(r.size, 928699593);
  assert.equal(r.seeders, 31);
  assert.match(r.magnet, /^magnet:\?xt=urn:btih:/);
  assert.equal(r.tracker, 'The Pirate Bay', 'the tracker it was listed on, not Knaben');
  assert.deepEqual(r.categories, [2000]);
  assert.equal(fromKnaben(knabenHit({ hash: null, magnetUrl: null, link: null })), null, 'no way to get the torrent');
  assert.equal(fromKnaben(knabenHit({ hash: null, magnetUrl: null, link: 'https://knaben.eu/live/dl/1337x/?path=x' })).download, 'https://knaben.eu/live/dl/1337x/?path=x');
  assert.equal(fromKnaben(knabenHit({ title: ' ' })), null);
});

test('internal searches only rank results for the final response', async (t) => {
  let rank;
  const service = new SearchService({ sources: [{
    id: 'fixture', name: 'Fixture', host: 'fixture.invalid',
    supportsSearch(search) {
      rank = t.mock.method(search, 'response');
      return true;
    },
    search: async () => [fromKnaben(knabenHit())],
  }] });
  const response = await service.quick('Big Buck Bunny');
  assert.equal(response.results.length, 1);
  assert.equal(rank.mock.callCount(), 1);
});

test('catalogue pages respect release language, enabled providers and provider-specific genre evidence', async () => {
  const calls = [];
  const settings = withIndexes('knaben', 'theRarBg');
  settings.settings.search.audioLanguage = 'en';
  const search = new SearchService({ settings, fetchImpl: async (url, opts) => {
    const u = new URL(url);
    calls.push(u.host);
    if (u.host === 'api.knaben.org') {
      assert.equal(u.pathname, '/v2/search');
      assert.deepEqual(['f', 's', 'q', 'c', 'o'].map((key) => u.searchParams.get(key)), ['24', '24', '1995', '3000000', 'seeders']);
      return Response.json({ hits: [knabenHit({ title: 'Fixture.1995.1080p.FRENCH' })], total: 25 });
    }
    assert.equal(u.searchParams.get('page'), '2');
    assert.equal(u.searchParams.get('sort'), 'seeders');
    assert.equal(u.searchParams.get('genre'), 'drama');
    assert.equal(u.searchParams.get('year_min'), '1995');
    assert.equal(u.searchParams.get('year_max'), '1995');
    return Response.json({ page: 2, pages: 3, results: [{ name: 'Another.1995.1080p.English', infoHash: HASH_A, category: 'Movies' }] });
  } });
  const opts = { categories: [2000], year: '1995', genre: 'drama', page: 1, signal: new AbortController().signal };
  const batch = await search.catalogue(opts);
  assert.deepEqual(batch.results.map((r) => [r.infoHash, r.catalogueYear, r.catalogueGenre]), [[HASH_A.toLowerCase(), 1995, 'drama']]);
  assert.equal(batch.hasMore, true);
  settings.settings.search.theRarBg = false;
  assert.equal((await search.catalogue(opts)).results.length, 0);
  assert.equal(calls.filter((host) => host === 'therarbg.com').length, 1);
});

test('Browse reads native video categories and genres, caches the lists and honours provider preferences', async () => {
  const urls = [], settings = withIndexes('knaben');
  const search = new SearchService({ settings, fetchImpl: async (url) => {
    urls.push(url);
    if (new URL(url).host === 'knaben.org') return new Response(
      '<div><input class="catCheck" value="003006000" id="good"><label for="good">Bollywood</label></div>' +
      '<div><input class="catCheck" value="005001000" id="other"><label for="other">Other</label></div>');
    return Response.json({ paths: { '/api/v1/search/': { get: { parameters: [{ name: 'genre', description: 'Choose up to 3: Drama' }] } } } });
  } });
  assert.deepEqual(await search.catalogueOptions(), { categories: [[3006000, 'Films · Bollywood']], genres: [] });
  settings.settings.search.theRarBg = true;
  const [one, two] = await Promise.all([search.catalogueOptions(), search.catalogueOptions()]);
  assert.deepEqual(one.genres, ['Drama']);
  assert.deepEqual(one, two);
  settings.settings.search.theRarBg = false;
  assert.deepEqual((await search.catalogueOptions()).genres, []);
  assert.equal(urls.length, 2);
});

test('a native category searches that index category and unsupported genres and years cannot certify unrelated releases', async () => {
  const settings = withIndexes('knaben', 'theRarBg'), urls = [];
  const search = new SearchService({ settings, fetchImpl: async (url) => {
    const u = new URL(url); urls.push(u);
    if (u.host === 'api.knaben.org') return Response.json({ hits: [knabenHit({ categoryId: [3000000, 3006000] }), knabenHit({ hash: HASH_A })] });
    return Response.json({ results: [{ name: 'Fixture.1995.1080p', category: 'Movies', infoHash: HASH_A }], pages: 1 });
  } });
  const opts = { categories: [2000], page: 0, year: '', genre: '', signal: new AbortController().signal };
  const category = await search.catalogue({ ...opts, category: 3006000 });
  assert.deepEqual(category.results.map((r) => r.infoHash), [HASH_B.toLowerCase()]);
  assert.deepEqual(urls.map((u) => [u.pathname, u.searchParams.get('c')]), [['/v2/browse', '3006000']]);
  const unsupported = await search.catalogue({ ...opts, genre: 'biography' });
  assert.equal(unsupported.results.some((r) => r.catalogueGenre), false);
  assert.equal(urls.find((u) => u.host === 'therarbg.com').searchParams.has('genre'), false);
  const early = await search.catalogue({ ...opts, year: '1899' });
  const rarbgYear = urls.filter((u) => u.host === 'therarbg.com').at(-1);
  assert.equal(rarbgYear.searchParams.get('q'), '1899');
  assert.equal(rarbgYear.searchParams.has('year_min'), false);
  assert.ok(early.results.every((r) => !r.catalogueYear));
});

test('each selected provider serves its own filtered catalogue and only certifies the fields it supports', async (t) => {
  for (const { key } of INDEX_PROVIDERS) await t.test(key, async () => {
    const settings = { settings: defaultSettings() }, calls = [];
    for (const provider of INDEX_PROVIDERS) settings.settings.search[provider.key] = provider.key === key;
    const named = key === 'theRarBg' || key === 'kickassTorrents';
    const expectedOrigin = named ? (key === 'theRarBg' ? 'therarbg.com' : 'kickasstorrents.xyz') :
      (key === 'thePirateBay' ? 'apibay.org' : 'api.knaben.org');
    const search = new SearchService({ settings, fetchImpl: async (url) => {
      const u = new URL(url); calls.push(u);
      if (named) return Response.json({ results: [{ name: 'Fixture.1995.1080p', infoHash: HASH_A, category: 'Movies', url: '/post-detail/fixture/' }] });
      if (key === 'thePirateBay') return Response.json([tpbRow(), tpbRow({ category: 208, info_hash: HASH_B })]);
      return Response.json({ hits: [knabenHit({ hash: HASH_A, trackerId: '1337x' }), knabenHit({ trackerId: 'other' })] });
    } });
    const batch = await search.catalogue({ categories: [2000], category: 3001000, genre: 'drama', year: '1995', page: 0 });
    assert.deepEqual(calls.map((u) => u.host), [expectedOrigin]);
    assert.equal(batch.partial, false);
    assert.equal(batch.results.length, key === 'knaben' ? 2 : 1);
    const [row] = batch.results, params = calls[0].searchParams;
    if (named) {
      assert.deepEqual(['category', 'year_min', 'year_max', 'resolution', 'genre', 'sort'].map((k) => params.get(k)),
        ['movies', '1995', '1995', '720p,1080p', 'drama', 'seeders']);
      assert.equal(row.catalogueYear, 1995);
      assert.equal(row.catalogueGenre, 'drama');
      assert.equal(new URL(row.detailsUrl).host, expectedOrigin);
    } else {
      assert.equal(params.get('q'), '1995');
      assert.equal(row.catalogueYear, undefined);
      assert.equal(row.catalogueGenre, undefined);
      if (key === 'thePirateBay') assert.equal(params.get('cat'), '207');
      else {
        assert.equal(params.get('c'), '3001000');
        assert.equal(params.get('t'), key === 'knaben1337x' ? '1337x' : null);
        if (key === 'knaben1337x') assert.deepEqual(row.indexers, ['1337x via Knaben']);
      }
    }
  });
});

test('Pirate Bay category charts are ranked together, paged without repeat requests, and isolated by native category', async () => {
  const settings = withIndexes('thePirateBay'), calls = [];
  const sources = SOURCES.map((s) => ({ ...s, gapMs: 0 }));
  const service = new SearchService({ settings, sources, fetchImpl: async (url) => {
    const cat = Number(new URL(url).pathname.match(/_(\d+)\.json$/)[1]); calls.push(cat);
    const rows = Array.from({ length: 30 }, (_, i) => tpbRow({ category: cat, info_hash: (cat * 100 + i).toString(16).padStart(40, '0'), seeders: (cat === 211 ? 500 : 40) - i }));
    return Response.json([...rows, tpbRow({ category: '208', seeders: '999' })]);
  } });
  const opts = { categories: [2000], category: 0, year: '', genre: '', page: 0 };
  const first = await service.catalogue(opts);
  const next = await service.catalogue({ ...opts, page: 1 });
  const onlyUhd = await service.catalogue({ ...opts, category: 3003000, page: 1 });
  assert.deepEqual(calls.sort(), [201, 202, 207, 209, 210, 211]);
  assert.equal(first.results[0].seeders, 500);
  assert.ok(next.results.every((r) => !first.results.some((old) => old.infoHash === r.infoHash)));
  assert.deepEqual([onlyUhd.results.length, onlyUhd.hasMore], [6, false]);
  assert.equal((await service.catalogue({ ...opts, category: 3006000 })).results.length, 0);
});

test('Pirate Bay pages surviving charts and includes the front of a recovered chart', async () => {
  const settings = withIndexes('thePirateBay');
  let recovered = false;
  const sources = SOURCES.map((s) => ({ ...s, gapMs: 0 }));
  const search = new SearchService({ settings, sources, fetchImpl: async (url) => {
    const category = Number(new URL(url).pathname.match(/_(\d+)\.json$/)[1]);
    if (category === 211 && !recovered) return new Response('', { status: 503 });
    const count = category === 207 ? 55 : category === 211 ? 1 : 0;
    return Response.json(Array.from({ length: count }, (_, i) => tpbRow({
      category, info_hash: (category * 100 + i).toString(16).padStart(40, '0'),
      seeders: (recovered && category === 211 ? 1_000 : 100) - i,
    })));
  } });
  const opts = { categories: [2000], category: 0, year: '', genre: '', page: 0 };
  const first = await search.catalogue(opts);
  const second = await search.catalogue({ ...opts, page: 1, cursor: first.cursor });
  assert.deepEqual([first.partial, first.hasMore, second.partial, second.hasMore], [true, true, true, true]);
  recovered = true;
  const third = await search.catalogue({ ...opts, page: 2, cursor: second.cursor });
  assert.deepEqual([third.partial, third.hasMore, third.results[0].seeders], [false, false, 1_000]);
  assert.equal(new Set([...first.results, ...second.results, ...third.results].map((r) => r.infoHash)).size, 56);
});

test('turning every provider off leaves both Search and Browse idle', async () => {
  const settings = { settings: defaultSettings() }, calls = [];
  for (const { key } of INDEX_PROVIDERS) settings.settings.search[key] = false;
  const search = new SearchService({ settings, fetchImpl: (...args) => { calls.push(args); throw Error('unexpected request'); } });
  assert.throws(() => search.start('example'), /Enable a search index/);
  await assert.rejects(search.quick('example'), /Enable a search index/);
  assert.deepEqual(await search.catalogueOptions(), { categories: [], genres: [] });
  assert.deepEqual(await search.catalogue({ categories: [2000], page: 0 }), { results: [], hasMore: false, partial: false, cursor: {} });
  assert.equal(calls.length, 0);
});

test("Knaben's categories: anime is TV and never a film, adult wins over everything", () => {
  assert.deepEqual(knabenCategories([6001000, 6000000, 3008000, 3000000]), [5070], 'Nyaa episodes are filed under Movies too');
  assert.deepEqual(knabenCategories([3001000, 5001000]), [6000]);
  assert.deepEqual(knabenCategories([2001000, 2000000]), [5000]);
  assert.deepEqual(knabenCategories([1003000, 1000000]).sort(), [3000, 3030]);
  assert.deepEqual(knabenFilter([2000]), [3000000]);
  assert.deepEqual(knabenFilter([5000]).sort(), [2000000, 6000000]);
  assert.deepEqual(knabenFilter([3030]), [1003000]);
  assert.deepEqual(knabenFilter([]), [], 'nothing asked: every category');
});

test('a Pirate Bay listing becomes a result; its empty answer is no result', () => {
  const r = fromTpb(tpbRow());
  assert.equal(r.infohash, HASH_A.toLowerCase());
  assert.equal(r.seeders, 12);
  assert.equal(r.peers, 1);
  assert.equal(r.size, 183567938);
  assert.deepEqual(r.categories, [2000]);
  assert.equal(r.published, '2010-01-28T20:53:23.000Z');
  assert.equal(r.details, 'https://thepiratebay.org/description.php?id=5316077');
  assert.equal(fromTpb({ id: '0', name: 'No results returned', info_hash: '0000000000000000000000000000000000000000', seeders: '0', category: '0' }), null);
  assert.deepEqual(tpbCategories('208'), [5000]);
  assert.deepEqual(tpbCategories('505'), [6000]);
  assert.deepEqual(tpbCategories('102'), [3030]);
  assert.deepEqual(tpbFilter([5000]), [205, 208, 212]);
  assert.deepEqual(tpbFilter([2000]), [201, 202, 207, 209, 210, 211]);
});

test('a category asked for takes its family; a narrower one only itself', () => {
  assert.equal(wanted([5070], [5000]), true);
  assert.equal(wanted([5070], [2000]), false);
  assert.equal(wanted([3000], [3030]), false);
  assert.equal(wanted([3030], [3000]), true);
  assert.equal(wanted([8000], []), true);
});

/** A fetch that answers the two indexes from `answers` (host → body, Error, or 'hang'), recording each request. */
function fakeFetch(answers) {
  const calls = [];
  const impl = async (url, init) => {
    const u = new URL(url);
    calls.push({ host: u.host, url: u, init, body: init.body ? JSON.parse(init.body) : null });
    const a = answers[u.host];
    if (a instanceof Error) throw a;
    if (a === 'hang') {
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }))));
    }
    return new Response(typeof a === 'string' ? a : JSON.stringify(a));
  };
  return { calls, impl };
}

const settings = withIndexes('knaben', 'thePirateBay');

test('both indexes are asked, with the categories in their own numbers, and one torrent from both is one result', async () => {
  const f = fakeFetch({
    'api.knaben.org': { hits: [knabenHit({ hash: HASH_A, seeders: 40 }), knabenHit({ title: 'Some.Show.S01E01.1080p', hash: HASH_B, categoryId: [6001000, 3000000] })] },
    'apibay.org': [tpbRow({ seeders: '55' })],
  });
  const svc = new SearchService({ settings, version: '9.9.9', platform: 'android-tv', fetchImpl: f.impl });
  const res = await svc.quick('big buck bunny', { categories: [2000] });
  const knaben = f.calls.find((c) => c.host === 'api.knaben.org');
  const tpb = f.calls.find((c) => c.host === 'apibay.org');
  assert.deepEqual(knaben.body.categories, [3000000]);
  assert.equal(knaben.body.query, 'big buck bunny');
  assert.equal(knaben.body.hide_xxx, true);
  assert.equal(knaben.init.method, 'POST');
  assert.equal(tpb.url.searchParams.get('cat'), '201,202,207,209,210,211');
  assert.equal(tpb.url.searchParams.get('q'), 'big buck bunny');
  assert.match(knaben.init.headers['User-Agent'], /^Torflix\/9\.9\.9 \(https:\/\/github\.com\/gary23w\/torflix; android-tv\)$/, 'the same honest User-Agent as title information');
  assert.equal(res.results.length, 1, 'the anime episode is not a film; the shared torrent is one result');
  assert.equal(res.results[0].seeders, 55, 'the higher seeder count of the two');
  assert.deepEqual(res.indexers.map((i) => i.name).sort(), ['Knaben', 'The Pirate Bay']);
});

test('one index failing still gives the other one\'s results, and says which failed', async () => {
  const f = fakeFetch({ 'api.knaben.org': new TypeError('fetch failed'), 'apibay.org': [tpbRow()] });
  const svc = new SearchService({ settings, fetchImpl: f.impl });
  const progress = [];
  svc.setSink((id, p) => progress.push(p));
  svc.start('big buck bunny');
  await new Promise((r) => setTimeout(r, 50));
  const done = progress.at(-1);
  assert.equal(done.done, true);
  assert.equal(done.error, null);
  assert.equal(done.response.results.length, 1);
  assert.equal(done.total, 2);
  assert.equal(done.response.indexers.find((i) => i.name === 'Knaben').error, 'The torrent indexes could not be reached. Check your connection.');
});

test('every index failing is one readable error, and nothing is cached', async () => {
  const f = fakeFetch({ 'api.knaben.org': new TypeError('fetch failed'), 'apibay.org': new TypeError('fetch failed') });
  const svc = new SearchService({ settings, fetchImpl: f.impl });
  await assert.rejects(svc.quick('sintel'), (e) => e instanceof SearchError && e.message === 'The torrent indexes could not be reached. Check your connection.');
  assert.equal(describeError(new SearchError('kept as is')), 'kept as is');
  const calls = f.calls.length;
  await assert.rejects(svc.quick('sintel'));
  assert.ok(f.calls.length > calls, 'a failure is asked again, not served from the cache');
});

test('unsupported audiobook indexes cannot mask a failure of all applicable sources', async () => {
  const f = fakeFetch({ 'api.knaben.org': new TypeError('fetch failed'), 'apibay.org': new TypeError('fetch failed') });
  const settings = { settings: defaultSettings() };
  settings.settings.search.knaben1337x = false;
  const svc = new SearchService({ settings, fetchImpl: f.impl });
  await assert.rejects(svc.quick('synthetic', { categories: [3030] }), /could not be reached/);
  assert.deepEqual(f.calls.map(({ host }) => host).sort(), ['api.knaben.org', 'apibay.org']);
});

test('nothing found while an index failed is not kept: the next ask goes to the indexes again', async () => {
  const f = fakeFetch({ 'api.knaben.org': new TypeError('fetch failed'), 'apibay.org': [] });
  const svc = new SearchService({ settings, fetchImpl: f.impl });
  const first = await svc.quick('Some Show S08E03', { categories: [5000] });
  assert.equal(first.results.length, 0, 'the index that answered had nothing');
  const calls = f.calls.length;
  await svc.quick('Some Show S08E03', { categories: [5000] });
  assert.ok(f.calls.length > calls, 'asked again, not served from the cache');
  // Every index answered and found nothing: that answer is kept.
  const g = fakeFetch({ 'api.knaben.org': { hits: [] }, 'apibay.org': [] });
  const kept = new SearchService({ settings, fetchImpl: g.impl });
  await kept.quick('nothing at all');
  const before = g.calls.length;
  await kept.quick('nothing at all');
  assert.equal(g.calls.length, before, 'a complete answer comes from the cache');
});

test('a finished search is kept, and a cancelled one stops asking', async () => {
  const f = fakeFetch({ 'api.knaben.org': { hits: [knabenHit()] }, 'apibay.org': 'hang' });
  const svc = new SearchService({ settings, fetchImpl: f.impl });
  const progress = [];
  svc.setSink((id, p) => progress.push(p));
  svc.start('big buck bunny');
  await new Promise((r) => setTimeout(r, 450));
  svc.cancel();
  const last = progress.at(-1);
  assert.equal(last.done, true);
  assert.equal(last.response.results.length, 1, 'what had come in stays');
});


const rarbgRow = (over = {}) => ({
  name: 'Synthetic sample',
  infoHash: HASH_A,
  magnet: `magnet:?xt=urn:btih:${HASH_A}&dn=Synthetic`,
  category: 'Movies',
  size: 100_000,
  seeders: 17,
  leechers: 3,
  added: 1_800_000_000,
  url: 'https://therarbg.com/post-detail/test/synthetic-sample/',
  ...over,
});

function kickassRow(hash, category, { size = '1.25&nbsp;GiB', title = 'Synthetic &amp; sample' } = {}) {
  return `<tr class="alt katRow"><td>
    <a href="magnet:?xt=urn:btih:${hash}&amp;dn=Synthetic" class="imagnet icon16">Open</a>
    <a href="/post-detail/test/synthetic-sample/" class="cellMainLink"><span>${title}</span></a>
    <a href="/get-posts/category:${category}/">${category}</a></td>
    <td>${size}</td><td>1</td><td>One year</td><td>17</td><td>3</td>
  </tr>`;
}

const kickassPage = (...rows) => `<html><table class="data katTable6"><tbody>${rows.join('')}</tbody></table></html>`;

test('The RarBg parses expected rows, normalises category and drops inconsistent magnets', () => {
  assert.deepEqual(fromRarbg(rarbgRow()), {
    title: 'Synthetic sample',
    size: 100_000,
    seeders: 17,
    peers: 3,
    infohash: HASH_A.toLowerCase(),
    magnet: `magnet:?xt=urn:btih:${HASH_A}&dn=Synthetic`,
    download: null,
    details: 'https://therarbg.com/post-detail/test/synthetic-sample/',
    tracker: 'The RarBg',
    categories: [2000],
    published: '2027-01-15T08:00:00.000Z',
  });
  const odd = fromRarbg(rarbgRow({ magnet: `magnet:?xt=urn:btih:${HASH_B}`, category: 'Anime', added: 1e20, url: 'https://elsewhere.example/post-detail/test/' }));
  assert.equal(odd.magnet, null);
  assert.equal(odd.details, null);
  assert.equal(odd.published, null);
  assert.deepEqual(odd.categories, [5070]);
  assert.equal(fromRarbg(rarbgRow({ infoHash: '0'.repeat(40) })), null);
  assert.equal(fromRarbg(rarbgRow({ infoHash: HASH_A + 'extra' })), null);
});

test('KickassTorrents reads magnet and category from public table and distinguishes empty from a changed page', () => {
  const [row] = fromKickassSearch(kickassPage(kickassRow(HASH_A, 'Anime'), kickassRow('bad', 'Movies')));
  assert.equal(row.title, 'Synthetic & sample');
  assert.equal(row.magnet, `magnet:?xt=urn:btih:${HASH_A}&dn=Synthetic`);
  assert.equal(row.details, 'https://kickasstorrents.xyz/post-detail/test/synthetic-sample/');
  assert.equal(row.size, 1.25 * 1024 ** 3);
  assert.equal(row.seeders, 17);
  assert.equal(row.peers, 3);
  assert.deepEqual(row.categories, [5070]);
  assert.deepEqual(fromKickassSearch('<span data-i18n="list.nothing">Nothing found.</span>'), []);
  assert.throws(() => fromKickassSearch('<html><h1>Unexpected page</h1></html>'), /unexpected search page/);
});

test('optional sources use only their named origin and filter categories', async () => {
  const f = fakeFetch({
    'therarbg.com': { results: [rarbgRow({ category: 'Apps' }), rarbgRow({ category: 'XXX' }), rarbgRow({ category: 'unknown' })] },
    'kickasstorrents.xyz': kickassPage(kickassRow(HASH_A, 'Apps'), kickassRow(HASH_B, 'XXX')),
  });
  const [rarbg, kickass] = ['therarbg', 'kickass'].map((id) => SOURCES.find((s) => s.id === id));
  const opts = { query: 'synthetic & sample', categories: [4000], limit: 100, hideAdult: true, fetchImpl: f.impl, userAgent: 'Torflix test' };
  assert.equal((await rarbg.search(opts)).length, 1);
  assert.equal((await kickass.search(opts)).length, 1);
  const [json, html] = f.calls;
  assert.equal(json.url.pathname, '/api/v1/search/');
  assert.equal(json.url.searchParams.get('q'), opts.query);
  assert.equal(json.url.searchParams.get('category'), 'games,apps');
  assert.equal(json.url.searchParams.get('limit'), '50');
  assert.equal(json.url.searchParams.get('clean'), '1');
  assert.equal(html.url.pathname, '/get-posts/');
  assert.equal(html.url.searchParams.get('keywords'), opts.query);
  assert.equal(html.init.headers.Accept, 'text/html');
  assert.ok(f.calls.every((call) => call.init.redirect === 'error'));
  assert.ok(rarbg.gapMs >= 2000);
});

test('web search uses the indexes supported by the metadata proxy', async () => {
  const f = fakeFetch({ 'api.knaben.org': { hits: [] }, 'apibay.org': [] });
  const settings = { settings: defaultSettings() };
  const search = new SearchService({ settings, platform: 'web', fetchImpl: f.impl });
  await search.quick('synthetic');
  assert.deepEqual(f.calls.map(({ host }) => host).sort(), ['api.knaben.org', 'apibay.org']);
});

test('web search ranks video using browser playback support', async () => {
  const source = { id: 'fixture', name: 'Fixture', host: 'fixture', gapMs: 0,
    search: async () => [{ title: 'Fixture 2026 1080p WEB-DL x265', infohash: 'a'.repeat(40), categories: [2000] }] };
  const search = new SearchService({ platform: 'web', sources: [source] });
  const result = await search.quick('fixture');
  assert.equal(result.results[0].quality.playable, 'needsFullPlayer');
});

test('fresh desktop and TV searches use all five indexes and respect saved opt-outs', async () => {
  for (const platform of ['desktop', 'android-tv']) {
    const settings = { settings: defaultSettings() };
    const f = fakeFetch({
      'api.knaben.org': { hits: [] }, 'apibay.org': [], 'therarbg.com': { results: [] },
      'kickasstorrents.xyz': kickassPage(kickassRow(HASH_A, 'Movies')), 'rss.knaben.org': knabenFeed(),
    });
    const service = new SearchService({ settings, platform, fetchImpl: f.impl });
    await service.quick('fixture');
    assert.deepEqual(f.calls.map(({ host }) => host).sort(),
      ['api.knaben.org', 'apibay.org', 'kickasstorrents.xyz', 'rss.knaben.org', 'therarbg.com']);
    for (const { key } of INDEX_PROVIDERS) {
      assert.equal(settings.settings.search[key], true);
      settings.settings.search[key] = false;
      assert.ok(!service.activeSources.some((s) => s.option === key));
    }
  }
});

test('changing index settings changes which cached searches apply', async () => {
  const f = fakeFetch({
    'api.knaben.org': { hits: [] },
    'apibay.org': [],
    'therarbg.com': { results: [rarbgRow()] },
    'kickasstorrents.xyz': kickassPage(kickassRow(HASH_A, 'Movies')),
  });
  const ownSettings = withIndexes('knaben', 'thePirateBay');
  const search = new SearchService({ settings: ownSettings, fetchImpl: f.impl });
  const first = await search.quick('synthetic');
  assert.equal(first.results.length, 0);
  assert.deepEqual(f.calls.map(({ host }) => host).sort(), ['api.knaben.org', 'apibay.org']);
  ownSettings.settings.search.theRarBg = true;
  ownSettings.settings.search.kickassTorrents = true;
  const next = await search.quick('synthetic');
  assert.equal(next.results.length, 1);
  assert.deepEqual(next.results[0].indexers.sort(), ['KickassTorrents', 'The RarBg']);
  ownSettings.settings.search.theRarBg = false;
  ownSettings.settings.search.kickassTorrents = false;
  assert.equal((await search.quick('synthetic')).results.length, 0);
});


const knabenFeed = (...items) => `<rss version="2.0"><channel><title>Synthetic feed</title>${items.join('')}</channel></rss>`;

function knabenFeedItem({ author = '1337x', category = 'Movies / HD', link = `magnet:?xt=urn:btih:${HASH_B}&dn=Synthetic` } = {}) {
  return `<item><title>Synthetic &amp; sample</title><category>${category}</category><author>${author}</author>
  <link><![CDATA[${link}]]></link><pubDate>Sat, 14 Nov 2026 09:40:00 +0000</pubDate>
  <description><![CDATA[Example<br />
  Size: 1.25 GB<br />]]></description></item>`;
}

test('1337x RSS accepts only source-attributed magnet entries and has no invented swarm counts', async () => {
  const rows = await fromKnaben1337xFeed(knabenFeed(
    knabenFeedItem(),
    knabenFeedItem({ author: 'Other tracker' }),
    knabenFeedItem({ link: 'https://example.com/torrent' }),
  ));
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], {
    title: 'Synthetic & sample',
    size: 1.25 * 1024 ** 3,
    seeders: null,
    peers: null,
    infohash: HASH_B.toLowerCase(),
    magnet: `magnet:?xt=urn:btih:${HASH_B}&dn=Synthetic`,
    download: null,
    details: null,
    tracker: '1337x via Knaben',
    categories: [2000],
    published: '2026-11-14T09:40:00.000Z',
  });
  assert.deepEqual(await fromKnaben1337xFeed(knabenFeed()), []);
  await assert.rejects(fromKnaben1337xFeed('<!DOCTYPE rss SYSTEM "https://example.invalid/rss.dtd">' + knabenFeed()), /unexpected 1337x feed/);
  await assert.rejects(fromKnaben1337xFeed('<html><title>Unexpected</title></html>'), /unexpected 1337x feed/);
});

test('enabling 1337x asks the exact source-filtered RSS route without changing safety filters', async () => {
  const f = fakeFetch({
    'api.knaben.org': { hits: [] },
    'apibay.org': [],
    'rss.knaben.org': knabenFeed(knabenFeedItem(), knabenFeedItem({ category: 'XXX / Video' })),
  });
  const ownSettings = withIndexes('knaben', 'thePirateBay');
  const search = new SearchService({ settings: ownSettings, fetchImpl: f.impl });
  await search.quick('synthetic & sample', { categories: [2000] });
  assert.equal(f.calls.some((request) => request.host === 'rss.knaben.org'), false);
  ownSettings.settings.search.knaben1337x = true;
  const next = await search.quick('synthetic & sample', { categories: [2000] });
  assert.equal(next.results.length, 1);
  assert.deepEqual(next.results[0].indexers, ['1337x via Knaben']);
  const request = f.calls.find((call) => call.host === 'rss.knaben.org');
  assert.equal(request.url.pathname, '/synthetic%20%26%20sample/3000000/100/1337x|hidexxx');
  assert.equal(request.init.method, 'GET');
  assert.equal(request.init.redirect, 'error');
});

test('RSS keeps music and audiobooks in their own categories', async () => {
  for (const [category, expected] of [['Audio / Lossless', [3000]], ['Audio / Audiobooks', [3000, 3030]]]) {
    const rows = await fromKnaben1337xFeed(knabenFeed(knabenFeedItem({ category })));
    assert.deepEqual(rows[0].categories, expected);
  }
});

test('a partial provider response is retried and foreground limits apply after merging', async () => {
  let unavailable = true;
  let calls = 0;
  const settings = { settings: defaultSettings() };
  settings.settings.search.resultsPerSearch = 1;
  const sources = [1, 2].map((id) => ({
    id, host: String(id), name: String(id), gapMs: 0,
    search: async () => {
      calls++;
      if (unavailable && id === 2) throw new Error('Provider unavailable');
      return [{ title: 'Series ' + id, infohash: String(id).repeat(40) }];
    },
  }));
  const service = new SearchService({ settings, sources });
  assert.equal((await service.quick('Series')).results.length, 1);
  unavailable = false;
  assert.equal((await service.quick('Series')).results.length, 2);
  assert.equal(calls, 4);
  const last = await new Promise((resolve) => {
    service.setSink((_id, progress) => { if (progress.done) resolve(progress); });
    service.start('Series');
  });
  assert.equal(last.response.results.length, 1);
});

test('magnet-only Knaben entries keep their own identities and merge equivalent exact topics', async () => {
  const magnet = (hash) => 'magnet:?xt=urn:btih:' + hash;
  const hits = [
    knabenHit({ title: 'A', hash: null, magnetUrl: magnet(HASH_A) }),
    knabenHit({ title: 'B', hash: null, magnetUrl: magnet(HASH_B) }),
    knabenHit({ title: 'A again', hash: HASH_A, magnetUrl: magnet(HASH_A) }),
    knabenHit({ title: 'Encoded', hash: null, magnetUrl: 'magnet:?xt=urn:btmh:example&xt=urn:btih:' + '7'.repeat(32) }),
  ];
  const service = new SearchService({ sources: [{ id: 'fixture', name: 'Fixture', host: 'fixture', search: async () => hits.map(fromKnaben) }] });
  const { results } = await service.quick('example');
  assert.deepEqual(results.map((r) => r.key).sort(), [HASH_A, HASH_B, 'f'.repeat(40)].map((v) => v.toLowerCase()).sort());
});

test('audio tags describe the release, including dual audio, and exclude subtitle-only labels and title words', () => {
  const examples = [
    ['[ONLY POLISH AUDIO] Fixture 2026 1080p', ['pl']],
    ['Fixture.S01E01.1080p.[JPN/ENG Dual Audio]', ['ja', 'en']],
    ['Fixture 2026 1080p [Japanese audio + English subtitles]', ['ja']],
    ['Fixture 2026 1080p [Subs: English / French]', []],
    ['The English Patient 1996 1080p MULTi', []],
    ['Fixture_2026_1080p_PT-BR', ['pt']],
    ['Fixture 2026 1080p [Français]', ['fr']],
  ];
  for (const [title, languages] of examples) assert.deepEqual(releaseAudioLanguages(title), languages, title);
});

test('the preferred language filters before ranking and merges language tags from duplicate listings', async () => {
  const settings = { settings: defaultSettings() };
  settings.settings.search.resultsPerSearch = 1;
  const row = (title, char, seeders) => ({ title, infohash: char.repeat(40), seeders, categories: [2000] });
  const fixtures = [
    [row('Film 2026 1080p [French]', 'a', 100), row('Film 2026 1080p', 'b', 30), row('Film 2026 1080p [English Subs]', 'c', 70)],
    [row('Film 2026 1080p [English Audio]', 'b', 20)],
  ];
  const sources = fixtures.map((hits, id) => ({ id, host: String(id), name: String(id), gapMs: 0, search: async () => hits }));
  const service = new SearchService({ settings, sources });
  const search = () => new Promise((resolve) => {
    service.setSink((_id, progress) => { if (progress.done) resolve(progress.response); });
    service.start('Film');
  });
  assert.equal((await search()).results[0].key, 'a'.repeat(40));
  settings.settings.search.audioLanguage = 'en';
  const english = await search();
  assert.deepEqual(english.results.map((r) => r.key), ['c'.repeat(40)]);
  assert.deepEqual(english.results[0].audioLanguages, []);
  assert.equal(english.excludedAudioLanguage, 1);
  assert.equal(english.audioLanguage, 'en');
  settings.settings.search.resultsPerSearch = 3;
  const copies = (await search()).results;
  assert.deepEqual(copies.find((copy) => copy.key === 'b'.repeat(40)).audioLanguages, ['en']);
  const [film] = groupResults(copies, 'movie');
  const browse = { titles: new Map([[film.key, film]]) };
  const titles = new Titles({ browse, search: service,
    metadata: { peek: () => null }, library: { list: () => [] } });
  assert.deepEqual(titles.page(film).torrents.map((copy) => copy.key), ['c'.repeat(40), 'b'.repeat(40)]);
  browse.titles.delete(film.key);
  assert.deepEqual((await titles.findCopies(film)).torrents.map((copy) => copy.key), ['c'.repeat(40), 'b'.repeat(40)]);
  settings.settings.search.audioLanguage = '';
  assert.equal((await search()).results[0].key, 'a'.repeat(40));
});

test('web Browse reaches the same video charts and year pages through the metadata service', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const { status, body } = await handleIndex(new URL(url).pathname, {
      fetchImpl: async (address) => {
        calls.push(address);
        return Response.json(address.includes('knaben') ? { hits: [knabenHit()] } : [tpbRow()]);
      },
    });
    return Response.json(body, { status });
  });
  const search = new SearchService({ settings: { settings: defaultSettings() }, platform: 'web',
    sources: SOURCES.map((s) => ({ ...s, gapMs: 0 })), fetchImpl: indexFetch(() => 'https://metadata.invalid') });
  const opts = { categories: [2000], category: 3001000, year: '', genre: '', page: 0 };
  const batch = await search.catalogue(opts);
  assert.equal(batch.results.length, 2);
  assert.ok(calls.includes('https://apibay.org/precompiled/data_top100_207.json'));
  assert.ok(calls.includes('https://api.knaben.org/v2/browse?c=3001000&o=seeders&d=desc&f=0&s=24'));
  await search.catalogue({ ...opts, page: 1, year: '1995' });
  assert.ok(calls.includes('https://api.knaben.org/v2/search?q=1995&c=3001000&o=seeders&d=desc&f=24&s=24'));
  assert.ok(calls.includes('https://apibay.org/q.php?q=1995&cat=207'));
});

test('web charts reject non-video categories, invalid years and unbounded offsets before fetching', async () => {
  const req = { categories: '3000000', year: '', offset: 0 };
  for (const change of [{ categories: '3000000,9000000' }, { year: 'foo' }, { offset: -24 }, { offset: 240024 }, { offset: 1 }]) {
    assert.equal((await handleIndex('/v1/index/knaben-chart/' + encodeRequest({ ...req, ...change }), {})).status, 400);
  }
  assert.equal((await handleIndex('/v1/index/tpb-chart/' + encodeRequest({ category: '501' }), {})).status, 400);
});

test('an older web service cannot turn an unsupported chart into an empty page', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json([], { status: 404 }));
  const request = indexFetch(() => 'https://metadata.invalid');
  await assert.rejects(request('https://apibay.org/precompiled/data_top100_207.json'), /does not support this Browse chart/);
  const search = new SearchService({ settings: { settings: defaultSettings() }, platform: 'web',
    sources: SOURCES.map((s) => ({ ...s, gapMs: 0 })), fetchImpl: request });
  await assert.rejects(search.catalogue({ categories: [2000], category: 3001000, year: '', genre: '', page: 0 }), /chart/);
});
