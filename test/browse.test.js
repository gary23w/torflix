// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Titles } from '../src/main/titles.js';
import { Browse, groupResults } from '../src/main/browse.js';
import { normalizeWikipedia, wikipediaMatches, normalizeTvmaze } from '../src/main/metadata.js';
import { parseQuality } from '../src/shared/quality.js';

test('Browse distinguishes a disabled page from having no enabled indexes', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'torflix-browse-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const settings = { settings: {
    browse: { enabled: false, fetchInfo: false },
    search: { knaben: false, thePirateBay: false, theRarBg: false, kickassTorrents: false, knaben1337x: false },
  } };
  const browse = new Browse({ dataDir, settings, search: {}, metadata: {} });
  assert.equal((await browse.rows()).disabled, true);
  settings.settings.browse.enabled = true;
  const empty = await browse.rows({ refresh: true });
  assert.equal(empty.disabled, false);
  assert.equal(empty.noIndexes, true);
  assert.deepEqual(empty.rows, []);
});

const result = (title, seeders, over = {}) => ({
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
  ...over,
});

test('torrents of the same film are grouped and ranked by seeders', () => {
  const groups = groupResults(
    [
      result('Hope.2026.1080p.WEBRip.x265-NeoNoir', 100),
      result('Hope (2026) [1080p] [WEBRip] [5.1]', 50),
      result('Other.Film.2025.2160p.WEB.x265', 120),
      result('Some.Show.S01E02.1080p.WEB', 999),
      result('Book.Title.2024.epub', 5),
    ],
    'movie',
  );
  assert.deepEqual(groups.map((g) => [g.title, g.seeders]), [['Hope', 150], ['Other Film', 120]]);
  assert.equal(groups[0].torrents.length, 2);
  assert.equal(groups[0].best.seeders, 100);
  assert.equal(groups[0].year, 2026);
});

test('one film spelled several ways is one title', () => {
  const groups = groupResults(
    [
      result('Spider-Man Brand New Day (2026) [1080p] [WEBRip]', 300),
      result('Spider Man Brand New Day 2026 2160p WEB-DL x265', 5000),
      result('Spider-Man.Brand.New.Day.2026.720p.WEBRip.x264', 40),
      result('Spider-Man - Brand New Day - TS', 900),
    ],
    'movie',
  );
  assert.equal(groups.length, 1, 'spellings and the undated copy join one title');
  assert.equal(groups[0].seeders, 6240);
  assert.equal(groups[0].year, 2026);
  assert.equal(groups[0].title, 'Spider Man Brand New Day', 'the most seeded spelling is shown');
  assert.equal(groups[0].best.seeders, 5000);
});

test('an undated copy stays apart when two films share the title', () => {
  const groups = groupResults([result('Dune.1984.1080p.BluRay.x264', 50), result('Dune.2021.1080p.WEB.x264', 900), result('Dune 1080p WEBRip', 30)], 'movie');
  assert.equal(groups.length, 3);
});

test('title details retain both featured and filtered copies without another search', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'torflix-browse-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const settings = { settings: { browse: { enabled: true, fetchInfo: false } } };
  const original = result('Other.Film.1995.720p.WEBRip', 20);
  const extra = result('Other.Film.1995.1080p.WEBRip', 50, { link: 'magnet:?xt=urn:btih:' + 'b'.repeat(40) });
  const search = { catalogue: async () => ({ results: [extra], hasMore: false }) };
  const metadata = { peek: () => null };
  const browse = new Browse({ dataDir, settings, search, metadata });
  const [featured] = groupResults([original], 'movie');
  browse.titles.set(featured.key, featured);
  const titles = new Titles({ browse, metadata, search, library: { list: () => [] } });
  for (let page = 0; page < 2; page++) {
    const { items } = await browse.catalogue({ kind: 'movie', year: '1995', page });
    assert.deepEqual(titles.page(items[0]).torrents.map((copy) => copy.key), [extra.key, original.key]);
    assert.equal(browse.catalogueTitles.has(featured.key), false, 'featured title stays outside catalogue eviction');
  }
});

test('catalogue results can open off-shelf copies and a superseded lookup leaves no stale titles', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'torflix-browse-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const settings = { settings: { browse: { enabled: true, fetchInfo: true } } };
  const page = new Browse({ dataDir, settings, search: {
    catalogue: async ({ year }) => ({
      results: [result(year === '1980' ? 'Earlier.Film.1980.1080p.WEBRip' : 'Other.Film.1995.1080p.WEBRip', 30)],
      hasMore: false, partial: false,
    }),
  }, metadata: {
    peek: () => null,
    title: async (item) => {
      if (item.year === 1980) { entered.resolve(); await release.promise; }
      return { kind: 'movie', title: item.title, year: item.year, genres: ['Drama'] };
    },
  } });
  const earlier = page.catalogue({ kind: 'movie', year: '1980', id: 'earlier' });
  await entered.promise;
  const current = page.catalogue({ kind: 'movie', year: '1995', id: 'current' });
  page.cancelCatalogue('earlier');
  const { items } = await current;
  assert.equal(items.length, 1);
  assert.deepEqual(items[0].meta.genres, ['Drama']);
  assert.equal(page.titles.get(items[0].key).best.link, items[0].torrents[0].link);
  release.resolve();
  await assert.rejects(earlier, { name: 'AbortError' });
  assert.deepEqual([...page.titles.keys()], [items[0].key]);
  assert.equal(page.cachedRows, null);
  settings.settings.browse.enabled = false;
  await assert.rejects(page.catalogue(), /turned off/);
});

test('catalogue retries a genre check without consuming another provider page', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'torflix-browse-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const settings = { settings: { browse: { enabled: true, fetchInfo: true } } };
  const calls = [];
  let checks = 0;
  const page = new Browse({ dataDir, settings, search: {
    catalogue: async ({ cursor }) => {
      calls.push(cursor);
      return !cursor ? {
        results: [result('Verified.Film.2022.1080p.WEBRip', 50, { catalogueGenre: 'drama' }),
          result('Unchecked.Film.2022.1080p.WEBRip', 20)],
        hasMore: true, partial: false, cursor: { ended: null, continuing: 1 },
      } : { results: [], hasMore: false, partial: false, cursor: { ended: null, continuing: null } };
    },
  }, metadata: {
    peek: () => null,
    title: async (item) => {
      if (item.title === 'Unchecked Film' && checks++ === 0) throw new Error('Metadata temporarily unavailable.');
      return { kind: 'movie', title: item.title, year: item.year, genres: ['Drama'] };
    },
  } });

  const filters = { kind: 'movie', genre: 'drama' };
  const first = await page.catalogue(filters);
  assert.deepEqual(first.items.map((item) => item.title), ['Verified Film']);
  assert.equal(first.partial, true);
  const retry = await page.catalogue({ ...filters, page: 1, cursor: first.cursor });
  assert.deepEqual(retry.items.map((item) => item.title), ['Unchecked Film']);
  assert.equal(retry.partial, false);
  assert.equal(retry.hasMore, true);
  assert.deepEqual(retry.cursor, first.cursor);
  assert.equal(calls.length, 1);
  assert.equal(page.titles.size, 2);
  await page.catalogue({ ...filters, page: 2, cursor: retry.cursor });
  assert.deepEqual(calls, [undefined, { ended: null, continuing: 1 }]);
});

test('Browse streams confirmed genres and fetches the next index page while metadata is pending', { timeout: 3000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'torflix-browse-ahead-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const checked = Promise.withResolvers(), lookedAhead = Promise.withResolvers();
  const calls = [], published = [];
  const browse = new Browse({
    dataDir, settings: { settings: { browse: { enabled: true, fetchInfo: true } } },
    search: { catalogue: async ({ page, cursor }) => {
      calls.push({ page, cursor });
      if (!page) return {
        results: [
          result('Verified.Film.2022.1080p', 70, { catalogueGenre: 'drama', catalogueYear: 2022 }),
          result('Needs.Checking.2022.1080p', 30),
        ],
        hasMore: true, cursor: { ended: null, continuing: 4 },
      };
      lookedAhead.resolve();
      return { results: [result('Next.Film.2022.1080p', 20, { catalogueGenre: 'drama' })], hasMore: false };
    } },
    metadata: {
      peek: () => null,
      title: async (item) => {
        if (item.title === 'Needs Checking') await checked.promise;
        return { kind: 'movie', title: item.title, year: item.year, genres: ['Drama'] };
      },
    },
  });
  browse.on('catalogue-progress', ({ id, page, items }) => {
    published.push({ id, page, titles: items.map((item) => item.title) });
  });
  const filters = { kind: 'movie', year: '2022', genre: 'drama', prefetch: true };
  const initial = browse.catalogue({ ...filters, id: 'initial' });
  await lookedAhead.promise;
  assert.deepEqual(published[0], { id: 'initial', page: 0, titles: ['Verified Film'] });
  assert.ok(browse.titles.get('movie:verifiedfilm:2022')?.torrents.length);
  assert.deepEqual(calls, [{ page: 0, cursor: undefined }, { page: 1, cursor: { ended: null, continuing: 4 } }]);
  assert.equal(published.flatMap((entry) => entry.titles).includes('Needs Checking'), false);
  checked.resolve();
  const first = await initial;
  assert.deepEqual(first.items.map((item) => item.title), ['Verified Film', 'Needs Checking']);
  const second = await browse.catalogue({ ...filters, id: 'more', page: 1, cursor: first.cursor });
  assert.deepEqual(second.items.map((item) => item.title), ['Next Film']);
  assert.equal(calls.length, 2, 'Load more reuses the prepared page across request IDs');
});

test('leaving a genre cancels its prepared page after the current results have loaded', { timeout: 3000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'torflix-browse-stop-ahead-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const stopped = Promise.withResolvers();
  let nextSignal;
  const browse = new Browse({
    dataDir, settings: { settings: { browse: { enabled: true, fetchInfo: false } } },
    search: { catalogue: async ({ genre, page, signal }) => {
      if (!page) return { results: [result('A.Film.2022.1080p', 70, { catalogueGenre: genre })], hasMore: true };
      nextSignal = signal;
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => {
        stopped.resolve();
        reject(signal.reason);
      }, { once: true }));
    } },
    metadata: {},
  });
  const first = await browse.catalogue({ kind: 'movie', genre: 'drama', id: 'old', prefetch: true });
  assert.equal(first.items.length, 1);
  assert.equal(nextSignal.aborted, false);
  browse.cancelCatalogue('old');
  await stopped.promise;
  assert.equal(nextSignal.aborted, true);
});

test('Browse checks release year and genre when an index supplies keyword matches or no genre', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'torflix-catalogue-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const settings = { settings: { browse: { enabled: true, fetchInfo: true } } };
  const results = ['Verified.1995.1080p', 'Elsewhere.2001.1080p', 'Comedy.1995.1080p', 'Native.Proof.1080p'].map((title, i) =>
    ({ ...result(title, 10 - i), published: '1995-01-01', ...(i === 3 ? { catalogueGenre: 'drama', catalogueYear: 1995 } : {}) }));
  const metadataReady = Promise.withResolvers();
  const page = new Browse({ dataDir, settings, search: { catalogue: async () => ({ results, hasMore: false }) },
    metadata: { peek: () => null, title: async (item) => {
      await metadataReady.promise;
      return { kind: 'movie', title: item.title, year: item.year,
        genres: [item.title === 'Comedy' ? 'Comedy' : 'Psychological drama'] };
    } } });
  const opts = { kind: 'movie', year: '1995', genre: 'Drama' };
  const pending = page.catalogue(opts);
  await new Promise((resolve) => setImmediate(resolve));
  metadataReady.resolve();
  assert.deepEqual((await pending).items.map((t) => t.title), ['Verified', 'Native Proof']);
  settings.settings.browse.fetchInfo = false;
  assert.deepEqual((await page.catalogue(opts)).items.map((t) => t.title), ['Native Proof']);
});

test('series groups keep episodes of one show together', () => {
  const groups = groupResults([result('Show.S01E01.1080p.WEB', 10), result('Show.S01E02.1080p.WEB', 20), result('Show.S01.Complete.1080p', 5)], 'tv');
  assert.equal(groups.length, 1);
  assert.equal(groups[0].seeders, 35);
  assert.ok(groups[0].torrents.some((t) => t.episode === null), 'the season pack is there');
});

test('Anime classifies an undated episode and a dated film once each', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'torflix-anime-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const episodes = result('[Studio] Example Show - 01 (1080p)', 10, { infoHash: 'a'.repeat(40) });
  const film = result('Example.Film.2010.1080p', 4, { infoHash: 'b'.repeat(40) });
  const settings = { settings: { browse: { enabled: true, fetchInfo: false } } };
  const page = new Browse({ dataDir, settings, metadata: {},
    search: { catalogue: async () => ({ results: [episodes, film], hasMore: false }) } });
  const { items } = await page.catalogue({ category: 6004000 });
  assert.deepEqual(items.map((t) => [t.kind, t.torrents[0].infoHash]), [['tv', episodes.infoHash], ['movie', film.infoHash]]);
});

test('the oldest offered Browse year works with metadata disabled', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'torflix-early-year-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const settings = { settings: { browse: { enabled: true, fetchInfo: false } } };
  const search = { catalogue: async () => ({ results: [result('Roundhay Garden Scene [1888] 1080p', 10)], hasMore: false }) };
  const page = new Browse({ dataDir, settings, metadata: {}, search });
  const { items } = await page.catalogue({ year: '1888', kind: 'movie' });
  assert.deepEqual(items.map((t) => [t.title, t.year]), [['Roundhay Garden Scene', 1888]]);
});

test('wikipedia matches are checked against the kind and year', () => {
  const film = { title: 'Sintel', description: '2010 film', extract: 'Sintel is a 2010 animated fantasy short film.', thumbnail: { source: 'https://upload.wikimedia.org/x.jpg' }, pageid: 1 };
  assert.equal(wikipediaMatches(film, { title: 'Sintel', year: 2010, kind: 'movie' }), true);
  assert.equal(wikipediaMatches(film, { title: 'Sintel', year: 1999, kind: 'movie' }), false);
  assert.equal(wikipediaMatches({ description: 'Dutch village', extract: 'A village.' }, { title: 'Sintel', year: null, kind: 'movie' }), false);
  const t = normalizeWikipedia(film, 'movie');
  assert.equal(t.title, 'Sintel');
  assert.equal(t.year, 2010);
  assert.equal(t.poster, 'https://upload.wikimedia.org/x.jpg');
  assert.equal(normalizeWikipedia({ title: 'Hope (2026 film)', description: '2026 film', pageid: 2 }, 'movie').title, 'Hope');
});

test('tvmaze shows normalize with their episode', () => {
  const t = normalizeTvmaze({ id: 169, name: 'Breaking Bad', type: 'Scripted', rating: { average: 9.2 }, genres: ['Drama'], image: { medium: 'm.jpg', original: 'o.jpg' }, premiered: '2008-01-20', summary: '<p>A <b>chemistry</b> teacher.</p>' }, { season: 1, number: 2, name: 'Pilot' });
  assert.equal(t.year, 2008);
  assert.equal(t.overview, 'A chemistry teacher.');
  assert.equal(t.episode.number, 2);
  assert.equal(t.rating, 9.2);
});
