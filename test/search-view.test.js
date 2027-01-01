// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_FILTERS, SearchView } from '../src/renderer/views/search.js';
import { Nav } from '../src/renderer/lib/nav.js';
import { Element } from './helpers/renderer-dom.js';

test('late search starts preserve each result and cannot navigate over a newer search or a different visit', async () => {
  let visit = 1;
  const starts = [];
  const requests = new Map();
  const search = new SearchView(new Element('main'), {
    api: { searchTorrents: (query) => {
      const pending = Promise.withResolvers();
      requests.set(query, pending);
      return pending.promise;
    } },
    getVisit: () => visit, onSearchStarted: (id) => starts.push(id), onError: assert.fail,
  });
  search.renderResults = search.schedulePreload = search.schedulePrefetch = () => {};
  const first = search.search('first'), second = search.search('second');
  const result = { response: { results: [] } };
  search.handleProgress(1, result);
  search.handleProgress(2, result);
  requests.get('second').resolve(2);
  await second;
  requests.get('first').resolve(1);
  await first;
  assert.deepEqual(starts, [2]);
  assert.equal(search.currentId, 2);
  assert.equal(search.searches.get(1).progress, result);
  assert.equal(search.searches.get(2).progress, result);
  const left = search.search('third');
  visit++;
  requests.get('third').resolve(3);
  await left;
  assert.deepEqual(starts, [2]);
  assert.equal(search.currentId, 2);
});

test('a late Search response cannot evict the history entry the viewer has returned to', async () => {
  const pending = Promise.withResolvers();
  let visit = 1;
  const nav = new Nav({ view: 'search', searchId: 1 });
  const search = new SearchView(new Element('main'), { api: { searchTorrents: () => pending.promise },
    getVisit: () => visit, onSearchStarted: assert.fail, onError: assert.fail });
  search.renderResults = search.schedulePreload = search.schedulePrefetch = () => {};
  for (let id = 1; id <= 20; id++) {
    search.searches.set(id, { id, query: 'Fixture ' + id, categories: [] });
    nav.go({ view: 'search', searchId: id });
  }
  search.onForget = (ids) => nav.forgetSearches(ids);
  search.show(20);
  const late = search.search('new fixture');
  while (nav.canBack) nav.back();
  visit++;
  search.show(nav.current.searchId);
  pending.resolve(21);
  await late;
  assert.equal(search.current.id, 1);
  assert.equal(nav.current.searchId, 1);
  assert.equal(search.searches.size, 20);
  assert.equal(search.searches.has(21), true);
  assert.equal(search.searches.has(2), false);
});

test('Search preserves a failed or edited torrent link and clears a successfully opened current link', async () => {
  const link = 'https://fixture.invalid/example.torrent';
  let outcome = Promise.resolve(false);
  const search = new SearchView(new Element('main'), { onLink: () => outcome, onError: assert.fail });
  search.input.value = link;
  await search.search(link);
  assert.equal(search.input.value, link);
  const open = Promise.withResolvers();
  outcome = open.promise;
  const pending = search.search(link);
  search.input.value = 'my new query';
  open.resolve(true);
  await pending;
  assert.equal(search.input.value, 'my new query');
  search.input.value = link;
  await search.search(link);
  assert.equal(search.input.value, '');
});

test('leaving Search keeps late results without replacing the active title preload', async () => {
  const hash = 'a'.repeat(40);
  const preloads = [];
  const search = new SearchView(new Element('main'), { api: {
    preloadBest: async (req) => { preloads.push(req.infoHash); return null; },
    prefetchResults: assert.fail,
  }, settings: () => ({ search: { preloadTopResult: true } }), onError: assert.fail });
  search.renderResults = () => {};
  search.searches.set(1, { id: 1, query: 'Fixture', categories: [], filters: { ...DEFAULT_FILTERS } });
  search.show(1);
  const response = { results: [{ key: 'first', link: 'fixture:1', magnet: 'fixture:1', infoHash: hash, bestPick: true }] };
  search.handleProgress(1, { done: false, response });
  search.hide();
  search.handleProgress(1, { done: true, response });
  assert.equal(search.current.progress.done, true);
  assert.deepEqual(preloads, []);
  search.show(1);
  await Promise.resolve();
  search.hide();
  assert.deepEqual(preloads, [hash]);
});

test('hidden Search keeps incoming data and redraws only on return', () => {
  const view = new SearchView(new Element('main'), {});
  let draws = 0;
  view.drawResults = () => { draws++; };
  view.searches.set(1, { id: 1, query: 'Fixture', categories: [] });
  view.show(1);
  view.hide();
  view.handleThumbnail({ key: 'one', image: 'data:image/png;base64,AAA' });
  view.handlePrefetched({ key: 'one' });
  view.refreshQueuedStates();
  assert.equal(draws, 1);
  view.show(1);
  assert.equal(draws, 2);
  assert.ok(view.thumbnails.has('one') && view.prefetched.has('one'));
});

test('preview requests coalesce and late frames cannot overwrite newer or cancelled preloads', async () => {
  const requests = [];
  const view = new SearchView(new Element('main'), { api: { previewFrame() {
    const pending = Promise.withResolvers();
    requests.push(pending);
    return pending.promise;
  } } });
  const ready = (infoHash) => view.setPreload({ infoHash, phase: 'ready' });
  ready('first');
  ready('first');
  ready('next');
  assert.equal(requests.length, 2);
  requests[1].resolve({ infoHash: 'next' });
  await Promise.resolve();
  requests[0].resolve({ infoHash: 'first' });
  await Promise.resolve();
  assert.equal(view.frame.infoHash, 'next');
  ready('last');
  view.setPreload(null);
  requests[2].resolve({ infoHash: 'last' });
  await Promise.resolve();
  assert.equal(view.frame, null);
});

test('a title search starts on All and Back returns directly to the title', async () => {
  const categories = [];
  const nav = new Nav({ view: 'title', key: 'test', title: 'Fixture' });
  const search = new SearchView(new Element('main'), {
    api: { searchTorrents: async (_query, options) => { categories.push(options.categories); return categories.length; } },
    onSearchStarted: (id, replace) => { assert.equal(replace, true); nav.replace({ view: 'search', searchId: id }); }, onError: assert.fail,
  });
  for (const kind of ['tv', 'movie']) {
    nav.go({ view: 'search', searchId: null });
    search.category.choose(kind === 'tv' ? '2' : '1');
    await search.search('Fixture', { replaceEntry: true });
    assert.equal(search.category.value, '0');
    nav.back();
    assert.equal(nav.current.view, 'title');
  }
  assert.deepEqual(categories, [[], []]);
});

test('a manual category applies to the submitted search only', async () => {
  const requests = [];
  const view = new SearchView(new Element('main'), {
    api: { searchTorrents: async (_, { categories }) => requests.push(categories) },
    onSearchStarted: () => {}, onError: assert.fail,
  });
  view.input.value = 'Fixture';
  view.category.choose('2');
  view.form.events.submit({ preventDefault() {} });
  await Promise.resolve();
  view.show(1);
  assert.equal(view.category.value, '2');
  view.input.value = 'New query';
  view.input.events.input();
  assert.equal(view.category.value, '0');
  view.form.events.submit({ preventDefault() {} });
  assert.deepEqual(requests, [[5000], []]);
  view.category.choose('1');
  view.show(null);
  assert.equal(view.category.value, '0');
});

test('Filter titles keeps the text field mounted while typing and when new sources arrive', () => {
  const result = { key: 'one', title: 'Fixture result', indexers: ['A'], quality: { kind: 'video' } };
  const root = new Element('div');
  root.connected = true;
  const search = { filters: { ...DEFAULT_FILTERS }, expanded: new Set(), progress: { done: false, response: { results: [result], indexers: [] } } };
  const view = Object.assign(Object.create(SearchView.prototype), {
    visible: true, results: root, currentId: 1, searches: new Map([[1, search]]), rowCache: new Map(), renderResult: () => new Element('li'),
  });
  const scheduled = [];
  view.schedulePrefetch = () => scheduled.push(search.filters.text);
  view.drawResults(false);
  const input = root.querySelector('input');
  input.focus();
  for (const text of ['f', 'fi', 'fix']) {
    input.value = text;
    input.events.input({ target: input });
    assert.equal(root.querySelector('input'), input);
    assert.equal(document.activeElement, input);
    assert.equal(search.filters.text, text);
  }
  assert.deepEqual(scheduled, ['f', 'fi', 'fix']);
  result.indexers.push('B');
  view.drawResults(true);
  assert.equal(document.activeElement, input);
  assert.equal(view.filterControls.indexer.button.hidden, false);
  assert.equal(view.filterControls.reset.hidden, false);
});

test('Search keeps active filters accessible when their results disappear', () => {
  const root = new Element('div');
  root.connected = true;
  const video = { key: 'one', title: 'Video', indexers: ['A'], quality: { kind: 'video' } };
  const audio = { key: 'two', title: 'Audio', indexers: ['B'], quality: { kind: 'audio' } };
  const response = { results: [video, audio], indexers: [] };
  const search = { filters: { ...DEFAULT_FILTERS, indexer: 'B', kind: 'audio' }, expanded: new Set(), progress: { done: false, response } };
  const view = Object.assign(Object.create(SearchView.prototype), {
    visible: true, results: root, currentId: 1, searches: new Map([[1, search]]), rowCache: new Map(), renderResult: () => new Element('li'),
  });
  view.drawResults(false);
  response.results.pop();
  view.drawResults(true);
  const { indexer, kind, reset } = view.filterControls;
  assert.deepEqual([indexer.button.hidden, kind.button.hidden, indexer.value, kind.value], [false, false, 'B', 'audio']);
  let rescheduled = false;
  view.schedulePrefetch = () => { rescheduled = true; };
  reset.events.click();
  assert.equal(rescheduled, true);
  assert.deepEqual([indexer.button.hidden, kind.button.hidden, indexer.value, kind.value], [true, true, '', 'any']);
});

test('Search restores focus and blocks duplicate Download while replacing a busy result row', () => {
  const result = {
    key: 'one', title: 'Fixture result', link: 'fixture:test', infoHash: null, seeders: 5,
    indexers: [], quality: { kind: 'video' }, published: null, sizeBytes: null, peers: null,
  };
  const root = new Element('div');
  root.connected = true;
  let busy = false;
  let downloads = 0;
  const view = Object.assign(Object.create(SearchView.prototype), {
    results: root, currentId: 1, searches: new Map([[1, { filters: DEFAULT_FILTERS, expanded: new Set(),
      progress: { done: true, response: { results: [result], indexers: [] } } }]]),
    rowCache: new Map(), thumbnails: new Map(), posters: new Map(), prefetched: new Set(),
    queuedState: () => null, isBusy: () => busy, onDownload: () => { downloads += 1; },
    renderFilters: () => null,
  });
  view.drawResults(false);
  const button = view.results.querySelector('[data-result-action="download"]');
  button.focus();
  button.events.click();
  busy = true;
  view.drawResults(true);
  const replacement = view.results.querySelector('[data-result-action="download"]');
  assert.notEqual(replacement, button);
  assert.equal(document.activeElement, replacement);
  assert.equal(replacement.getAttribute('aria-disabled'), 'true');
  replacement.events.click();
  assert.equal(downloads, 1);
});

test('a delayed thumbnail replaces a poster without rebuilding unchanged rows', () => {
  const view = new SearchView(new Element('main'), { queuedState: () => null, isBusy: () => false });
  const row = { key: 'one', title: 'Fixture' };
  const search = { expanded: new Set() };
  view.buildResult = (_, __, { picture }) => ({ picture });
  view.posters.set(row.key, 'poster.jpg');
  const poster = view.renderResult(row, search);
  assert.equal(poster.picture, 'poster.jpg');
  const image = 'data:image/png;base64,AAA';
  view.handleThumbnail({ key: row.key, image });
  const updated = view.renderResult(row, search);
  assert.equal(updated.picture, image);
  assert.equal(view.renderResult(row, search), updated);
});
