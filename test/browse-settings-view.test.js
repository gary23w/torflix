// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { BrowseView } from '../src/renderer/views/browse.js';
import { SettingsView } from '../src/renderer/views/settings.js';
import { defaultSettings } from '../src/main/settings.js';
import { Browse } from '../src/main/browse.js';
import { SearchService } from '../src/main/search.js';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { Element } from './helpers/renderer-dom.js';

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('Android Settings finds its storage location and keeps focus on search controls after refresh', (t) => {
  class SettingElement extends Element {
    get textContent() { return this.children?.length ? this.children.map((child) => child.textContent).join('') : this.text; }
    set textContent(value) { this.text = value; }
    setAttribute(key, value) { super.setAttribute(key, value); if (key === 'id') this.id = value; }
  }
  const root = new SettingElement('main');
  t.mock.method(document, 'createElement', (tag) => new SettingElement(tag));
  t.mock.method(document, 'getElementById', (id) => root.querySelectorAll('button').find((button) => button.id === id));
  let opened = 0;
  const view = new SettingsView(root, { api: { platform: 'android-tv' }, onError: assert.fail, onViewDownloads: () => opened++ });
  view.setView({ settings: defaultSettings(), warnings: [], restartRequired: [], activeDownloadDir: '/test/Internal/Torflix' });
  for (const term of ['Show folder', 'FFmpeg (for Dolby']) {
    view.searchText = term;
    view.applySearch();
    assert.equal(view.searchStatus.textContent, 'No matching settings');
  }
  view.searchText = 'Download location';
  view.applySearch();
  assert.equal(view.searchStatus.textContent, '1 of 1 matches');
  root.querySelectorAll('button').find((button) => button.textContent === 'Manage drives').events.click();
  assert.equal(opened, 1);
  view.searchText = 'speed';
  view.applySearch();
  for (const button of ['searchNext', 'searchPrevious']) {
    view[button].focus();
    view.setShare({});
    assert.equal(document.activeElement, view[button]);
  }
});

test('the watched cleanup switch is opt-in and saves the same setting on desktop and Android', async () => {
  for (const platform of ['desktop', 'android-tv']) {
    const root = new Element('main');
    let current = { revision: 0, settings: defaultSettings(), warnings: [], restartRequired: [] };
    const view = new SettingsView(root, { api: { platform, updateSettings: async (patch) => {
      assert.deepEqual(patch, { storage: { cleanWatchedOnLowSpace: true } });
      current = { ...current, revision: 1, settings: { ...current.settings, storage: { ...current.settings.storage, ...patch.storage } } };
      return current;
    } }, onChanged() {}, onError: assert.fail });
    view.setView(current);
    const control = () => root.querySelectorAll('input').find((node) => node.getAttribute('id') === 'setting-storage-cleanWatchedOnLowSpace');
    assert.equal(Boolean(control().checked), false);
    await control().events.change({ target: { checked: true } });
    assert.equal(control().checked, true);
    assert.equal(control().getAttribute('role'), 'switch');
  }
});

test('Browse combines filters across rows, batches metadata by frame and restores the ranked shelves', async (t) => {
  const opened = [];
  const page = new BrowseView(new Element('section'), { api: {}, onOpenTitle: (t) => opened.push(t.key) });
  const film = { key: 'film', kind: 'movie', title: 'Alpha', year: 2022, meta: { genres: ['Drama'], rating: 6 } };
  const show = { key: 'series', kind: 'tv', title: 'Bravo', meta: { genres: ['Drama'], year: 2024, rating: 8 } };
  page.setRows({ rows: [{ id: 'top-films', title: 'Films', items: [film] }, { id: 'mixed', title: 'Today', items: [film, show] }] });
  assert.equal(page.filtered.hidden, true);
  const change = (field, value) => page.fields[field].choose(value);
  const keys = () => page.matches.children.map((el) => el.dataset.key);
  change('genre', 'drama');
  assert.equal(page.fields.kind.value, '', 'a genre keeps all titles');
  assert.deepEqual(keys(), ['film', 'series']);
  change('sort', 'rating');
  assert.deepEqual(keys(), ['series', 'film']);
  change('year', '2024');
  change('kind', 'movie');
  assert.deepEqual(keys(), []);
  const scans = t.mock.method(page, 'updateFilters');
  page.handleMeta({ key: 'film', meta: { year: 2023, genres: ['Drama'] } });
  page.handleMeta({ key: 'film', meta: { year: 2024, genres: ['Drama'] } });
  await settle();
  assert.equal(scans.mock.callCount(), 1);
  assert.deepEqual(keys(), ['film']);
  page.matches.children[0].events.click();
  assert.deepEqual(opened, ['film']);
  page.reset.events.click();
  assert.equal(page.rowsEl.hidden, false);
  assert.equal(page.filtered.hidden, true);
  assert.equal(document.activeElement, page.fields.kind.button);
});

test('Browse restores the Join row after Social is disabled and enabled again', async () => {
  let available = true;
  const page = new BrowseView(new Element('main'), { api: { social: async () => ({ available }) } });
  await page.loadWatching();
  assert.equal(page.watchingEl.children.length, 1);
  available = false;
  await page.loadWatching();
  assert.equal(page.watchingEl.children.length, 0);
  available = true;
  await page.loadWatching();
  assert.equal(page.watchingEl.children.length, 1);
});

test('Browse refreshes Social labels even when the play count is unchanged', async () => {
  const post = { id: 'p', title: 'Fixture 2024', plays: 1, watched: false, authorName: 'A' };
  const page = new BrowseView(new Element('main'), { api: {
    social: async (action) => action === 'status' ? { available: true, account: true } : { posts: [{ ...post }] },
    lookupRelease: async () => null,
  } });
  const label = () => page.watchingEl.querySelector('.card-sub').textContent;
  await page.loadWatching();
  assert.equal(label(), 'new · A');
  post.watched = true;
  await page.loadWatching();
  assert.equal(label(), '1 play · A');
  post.authorName = 'B';
  await page.loadWatching();
  assert.equal(label(), '1 play · B');
});

test('Continue watching ignores late artwork for removed cards', async () => {
  const pending = Promise.withResolvers();
  const items = [{ watchRelease: { kind: 'movie', title: 'Fixture' }, positionSecs: 120, durationSecs: 900 }];
  const page = new BrowseView(new Element('main'), { api: {
    continueHistory: async () => items,
    lookupRelease: () => pending.promise,
  } });
  await page.loadContinue();
  const card = page.continueEl.querySelector('.poster-card');
  assert.ok(card);
  items.length = 0;
  await page.loadContinue();
  assert.equal(page.continueEl.children.length, 0);
  pending.resolve({ poster: 'fixture.jpg' });
  await settle();
  assert.equal(card.querySelectorAll('img').length, 0);
});

test('a late account status cannot start a feed request after leaving Browse', async () => {
  const pending = Promise.withResolvers();
  const calls = [];
  const page = new BrowseView(new Element('main'), { api: {
    social: async (action) => { calls.push(action); return pending.promise; },
    browseVisible: async () => {},
  } });
  const loading = page.loadWatching();
  page.hide();
  pending.resolve({ available: true, account: true });
  await loading;
  assert.deepEqual(calls, ['status']);
});

test('Browse ignores a late watching feed after disabling Social or leaving Browse', async () => {
  for (const leave of [false, true]) {
    const pending = Promise.withResolvers();
    let available = true;
    const page = new BrowseView(new Element('main'), { api: {
      social: async (action) => action === 'status' ? { available, account: true } : pending.promise,
      browseVisible: async () => {},
    } });
    const first = page.loadWatching();
    await settle();
    if (leave) page.hide();
    else {
      available = false;
      await page.loadWatching();
    }
    pending.resolve({ posts: [] });
    await first;
    assert.equal(page.watchingEl.children.length, 0);
  }
});

test('series hero opens episodes and films still play their best copy', () => {
  const opened = [], played = [];
  const view = new BrowseView(new Element('section'), { api: {}, onOpenTitle: (t) => opened.push(t), onPlay: (t) => played.push(t) });
  const series = { key: 'series', title: 'Series', kind: 'tv', best: { key: 'pack' } };
  view.renderHero(series);
  const choose = view.hero.querySelector('[data-key="hero-episodes"]');
  choose.focus();
  view.renderHero(series);
  const redrawn = view.hero.querySelector('[data-key="hero-episodes"]');
  assert.equal(document.activeElement, redrawn);
  redrawn.events.click();
  assert.deepEqual(opened, [series]);
  assert.deepEqual(played, []);
  const film = { ...series, key: 'film', kind: 'movie' };
  view.renderHero(film);
  view.hero.querySelector('[data-key="hero-play"]').events.click();
  assert.deepEqual(played, [film.best]);
});

test('Browse pages through off-shelf releases and opens the matching edition with its copies', async () => {
  const calls = [], opened = [];
  const item = (key, name, copy) => ({ key, kind: 'movie', title: name, year: 1995,
    meta: { genres: ['Science fiction film'] }, torrents: [{ key: copy }] });
  const a = item('movie:first:1995', 'First', 'copy1'), b = item('movie:next:1995', 'Next', 'copy2');
  a.seeders = 21;
  b.seeders = 100;
  const otherFilms = Array.from({ length: 11 }, (_, i) => item('film-' + i, 'Film ' + i, 't-' + i));
  const page = new BrowseView(new Element('main'), { api: {
    browseRows: async () => ({ rows: [] }), browseVisible: async () => {}, libraryItems: async () => [],
    browseCatalogue: async (filters) => { calls.push(filters); return filters.page
      ? { items: [item(a.key, a.title, 'copy3'), b], hasMore: false } : { items: [a, ...otherFilms], hasMore: true }; },
  }, onOpenTitle: (t) => opened.push(t) });
  page.show();
  await settle();
  assert.equal(calls.length, 0);
  assert.ok(page.fields.year.options.some(([key]) => key === '1995'));
  assert.ok(page.fields.genre.options.some(([key]) => key === 'sci-fi'));
  page.fields.year.value = '1995';
  page.fields.genre.value = 'sci-fi';
  page.fields.kind.value = 'movie';
  page.changeFilters();
  await settle();
  assert.equal(page.matches.children.length, 12);
  assert.equal(page.matches.children[0].dataset.key, a.key);
  page.more.focus();
  await page.more.events.click();
  assert.equal(page.more.hidden, true);
  assert.deepEqual(calls.map(({ page, genre, year }) => [page, genre, year]), [[0, 'sci-fi', '1995'], [1, 'sci-fi', '1995']]);
  assert.equal(page.matches.children[0].dataset.key, b.key, 'the most-seeded film can arrive on a later page');
  assert.equal(document.activeElement, page.matches.children[0]);
  page.matches.children[1].events.click();
  assert.deepEqual(opened[0].torrents.map((t) => t.key), ['copy1', 'copy3']);
  page.hide(); page.show(); await settle();
  assert.equal(calls.length, 2, 'returning to Browse keeps the loaded pages');
  page.fields.sort.value = 'name'; page.changeFilters();
  assert.equal(calls.length, 2, 'sorting the loaded results keeps the same query');
});

test('choosing a provider category fills a sparse page with ranked matches from the next index page', async () => {
  const pages = [];
  const view = new BrowseView(new Element('main'), { api: {
    browseRows: async () => ({ rows: [] }), browseVisible: async () => {}, libraryItems: async () => [],
    browseFilters: async () => ({ categories: [[3006000, 'Films · Bollywood']], genres: ['Romance'] }),
    browseCatalogue: async ({ category, page }) => {
      pages.push([category, page]);
      return { items: page ? [{ key: 'bollywood', kind: 'movie', title: 'Fixture', catalogueCategories: [category], seeders: 20 }] : [], hasMore: !page };
    },
  } });
  view.show(); await settle();
  assert.ok(view.fields.kind.options.some(([key]) => key === '3006000'));
  view.fields.kind.choose('3006000'); await settle();
  assert.deepEqual(pages, [[3006000, 0], [3006000, 1]]);
  assert.deepEqual(view.matches.children.map((c) => c.dataset.key), ['bollywood']);
});

test('genre cards open during Load more and stale catalogue progress is ignored', async () => {
  const loading = Promise.withResolvers();
  const calls = [], opened = [];
  const item = (key, genre) => ({ key, kind: 'movie', title: key, catalogueGenres: [genre], seeders: 20, torrents: [{ key }] });
  const first = Array.from({ length: 12 }, (_, i) => item('Drama ' + i, 'drama'));
  const extra = item('Early match', 'drama');
  const view = new BrowseView(new Element('main'), { api: {
    browseRows: async () => ({ rows: [] }), browseVisible: async () => {}, libraryItems: async () => [],
    browseCatalogue: async (request) => {
      calls.push(request);
      if (request.cancel) return;
      if (request.genre === 'comedy') return { items: [item('New filter', 'comedy')], hasMore: false };
      return request.page ? loading.promise : { items: first, hasMore: true };
    },
  }, onOpenTitle: (t) => opened.push(t) });
  view.show();
  view.fields.genre.choose('drama');
  await settle();
  view.more.focus();
  const pending = view.more.events.click();
  const { id, page, prefetch } = calls.at(-1);
  assert.equal(prefetch, true);
  assert.equal(view.more.textContent, 'Loading…');
  view.handleCatalogueProgress({ id, page, items: [extra] });
  await settle();
  assert.equal(view.matches.children.length, 13);
  assert.equal(document.activeElement, view.more);
  view.matchCards.get(extra.key).events.click();
  assert.equal(opened[0].key, extra.key);
  view.fields.genre.choose('comedy');
  view.handleCatalogueProgress({ id, page, items: [extra] });
  loading.resolve({ items: [extra], hasMore: false });
  await pending;
  await settle();
  assert.deepEqual(view.matches.children.map((card) => card.dataset.key), ['New filter']);
  assert.ok(calls.some((request) => request.cancel === id));
});

test('returning to Browse home clears every filter and cancels the pending catalogue page', async () => {
  const pending = Promise.withResolvers();
  const requests = [];
  const view = new BrowseView(new Element('main'), { api: {
    browseRows: async () => ({ rows: [] }), browseVisible: async () => {}, libraryItems: async () => [],
    browseCatalogue: async (request) => {
      requests.push(request);
      if (!request.cancel) return pending.promise;
    },
  } });
  view.show();
  await settle();
  view.fields.genre.value = 'drama';
  view.fields.year.value = '2024';
  view.fields.sort.value = 'rating';
  view.fields.kind.choose('movie');
  assert.equal(view.filtered.hidden, false);
  assert.equal(view.fields.kind.value, 'movie');
  const { id, page } = requests[0];

  view.resetFilters();
  assert.deepEqual(Object.values(view.fields).map((field) => field.value), ['', '', '', '']);
  assert.equal(view.hero.hidden, false);
  assert.equal(view.rowsEl.hidden, false);
  assert.equal(view.continueEl.hidden, false);
  assert.equal(view.filtered.hidden, true);
  assert.deepEqual(requests.slice(1), [{ cancel: id }]);

  const items = [{ key: 'late', kind: 'movie', title: 'Late match', year: 2024, catalogueGenres: ['drama'] }];
  view.handleCatalogueProgress({ id, page, items });
  pending.resolve({ items, hasMore: true });
  await settle();
  assert.equal(view.catalogue, null);
  assert.equal(view.matches.children.length, 0);
  assert.equal(requests.length, 2);
});

test('a late catalogue response cannot replace new filters, and a failed page can be retried', async () => {
  const old = Promise.withResolvers(), cancelled = [];
  let attempts = 0;
  const page = new BrowseView(new Element('main'), { api: {
    browseRows: async () => ({ rows: [] }), browseVisible: async () => {}, libraryItems: async () => [],
    browseCatalogue: async (f) => {
      if (f.cancel) { cancelled.push(f.cancel); return; }
      if (f.year === '1990') return old.promise;
      if (++attempts === 1) throw new Error('offline');
      return { items: [{ key: 'new', kind: 'movie', title: 'New match', year: 2001 }], hasMore: false };
    },
  } });
  page.show();
  for (const y of ['1990', '2001']) { page.fields.year.value = y; page.changeFilters(); }
  await settle();
  assert.equal(cancelled.length, 1);
  assert.equal(page.more.textContent, 'Try again');
  await page.more.events.click();
  old.resolve({ items: [], hasMore: true });
  await settle();
  assert.deepEqual(page.matches.children.map((c) => c.dataset.key), ['new']);
  page.reset.events.click();
  assert.equal(page.rowsEl.hidden, false);
});

test('Load more recovers a provider’s missed first page while continuing the other provider', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'torflix-page-recovery-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const settings = { settings: defaultSettings() };
  settings.settings.browse.fetchInfo = false;
  const result = (title, id) => ({ title, infohash: id.repeat(40), categories: [2000], seeders: 50, size: 1e9 });
  const seen = [];
  const search = new SearchService({ settings, sources: [{
    id: 'first', name: 'First', host: 'first.example', gapMs: 0,
    catalogue: async ({ page }) => {
      seen.push(['first', page]);
      return { results: [page === 0 ? result('First Film 2010 1080p', 'a') : result('Second Film 2010 1080p', 'b')], hasMore: page === 0 };
    },
  }, {
    id: 'second', name: 'Second', host: 'second.example', gapMs: 0,
    catalogue: async ({ page }) => {
      seen.push(['second', page]);
      if (seen.length === 2) throw new Error('Temporary outage');
      return { results: page === 0 ? [result('Recovered Film 2010 1080p', 'c')] : [], hasMore: false };
    },
  }] });
  const catalogue = new Browse({ dataDir, settings, search, metadata: {} });
  const view = new BrowseView(new Element('main'), { api: {
    browseRows: async () => ({ rows: [] }), browseVisible: async () => {}, libraryItems: async () => [],
    browseCatalogue: (filters) => catalogue.catalogue(filters),
  } });
  view.setCatalogueSettings(settings.settings);
  view.show();
  view.fields.kind.choose('movie');
  await settle();
  assert.equal(view.more.textContent, 'Load more');
  assert.match(view.matchCount.textContent, /Some results/);
  await view.more.events.click();
  assert.deepEqual(seen, [['first', 0], ['second', 0], ['first', 1], ['second', 0]]);
  assert.deepEqual([...view.catalogue.items.values()].map((t) => t.title).sort(), ['First Film', 'Recovered Film', 'Second Film']);
  assert.equal(view.more.hidden, true);
});

test('explicitly choosing All titles prevents the first genre from narrowing to films', () => {
  const view = new BrowseView(new Element('main'), { api: {} });
  view.fields.kind.choose('');
  view.fields.genre.choose('drama');
  assert.equal(view.fields.kind.value, '');
  assert.equal(view.fields.genre.value, 'drama');
});

test('filtered Browse keeps the playable card when a schedule row names the same TVmaze series', async () => {
  const opened = [];
  const page = new BrowseView(new Element('section'), { api: {}, onOpenTitle: (t) => opened.push(t) });
  const meta = { title: 'Fixture Show', source: 'tvmaze', sourceId: 42, genres: ['Drama'] };
  const schedule = { key: 'tvmaze:42', kind: 'tv', title: meta.title, meta, torrents: [] };
  const ranked = { ...schedule, key: 'tv:fixtureshow:2022', meta: { genres: [] }, torrents: [{ key: 'pack' }] };
  const another = { ...schedule, key: 'tvmaze:43', meta: { ...meta, sourceId: 43 } };
  page.setRows({ rows: [{ id: 'streaming-today', title: 'Today', items: [schedule, another] },
    { id: 'top-series', title: 'Series', items: [ranked] }] });
  page.fields.genre.value = 'drama';
  page.filterTitles();
  assert.equal(page.matches.children.length, 2);
  page.handleMeta({ key: ranked.key, meta });
  await settle();
  assert.deepEqual(page.matches.children.map((card) => card.dataset.key), [ranked.key, another.key]);
  page.matches.children[0].events.click();
  assert.deepEqual(opened[0].torrents, ranked.torrents);
  assert.equal(page.view.rows[0].items.length, 2);
});

test('changing provider keeps the release year and common category, drops retired choices and ignores old cards', async () => {
  const settings = defaultSettings(), calls = [];
  const pending = Promise.withResolvers();
  let switched = false;
  const view = new BrowseView(new Element('main'), { api: {
    browseRows: async () => ({ rows: [] }), browseVisible: async () => {}, libraryItems: async () => [],
    browseFilters: async () => ({ categories: switched ? [[3001000, 'Films · HD']] : [[3006000, 'Films · Bollywood'], [3001000, 'Films · HD']], genres: [] }),
    browseCatalogue: async (f) => {
      if (f.cancel) return;
      calls.push(f);
      if (!switched) return pending.promise;
      return { items: [{ key: 'new', kind: 'movie', title: 'New', year: 1995 }], hasMore: false };
    },
  } });
  view.setCatalogueSettings(settings); view.show(); await settle();
  view.fields.kind.value = '3006000'; view.fields.year.value = '1995'; view.changeFilters();
  switched = true;
  view.setCatalogueSettings({ ...settings, search: { ...settings.search, knaben: false } });
  await settle();
  pending.resolve({ items: [{ key: 'old', title: 'Old' }], hasMore: false }); await settle();
  assert.equal(view.fields.year.value, '1995');
  assert.equal(view.fields.kind.value, '');
  assert.ok(view.fields.kind.options.some(([key]) => key === '3001000'));
  assert.ok(!view.fields.kind.options.some(([key]) => key === '3006000'));
  assert.deepEqual(view.matches.children.map((el) => el.dataset.key), ['new']);
  assert.deepEqual([calls.at(-1).kind, calls.at(-1).year], ['', '1995']);
});

test('changing Browse availability invalidates old responses and reopens a fresh page', async () => {
  const pending = Promise.withResolvers();
  const ready = { rows: [{ id: 'a', title: 'Fixture', items: [] }] };
  const page = new BrowseView(new Element('section'), { api: { browseRows: () => pending.promise,
    browseVisible: async () => {}, libraryItems: async () => [] } });
  page.show();
  page.setEnabled(false);
  pending.resolve(ready);
  await settle();
  page.setRows(ready);
  assert.equal(page.view.disabled, true);
  page.hide();
  page.setEnabled(true);
  assert.equal(page.view, null);
  page.show();
  await settle();
  assert.equal(page.view, ready);
});


test('an unrelated Settings refresh preserves a live numeric edit until a user change', async (t) => {
  const root = new Element('main');
  const writes = [];
  const settings = defaultSettings();
  const snapshot = { settings, warnings: [], restartRequired: [] };
  const view = new SettingsView(root, { api: { updateSettings: async (value) => {
    writes.push(value);
    return { ...snapshot, settings: { ...settings, bandwidth: { ...settings.bandwidth, ...value.bandwidth } } };
  } }, onChanged() {}, onError: assert.fail });
  view.setView(snapshot);
  const field = root.querySelector('[data-setting-number="bandwidth.peerLimit"]');
  field.focus();
  field.value = '405';
  field.valueAsNumber = 405;
  field.validity = { badInput: false };
  field.events.input({ target: field });
  view.setShare({ running: false });
  assert.equal(root.querySelector('[data-setting-number="bandwidth.peerLimit"]'), field);
  assert.deepEqual(writes, []);
  field.events.change({ target: field });
  document.activeElement = null;
  field.events.blur();
  await settle();
  assert.deepEqual(writes, [{ bandwidth: { peerLimit: 405 } }]);
  assert.notEqual(root.querySelector('[data-setting-number="bandwidth.peerLimit"]'), field);
});
