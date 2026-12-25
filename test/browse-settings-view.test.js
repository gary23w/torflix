// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { BrowseView } from '../src/renderer/views/browse.js';
import { SettingsView } from '../src/renderer/views/settings.js';
import { defaultSettings } from '../src/main/settings.js';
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
  assert.equal(page.fields.kind.value, 'movie', 'a genre starts with films');
  assert.deepEqual(keys(), ['film']);
  change('kind', '');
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
