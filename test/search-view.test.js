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

test('a title search selects its media category and Back returns directly to the title', async () => {
  const categories = [];
  const nav = new Nav({ view: 'title', key: 'test', title: 'Fixture' });
  const search = new SearchView(new Element('main'), {
    api: { searchTorrents: async (_query, options) => { categories.push(options.categories); return categories.length; } },
    onSearchStarted: (id, replace) => { assert.equal(replace, true); nav.replace({ view: 'search', searchId: id }); }, onError: assert.fail,
  });
  for (const kind of ['tv', 'movie']) {
    nav.go({ view: 'search', searchId: null });
    await search.search('Fixture', { kind, replaceEntry: true });
    nav.back();
    assert.equal(nav.current.view, 'title');
  }
  assert.deepEqual(categories, [[5000], [2000]]);
});

test('Filter titles keeps the text field mounted while typing and when new sources arrive', () => {
  const result = { key: 'one', title: 'Fixture result', indexers: ['A'], quality: { kind: 'video' } };
  const root = new Element('div');
  root.connected = true;
  const search = { filters: { ...DEFAULT_FILTERS }, expanded: new Set(), progress: { done: false, response: { results: [result], indexers: [] } } };
  const view = Object.assign(Object.create(SearchView.prototype), {
    results: root, currentId: 1, searches: new Map([[1, search]]), rowCache: new Map(), renderResult: () => new Element('li'),
  });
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
    results: root, currentId: 1, searches: new Map([[1, search]]), rowCache: new Map(), renderResult: () => new Element('li'),
  });
  view.drawResults(false);
  response.results.pop();
  view.drawResults(true);
  const { indexer, kind, reset } = view.filterControls;
  assert.deepEqual([indexer.button.hidden, kind.button.hidden, indexer.value, kind.value], [false, false, 'B', 'audio']);
  reset.events.click();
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
