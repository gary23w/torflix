// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { TitleView } from '../src/renderer/views/title.js';
import { LibraryView } from '../src/renderer/views/library.js';
import { DownloadsView } from '../src/renderer/views/downloads.js';
import { BrowseView } from '../src/renderer/views/browse.js';
import { posterCard, fillCard } from '../src/renderer/views/poster-card.js';
import { toast } from '../src/renderer/lib/toast.js';
import { OpenView } from '../src/renderer/views/open.js';
import { FilesView } from '../src/renderer/views/files.js';
import { Player } from '../src/renderer/views/player.js';
import { DEFAULT_FILTERS, SearchView } from '../src/renderer/views/search.js';
import { Nav } from '../src/renderer/lib/nav.js';
import { SettingsView } from '../src/renderer/views/settings.js';
import { defaultSettings } from '../src/main/settings.js';
import { titleActions } from '../src/renderer/lib/title-actions.js';
import { isPlayable } from '../src/shared/files.js';

class Element {
  constructor(tag, textContent = '') {
    this.tag = tag;
    this.textContent = textContent;
    this.children = [];
    this.dataset = {};
    this.style = { setProperty() {} };
    this.attributes = new Map();
    this.events = {};
    const classes = new Set();
    this.classList = {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
      toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
    };
  }

  get firstChild() { return this.children[0]; }
  get isConnected() { return this.connected || this.parentElement?.isConnected === true; }
  append(child) { this.insertBefore(child, null); }
  insertBefore(child, anchor) {
    child.remove();
    this.children.splice(anchor ? this.children.indexOf(anchor) : this.children.length, 0, child);
    child.parentElement = this;
  }
  removeChild(child) {
    this.children.splice(this.children.indexOf(child), 1);
    child.parentElement = null;
    if (child.contains(document.activeElement)) document.activeElement = null;
  }
  remove() { this.parentElement?.removeChild(this); }
  contains(node) { return this === node || this.children.some((child) => child.contains(node)); }
  addEventListener(name, fn) { this.events[name] = fn; }
  setAttribute(name, value) { this.attributes.set(name, value); }
  getAttribute(name) { return this.attributes.get(name); }
  removeAttribute(name) { this.attributes.delete(name); }
  focus() { document.activeElement = this; }
  matches(selector) {
    const data = /^\[data-(\w+(?:-\w+)*)(?:="([^"]*)")?\]$/.exec(selector);
    if (data) {
      const key = data[1].replace(/-(\w)/g, (_all, letter) => letter.toUpperCase());
      return data[2] === undefined ? Object.hasOwn(this.dataset, key) : this.dataset[key] === data[2];
    }
    return selector.startsWith('.') ? this.classList.contains(selector.slice(1)) : this.tag === selector;
  }
  closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null; }
  querySelectorAll(selector) {
    return this.children.flatMap((child) => [child.matches(selector) ? child : null, ...child.querySelectorAll(selector)].filter(Boolean));
  }
  querySelector(selector) {
    return selector.split(' ').reduce((element, part) => element?.querySelectorAll(part)[0], this);
  }
}

globalThis.Node = Element;
globalThis.requestAnimationFrame = (callback) => setImmediate(callback);
globalThis.cancelAnimationFrame = clearImmediate;
globalThis.document = {
  activeElement: null,
  createElement: (tag) => new Element(tag),
  createElementNS: (_ns, tag) => new Element(tag),
  createTextNode: (text) => new Element('#text', text),
  getElementById: () => null,
};

const settle = () => new Promise((resolve) => setImmediate(resolve));
const title = { key: 'tv:fixture:', kind: 'tv', title: 'Fixture' };
const episode = (season, number) => ({ season, number });
const spec = (number) => ({ source: 'fixture:' + number });

test('a poster keeps its image when ratings change and switches to a placeholder when artwork disappears', () => {
  const artworkOrigin = 'https://artwork.example.invalid/';
  const updatedPoster = new URL('second.jpg', artworkOrigin).href;
  const item = { key: 'film', kind: 'movie', title: 'Fixture', meta: { poster: new URL('first.jpg', artworkOrigin).href } };
  const card = posterCard(item, { onOpen() {} });
  const image = card.querySelector('img');
  item.meta.rating = 7;
  fillCard(card, item);
  assert.equal(card.querySelector('img'), image);
  item.meta.poster = updatedPoster;
  fillCard(card, item);
  assert.equal(image.getAttribute('src'), updatedPoster);
  delete item.meta.poster;
  fillCard(card, item);
  assert.equal(card.querySelector('img'), undefined);
  assert.ok(card.querySelector('.poster-text'));
});

test('a toast action runs only once during dismissal', (t) => {
  const host = new Element('div');
  t.mock.method(document, 'getElementById', () => host);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  toast('Saved', { action: 'Undo', onAction: () => { calls++; } });
  const action = host.querySelector('.toast-action');
  action.events.click();
  action.events.click();
  assert.equal(calls, 1);
  t.mock.timers.tick(200);
  assert.equal(host.children.length, 0);
});

test('a cancelled seek restores the playhead and only the original pointer can commit a drag', () => {
  const seeks = [];
  let restored = 0;
  const { el } = Player.prototype.buildSeekBar.call({
    duration: 100,
    scrubTo: (fraction, commit) => seeks.push([fraction, commit]),
    onTime: () => { restored++; },
  });
  el.getBoundingClientRect = () => ({ left: 0, width: 100 });
  el.setPointerCapture = () => {};
  const send = (type, pointerId, clientX) => el.events[type]({ type, pointerId, clientX, button: 0 });

  send('pointerdown', 1, 20);
  send('pointerup', 2, 90);
  send('pointercancel', 1, 0);
  send('lostpointercapture', 1, 0);
  assert.equal(restored, 1);
  assert.deepEqual(seeks, [[0.2, false]]);
  send('pointerdown', 3, 30);
  send('pointerup', 3, 60);
  send('lostpointercapture', 3, 0);
  assert.deepEqual(seeks.slice(1), [[0.3, false], [0.6, true]]);
  assert.equal(el.classList.contains('dragging'), false);
});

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

test('TV Settings omits desktop fields and keeps focus on the next or previous match after refresh', (t) => {
  class SettingElement extends Element {
    get textContent() { return this.children?.length ? this.children.map((child) => child.textContent).join('') : this.text; }
    set textContent(value) { this.text = value; }
    setAttribute(key, value) { super.setAttribute(key, value); if (key === 'id') this.id = value; }
  }
  const root = new SettingElement('main');
  t.mock.method(document, 'createElement', (tag) => new SettingElement(tag));
  t.mock.method(document, 'getElementById', (id) => root.querySelectorAll('button').find((button) => button.id === id));
  const view = new SettingsView(root, { api: { platform: 'android-tv' }, onError: assert.fail });
  view.setView({ settings: defaultSettings(), warnings: [], restartRequired: [] });
  for (const term of ['Download location', 'FFmpeg (for Dolby']) {
    view.searchText = term;
    view.applySearch();
    assert.equal(view.searchStatus.textContent, 'No matching settings');
  }
  view.searchText = 'speed';
  view.applySearch();
  for (const button of ['searchNext', 'searchPrevious']) {
    view[button].focus();
    view.setShare({});
    assert.equal(document.activeElement, view[button]);
  }
});

test('Library merges matching history into verified downloads and confirms history clearing separately', async () => {
  const item = { id: 'episode', infoHash: 'aa', fileIndex: 1, title: 'Episode', source: 'cached', progress: { state: 'complete' } };
  const next = { ...item, id: 'next', fileIndex: 2 };
  let history = [{ ...item, source: 'stream', positionSecs: 30, durationSecs: 90, updatedAtSecs: 42 }];
  let saved = [item, { ...next, progress: { state: 'saving' } }];
  let clears = 0;
  const played = [];
  const view = new LibraryView(new Element('main'), {
    api: {
      libraryItems: async () => history, offlineItems: async () => saved,
      libraryClear: async () => { clears++; history = []; },
    },
    onPlay: (...args) => played.push(args), onError: assert.fail,
  });
  await view.refresh();
  await settle();
  const rows = () => view.list.querySelectorAll('[data-file]');
  assert.equal(rows().length, 1);
  rows()[0].querySelector('button').events.click();
  assert.equal(played[0][1], true);
  assert.equal(played[0][0].positionSecs, 30);
  assert.equal(played[0][0].source, 'cached');
  saved = [item, next];
  await view.refreshOffline({ quiet: true });
  assert.equal(rows().length, 2);
  view.clearButton.events.click();
  const [cancel, confirm] = view.confirmation.querySelectorAll('button');
  assert.equal(document.activeElement, cancel);
  assert.match(view.clearMessage.textContent, /1 watch record and all saved resume positions/);
  cancel.events.click();
  assert.equal(clears, 0);
  assert.equal(document.activeElement, view.clearButton);
  view.clearButton.events.click();
  await confirm.events.click();
  assert.equal(clears, 1);
  assert.equal(rows().length, 2);
  assert.equal(view.clearButton.disabled, true);
  assert.equal(document.activeElement, view.heading);
});

function titleFixture(overrides = {}, episodes = [episode(1, 1), episode(1, 2)], onDownload) {
  const plays = [];
  const lookups = [];
  const warm = [];
  const api = {
    titlePage: async () => ({ progress: null, info: null, seeders: null, torrents: [] }),
    titleInfo: async () => ({ info: null, episodes }),
    titleCopies: async (_req, { season } = {}) => { lookups.push(season); return { torrents: [] }; },
    titleEpisode: async (_req, _season, number) => spec(number),
    warmUpTitle: async (target) => { warm.push(target); return null; },
    coolDownTitle: async () => {},
    ...overrides,
  };
  const view = new TitleView(new Element('section'), { api, onPlay: (file) => plays.push(file), onDownload, browseTitles: () => [], onError: assert.fail });
  return { view, plays, lookups, warm };
}

test('the series card ID reaches the title service, Play and Download even when an older reply names a remake', async () => {
  const calls = [], played = [], downloads = [];
  const req = { ...title, key: 'tv:fixture:2022', year: 2022 };
  const meta = (sourceId) => ({ kind: 'tv', source: 'tvmaze', sourceId, title: 'Fixture', year: 2022 });
  const { view } = titleFixture({
    titlePage: async (r) => { calls.push(r.tvmazeId); return { progress: null, info: meta(21), torrents: [] }; },
    titleInfo: async (r) => { calls.push(r.tvmazeId); return { info: meta(21), episodes: [episode(1, 1)] }; },
    titleEpisode: async (r) => { calls.push(r.tvmazeId); return spec(1); },
  }, [], (_file, start) => downloads.push(start.episode));
  view.onPlay = (_file, start) => played.push(start.episode);
  await view.show(req, { ...req, meta: meta(22) });
  await settle();
  const row = view.page.els.episodes.children[0];
  row.children[0].events.click();
  await settle();
  await row.children[1].events.click({ currentTarget: row.children[1] });
  assert.equal(view.page.info.sourceId, 22);
  assert.ok(calls.length >= 3 && calls.every((id) => id === 22));
  assert.deepEqual(played, [{ series: 'Fixture', seriesKey: req.key, season: 1, episode: 1, year: 2022, tvmazeId: 22 }]);
  assert.deepEqual(downloads, played);
});

test('leaving a title cancels delayed episode playback and warm-up', async () => {
  const pending = Promise.withResolvers();
  const { view, plays, warm } = titleFixture({ titleEpisode: () => pending.promise });
  await view.show(title);
  await settle();
  view.page.els.episodes.children[0].children[0].events.click();
  view.hide('browse');
  pending.resolve(spec(1));
  await settle();
  assert.deepEqual(plays, []);
  assert.deepEqual(warm, []);
});

test('the last episode pressed wins even if an older lookup finishes later', async () => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const { view, plays } = titleFixture({ titleEpisode: (_req, _season, number) => number === 1 ? first.promise : second.promise });
  await view.show(title);
  await settle();
  const [row1, row2] = view.page.els.episodes.children;
  row1.children[0].events.click();
  row2.children[0].events.click();
  second.resolve(spec(2));
  await settle();
  first.resolve(spec(1));
  await settle();
  assert.deepEqual(plays, [spec(2)]);
});

test('an episode download deliberately started by the viewer can resolve after leaving the title', async () => {
  const pending = Promise.withResolvers();
  const downloads = [];
  const { view, warm } = titleFixture({ titleEpisode: () => pending.promise }, [episode(1, 1)],
    (file, start) => downloads.push({ file, episode: start.episode }));
  await view.show(title);
  await settle();
  const button = view.page.els.episodes.children[0].children[1];
  const click = button.events.click({ currentTarget: button });
  view.hide('browse');
  pending.resolve(spec(1));
  await click;
  assert.deepEqual(downloads, [{
    file: { ...spec(1), title: 'Episode 1' },
    episode: { series: 'Fixture', seriesKey: title.key, season: 1, episode: 1 },
  }]);
  assert.deepEqual(warm, []);
});

test('selects the first regular season and supports keyboard navigation to other seasons', async () => {
  const { view, lookups } = titleFixture({}, [episode(0, 1), episode(1, 1), episode(2, 1)]);
  await view.show(title);
  await settle();
  const { tabs, episodePanel } = view.page.els;
  assert.equal(view.page.season, 1);
  assert.equal(view.page.els.primaryLabel.textContent, 'Play S1 E1');
  assert.deepEqual(lookups, [undefined, 1]);
  assert.deepEqual(tabs.children.map((tab) => tab.tabIndex), [-1, 0, -1]);
  tabs.children[1].events.keydown({ key: 'ArrowRight', preventDefault() {} });
  await settle();
  assert.equal(view.page.season, 2);
  assert.equal(document.activeElement, tabs.children[2]);
  assert.equal(episodePanel.getAttribute('aria-labelledby'), 'title-season-2');
  assert.deepEqual(lookups, [undefined, 1, 2]);
});

test('normalizes next episode after an unlisted watched episode', () => {
  const action = titleActions({
    kind: 'tv',
    progress: { last: { season: 1, episode: 9, completed: true } },
    episodes: [episode(2, 1)],
  }).primary;
  assert.deepEqual(action, { label: 'Play S2 E1', play: { kind: 'episode', season: 2, episode: 1 } });
});

test('a completed empty copy lookup clears the film button loading label', async () => {
  const pending = Promise.withResolvers();
  const { view } = titleFixture({ titleCopies: () => pending.promise }, []);
  await view.show({ ...title, kind: 'movie', key: 'movie:fixture:' });
  await settle();
  assert.equal(view.page.els.primaryLabel.textContent, 'Finding copies…');
  pending.resolve({ torrents: [] });
  await settle();
  assert.equal(view.page.els.primaryLabel.textContent, 'Play');
});

test('Downloads finishes a slow list read across quiet poll ticks and handles unavailable storage', async () => {
  const pending = Promise.withResolvers();
  let reads = 0;
  let device = { capacityBytes: 1000, availableBytes: 250 };
  const api = {
    offlineItems: () => { reads += 1; return pending.promise; },
    cacheUsage: async () => ({ device, bytes: 120, complete: true }),
  };
  const view = new DownloadsView(new Element('section'), { api, onError: assert.fail });
  const first = view.refresh({ quiet: true });
  await view.refresh({ quiet: true });
  await view.refresh({ quiet: true });
  assert.equal(reads, 1);
  pending.resolve([]);
  await first;
  assert.deepEqual(view.items, []);
  assert.equal(view.storageMeter.value, 75);
  assert.equal(view.storageMeter.hidden, false);
  device = { capacityBytes: 0, availableBytes: 0 };
  await view.refreshStorage(false);
  assert.equal(view.storageMeter.hidden, true);
  assert.equal(view.storageMeter.getAttribute('aria-valuetext'), undefined);
});

test('Downloads groups numeric seasons in order and presents expired entries outside In progress', () => {
  const view = new DownloadsView(new Element('section'), { api: {}, onError: assert.fail });
  const item = (id, season, progress, retention = 'temporary') => ({
    id, title: id, sizeBytes: 100, retention, progress,
    episode: { series: 'Fixture', seriesKey: 'fixture', season, episode: 1 },
  });
  const items = [item('third', 3, { state: 'complete' }), item('second', 2, { state: 'queued' }), item('first', 1, { state: 'queued', waitReason: 'expired' })];
  view.render(items);
  assert.deepEqual(view.list.children.map((el) => el.dataset.downloadGroup), ['fixture/1', 'fixture/2', 'fixture/3']);
  assert.match(view.summary.textContent, /1 ready offline · 1 in progress · 1 expired/);
  assert.equal(view.rows.get('first').progress.hidden, true);
  view.filter = 'active';
  view.render([items[0], { ...items[1], retention: 'permanent' }, items[2]]);
  assert.equal(view.rows.get('first').el.hidden, true);
  assert.equal(view.rows.get('second').details.textContent, '100 B · Permanent');
});

const media = (index, path = `Episode ${index}.mp4`) => ({ index, path, kind: 'video', length: 100 });
const torrent = (id, files) => ({ id, name: `Result ${id}`, files, infoHash: String(id), totalLength: 1024 });

function searchDownloadFixture() {
  const source = readFileSync(new URL('../src/renderer/app.js', import.meta.url), 'utf8');
  const action = source.slice(source.indexOf('let openRequest = 0;'), source.indexOf('function afterOpen('));
  const nav = new Nav({ view: 'search', searchId: 9 });
  const lookups = new Map();
  const downloads = [];
  const notices = [];
  const state = { torrents: [] };
  const context = {
    navigationVisit: 0, torrentsRead: 0, state, nav, isPlayable,
    api: { addTorrentLink: (link) => lookups.get(link).promise },
    setTorrents: (list) => { state.torrents = list; },
    openView: { setBusy: () => assert.fail('Search must not set Open form busy') },
    markBusy() {}, refreshTorrents: () => assert.fail('Download must not need a second list read'),
    itemFor: (result, file) => ({ id: result.id, index: file.index }),
    downloadOffline: (item, request) => downloads.push({ item, canNavigate: request.canNavigate() }),
    toast: (message) => notices.push(message),
    onError: assert.fail,
  };
  nav.on('change', () => { context.navigationVisit += 1; });
  const openLink = runInNewContext(action + '\nopenLink', context);
  const begin = (link) => {
    const lookup = Promise.withResolvers();
    lookups.set(link, lookup);
    return { ...lookup, done: openLink(link, { download: true }) };
  };
  return { nav, state, begin, downloads, notices };
}

test('Search download uses the sole playable file directly and stays put for a result with no media', async () => {
  const { nav, state, begin, downloads, notices } = searchDownloadFixture();
  const read = begin('one');
  read.resolve(torrent(1, [media(7), { ...media(8), length: 0 }, { index: 9, path: 'readme.txt', kind: 'document' }]));
  await read.done;
  assert.deepEqual(downloads, [{ item: { id: 1, index: 7 }, canNavigate: true }]);
  assert.equal(state.torrents[0].id, 1);
  const empty = begin('none');
  empty.resolve(torrent(2, [{ index: 9, path: 'readme.txt', kind: 'document' }]));
  await empty.done;
  assert.equal(nav.current.view, 'search');
  assert.match(notices[0], /no video or audio files/i);
});

test('Only the latest still-current Search request can open a multi-file chooser', async () => {
  const { nav, begin, downloads } = searchDownloadFixture();
  const old = begin('older');
  const latest = begin('latest');
  old.resolve(torrent(1, [media(1), media(2)]));
  await old.done;
  assert.equal(nav.current.view, 'search');
  latest.resolve(torrent(2, [media(1), media(2)]));
  await latest.done;
  assert.equal(nav.current.view, 'files');
  assert.equal(nav.current.torrentId, 2);
  assert.equal(nav.current.chooseDownload, true);
  assert.deepEqual(downloads, []);
  nav.back();
  const abandoned = begin('abandoned');
  nav.go({ view: 'settings' });
  nav.back();
  abandoned.resolve(torrent(3, [media(1), media(2)]));
  await abandoned.done;
  assert.equal(nav.current.view, 'search');
});

test('opening files and links honours the most recent user intent, including pending disk reads', async () => {
  const source = readFileSync(new URL('../src/renderer/app.js', import.meta.url), 'utf8');
  const action = source.slice(source.indexOf('let openRequest = 0;'), source.indexOf('function afterOpen('));
  const disk = Promise.withResolvers();
  const laterDisk = Promise.withResolvers();
  const opened = [];
  const busy = [];
  const context = {
    Uint8Array, navigationVisit: 0, torrentsRead: 0, state: { torrents: [] }, nav: { current: { view: 'open' } },
    api: { addTorrentFile: async (bytes) => torrent(bytes[0], []), addTorrentLink: async () => torrent(2, []) },
    setTorrents(list) { context.state.torrents = list; }, afterOpen: (t) => opened.push(t.id),
    openView: { setBusy: (value) => busy.push(value) }, markBusy() {}, onError: assert.fail,
  };
  const { openFile, openLink } = runInNewContext(action + '\n({ openFile, openLink })', context);
  const first = openFile({ arrayBuffer: () => disk.promise });
  await openLink('fixture');
  disk.resolve(Uint8Array.of(1).buffer);
  await first;
  assert.deepEqual(opened, [2]);
  assert.deepEqual(busy, [true, true, false]);
  const navigatedAway = openFile({ arrayBuffer: () => laterDisk.promise });
  context.navigationVisit++;
  laterDisk.resolve(Uint8Array.of(3).buffer);
  await navigatedAway;
  assert.deepEqual(opened, [2]);
});

test('choosing from an unidentified series pack only plays the explicitly selected file', () => {
  const plays = [];
  const view = new FilesView(new Element('section'), { api: {}, onPlay: ({ file }) => plays.push(file.index) });
  view.setTorrents([torrent(1, [media(1), media(7)])]);
  view.show(1, { choosePlay: true });
  const buttons = view.main.querySelectorAll('[data-play-file]');
  assert.equal(buttons.length, 2);
  assert.equal(document.activeElement, buttons[0]);
  buttons[1].events.click({ stopPropagation() {} });
  assert.deepEqual(plays, [7]);
  assert.equal(view.main.querySelector('[data-key="play-1"]'), undefined);
});

test('Files download mode persists through history and queues the exact selected file once', async () => {
  const nav = new Nav({ view: 'search', searchId: 9 });
  const root = new Element('section');
  root.connected = true;
  const pending = Promise.withResolvers();
  const downloads = [];
  const view = new FilesView(root, {
    api: { torrentDetails: async () => null },
    onPlay: () => assert.fail('Chooser must not start playback'),
    onDownload: (request) => { downloads.push(request); return pending.promise; },
    onError: assert.fail,
  });
  nav.on('change', (entry) => {
    if (entry.view === 'files') view.show(entry.torrentId, { chooseDownload: entry.chooseDownload });
  });
  const pack = torrent(1, [media(3, 'Season 1/Episode.mp4'), media(6, 'Season 2/Episode.mp4'), { index: 8, path: 'readme.txt', kind: 'document' }]);
  view.setTorrents([pack]);
  nav.go({ view: 'files', torrentId: 1, chooseDownload: true });
  const buttons = view.main.querySelectorAll('[data-download-file]');
  assert.equal(buttons.length, 2);
  assert.equal(buttons[1].getAttribute('aria-label'), 'Download Season 2/Episode.mp4');
  assert.equal(document.activeElement, buttons[0]);
  buttons[1].focus();
  const selected = buttons[1].events.click({ stopPropagation() {} });
  await buttons[1].events.click({ stopPropagation() {} });
  assert.equal(document.activeElement.getAttribute('aria-disabled'), 'true');
  assert.deepEqual(downloads.map(({ file, chooseDownload }) => [file.index, chooseDownload]), [[6, true]]);
  pending.resolve();
  await selected;
  assert.equal(document.activeElement.getAttribute('aria-disabled'), 'false');
  nav.go({ view: 'files', torrentId: 1 });
  assert.equal(view.chooseDownload, false);
  nav.back();
  assert.equal(view.chooseDownload, true);
  nav.forward();
  assert.equal(view.chooseDownload, false);
  nav.back();
  view.setTorrents([torrent(2, [media(9)])]);
  assert.equal(view.torrentId, 1);
  assert.equal(view.main.querySelectorAll('[data-download-file]').length, 0);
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
  assert.equal(view.filterControls.indexer.hidden, false);
  assert.equal(view.filterControls.reset.hidden, false);
});

test('Browse combines filters across rows, batches metadata by frame and restores the ranked shelves', async (t) => {
  const opened = [];
  const page = new BrowseView(new Element('section'), { api: {}, onOpenTitle: (t) => opened.push(t.key) });
  const film = { key: 'film', kind: 'movie', title: 'Alpha', year: 2022, meta: { genres: ['Drama'], rating: 6 } };
  const show = { key: 'series', kind: 'tv', title: 'Bravo', meta: { genres: ['Drama'], year: 2024, rating: 8 } };
  page.setRows({ rows: [{ id: 'top-films', title: 'Films', items: [film] }, { id: 'mixed', title: 'Today', items: [film, show] }] });
  assert.equal(page.filtered.hidden, true);
  const change = (field, value) => { page.fields[field].value = value; page.fields[field].events.change(); };
  const keys = () => page.matches.children.map((el) => el.dataset.key);
  change('genre', 'drama');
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
  assert.equal(document.activeElement, page.fields.kind);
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

test('filtered Browse keeps the playable card when a schedule row names the same TVmaze series', async () => {
  const opened = [];
  const page = new BrowseView(new Element('section'), { api: {}, onOpenTitle: (t) => opened.push(t) });
  const meta = { title: 'Fixture Show', source: 'tvmaze', sourceId: 42, genres: ['Drama'] };
  const schedule = { key: 'tvmaze:42', kind: 'tv', title: meta.title, meta, torrents: [] };
  const ranked = { ...schedule, key: 'tv:fixtureshow:2022', meta: { genres: ['Drama'] }, torrents: [{ key: 'pack' }] };
  const another = { ...schedule, key: 'tvmaze:43', meta: { ...meta, sourceId: 43 } };
  page.setRows({ rows: [{ id: 'streaming-today', title: 'Today', items: [schedule, another] },
    { id: 'top-series', title: 'Series', items: [ranked] }] });
  page.fields.genre.value = 'drama';
  page.filterTitles();
  assert.equal(page.matches.children.length, 3);
  page.handleMeta({ key: ranked.key, meta });
  await settle();
  assert.deepEqual(page.matches.children.map((card) => card.dataset.key), [ranked.key, another.key]);
  page.matches.children[0].events.click();
  assert.deepEqual(opened[0].torrents, ranked.torrents);
  assert.equal(page.view.rows[0].items.length, 2);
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

test('an empty metadata response preserves the synopsis on the original card', async () => {
  const { view } = titleFixture();
  await view.show(title, { meta: { title: 'Fixture', kind: 'tv', overview: 'Saved synopsis' } });
  await settle();
  assert.equal(view.page.els.overview.textContent, 'Saved synopsis');
});

test('Open retains failed links and later edits, clearing only a successful current link', async () => {
  const root = new Element('section');
  let lookup;
  const view = new OpenView(root, { onLink: () => (lookup = Promise.withResolvers()).promise });
  const submit = () => root.querySelector('form').events.submit({ preventDefault() {} });
  const link = 'https://example.test/first.torrent';
  view.input.value = link;
  let pending = submit();
  lookup.resolve(false);
  await pending;
  assert.equal(view.input.value, link);
  pending = submit();
  view.input.value = 'https://example.test/second.torrent';
  lookup.resolve(true);
  await pending;
  assert.equal(view.input.value, 'https://example.test/second.torrent');
  pending = submit();
  lookup.resolve(true);
  await pending;
  assert.equal(view.input.value, '');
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

test('TV storage lists each volume, keeps focused controls stable and handles removal', () => {
  const view = new DownloadsView(new Element('section'), { api: {}, onError: assert.fail });
  const drives = ['primary', 'usb-a', 'usb-b'].map((id, i) => ({
    id, label: id, total: 1000, free: 700, used: 300, writable: i < 2,
  }));
  const snapshot = { drives, active: 'primary', preferred: 'primary' };
  view.volumeBridge = {
    storageVolumes: () => JSON.stringify(snapshot),
    selectStorageVolume(id) { snapshot.preferred = id; return true; },
  };
  view.refreshVolumes();
  const usb = view.volumeRows.get('usb-a');
  assert.equal(view.volumeGrid.children.length, 3);
  assert.equal(usb.meter.value, 30);
  assert.equal(view.volumeRows.get('usb-b').button.disabled, true);
  usb.button.focus();
  usb.button.events.click();
  assert.match(view.volumeNote.textContent, /reopen/);
  assert.equal(view.volumeRows.get('usb-a'), usb);
  drives.splice(1, 1);
  view.refreshVolumes();
  assert.equal(view.volumeGrid.children.length, 2);
  assert.match(view.volumeNote.textContent, /unavailable/i);
  assert.equal(document.activeElement, view.volumeRows.get('primary').button);
  view.volumeRows.get('primary').button.events.click();
  assert.equal(snapshot.preferred, 'primary');
});


test('TV volume discovery failure keeps independent cache capacity available', async () => {
  let reads = 0;
  const view = new DownloadsView(new Element('section'), { onError: assert.fail, api: {
    cacheUsage: async () => {
      reads++;
      return { cacheDirectory: 'synthetic-cache', device: { capacityBytes: 1000, availableBytes: 400 } };
    },
  } });
  view.volumeBridge = { storageVolumes: () => '{malformed' };
  await view.refreshStorage(false);
  assert.equal(reads, 1);
  assert.equal(view.volumeGrid.hidden, true);
  assert.equal(view.storageText.hidden, false);
  assert.equal(view.storageMeter.hidden, false);
  assert.equal(view.storageMeter.value, 60);
  assert.equal(view.directory.textContent, 'synthetic-cache');
});

test('TV volume cards distinguish the current USB drive, a missing preference and invalid capacity', () => {
  const frames = {
    active: 'usb-a', preferred: 'usb-b', drives: [
      { id: 'primary', label: 'TV storage', writable: true },
      { id: 'usb-a', label: 'USB A', writable: true, total: 1000, used: 1001, free: -1 },
    ],
  };
  const view = new DownloadsView(new Element('section'), { api: {}, onError: assert.fail });
  view.volumeBridge = { storageVolumes: () => JSON.stringify(frames), selectStorageVolume: () => false };
  assert.equal(view.refreshVolumes(), true);
  const usb = view.volumeRows.get('usb-a');
  assert.match(usb.name.textContent, /In use/);
  assert.equal(usb.meter.hidden, true);
  assert.equal(usb.detail.textContent, 'Capacity unavailable');
  assert.match(view.volumeNote.textContent, /using USB A/);

  usb.button.focus();
  frames.drives[1].writable = false;
  view.refreshVolumes();
  assert.equal(document.activeElement, view.volumeRows.get('primary').button);
  assert.match(view.volumeNote.textContent, /no longer writable/);
  view.volumeRows.get('primary').button.events.click();
  assert.match(view.volumeNote.textContent, /Could not select/);
});

test('pack chooser remembers files on revisit and opens their download status', async () => {
  let items = [];
  let viewed = 0;
  let queued = 0;
  const view = new FilesView(new Element('section'), {
    api: { offlineItems: async () => items },
    onViewDownloads: () => viewed++,
    onDownload: async () => { queued++; items = [{ infoHash: '1', fileIndex: 4 }]; },
    onError: assert.fail,
  });
  view.setTorrents([torrent(1, [media(4)])]);
  view.show(1, { chooseDownload: true });
  await settle();
  const button = () => view.main.querySelector('[data-download-file]');
  await button().events.click({ stopPropagation() {} });
  assert.match(button().getAttribute('aria-label'), /In Downloads/);
  await button().events.click({ stopPropagation() {} });
  assert.deepEqual([queued, viewed], [1, 1]);
  items[0].progress = { state: 'complete' };
  view.show(1, { chooseDownload: true });
  await settle();
  assert.match(button().getAttribute('aria-label'), /Ready offline/);
});

test('Downloads distinguishes other locations and terminal failures from active transfers', async () => {
  const searches = [];
  const view = new DownloadsView(new Element('section'), {
    api: { platform: 'android-tv', cacheUsage: async () => ({ otherLocationDownloads: 3 }) },
    onSearch: (query) => searches.push(query), onError: assert.fail,
  });
  await view.refreshStorage(false);
  assert.match(view.otherLocations.textContent, /3 downloads.*original drive/);
  assert.match(view.empty.textContent, /in this location/);
  const item = { id: 'x', title: 'Episode', episode: { series: 'Fixture', seriesKey: 's', season: 2, episode: 4 },
    progress: { state: 'failed', retry: false } };
  view.render([item]);
  const row = view.rows.get(item.id);
  assert.match(view.summary.textContent, /0 in progress/);
  view.filters.children[1].events.click();
  assert.equal(row.el.hidden, true);
  view.filters.children[3].events.click();
  assert.equal(row.el.hidden, false);
  row.find.events.click();
  assert.deepEqual(searches, ['Fixture S02E04']);
});

test('a permanent download failure shows its reason without claiming it will retry', () => {
  const view = new DownloadsView(new Element('section'), { api: {}, onError: assert.fail });
  const item = { id: 'missing-file', title: 'Missing file', retention: 'permanent', sizeBytes: 16,
    progress: { state: 'failed', length: 16, downloaded: 0, error: 'This file is not in the torrent.', retry: false } };
  view.render([item]);
  assert.equal(view.rows.get(item.id).status.textContent, item.progress.error);
  view.render([{ ...item, progress: { ...item.progress, error: 'The index timed out.', retry: true } }]);
  assert.match(view.rows.get(item.id).status.textContent, /Retrying automatically/);
});
