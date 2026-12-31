// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate as settle } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { LibraryView } from '../src/renderer/views/library.js';
import { DownloadsView } from '../src/renderer/views/downloads.js';
import { resumePosition } from '../src/shared/watch.js';
import { Element } from './helpers/renderer-dom.js';

test('Library merges matching history into verified downloads and confirms history clearing separately', async () => {
  const item = { id: 'episode', infoHash: 'aa', fileIndex: 1, title: 'Episode', source: 'cached', progress: { state: 'complete' } };
  const next = { ...item, id: 'next', fileIndex: 2 };
  let history = [{ ...item, source: 'stream', positionSecs: 30, durationSecs: 90, updatedAtSecs: 42,
    watchTimeSecs: 12, lastPlayedAtSecs: 41 }];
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
  const rowText = rows()[0].querySelectorAll('span').flatMap((span) => span.children.map((child) => child.textContent)).join(' ');
  assert.match(rowText, /12 s watched/);
  assert.match(rowText, /Last played/);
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
  assert.match(view.clearMessage.textContent, /saved resume positions from this device/);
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

test('Library offers history clearing when all visible progress came from the paired device', async () => {
  let history = [{ title: 'Synced film', positionSecs: 210 }];
  const view = new LibraryView(new Element('main'), {
    api: {
      libraryItems: async () => [], continueHistory: async () => history,
      libraryClear: async () => { history = []; },
    },
    onError: assert.fail,
  });
  await view.refresh();
  assert.equal(view.clearButton.disabled, false);
  view.clearButton.events.click();
  await view.confirmation.querySelectorAll('button')[1].events.click();
  assert.equal(view.clearButton.disabled, true);
});

test('Continue offline resumes a partial rewatch and Play again starts from the beginning', async () => {
  const source = readFileSync(new URL('../src/renderer/app.js', import.meta.url), 'utf8');
  const playHistory = source.match(/^function playHistory\([\s\S]*?^\}/m)[0];
  const viewSetup = source.slice(source.indexOf('const libraryView = '), source.indexOf('const downloadsView = '));
  const item = { id: 'film', infoHash: 'a'.repeat(40), fileIndex: 0, title: 'Film', source: 'cached' };
  let history = { ...item, completed: true, replaying: true, positionSecs: 333, durationSecs: 2400 };
  const calls = [];
  const view = runInNewContext(`${playHistory}\n${viewSetup}\nlibraryView`, {
    LibraryView, resumePosition, views: { library: new Element('main') }, onError: assert.fail,
    api: { libraryItems: async () => [history], offlineItems: async () => [{ ...item, progress: { state: 'complete' } }] },
    playSource: (it, options) => calls.push({ ...options }),
  });
  await view.refresh();
  view.list.querySelector('button').events.click();
  assert.equal(view.list.querySelector('.bar').style.width, `${333 / 2400 * 100}%`);
  assert.deepEqual(calls[0], { positionSecs: 333, fromStart: false, offlineOnly: true });
  history = { ...history, replaying: false, positionSecs: 2400 };
  await view.refresh();
  view.list.querySelector('button').events.click();
  assert.equal(view.list.querySelector('.bar').style.width, '100%');
  assert.deepEqual(calls[1], { positionSecs: null, fromStart: true, offlineOnly: true });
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
  const film = { id: 'film', title: 'Fixture film', progress: { state: 'queued' } };
  view.render([...items, film]);
  assert.equal(view.groups.get('').head.hidden, false);
  view.render([film]);
  assert.equal(view.groups.get('').head.hidden, true);
});

test('TV storage lists each volume, keeps focused controls stable and handles removal', () => {
  const view = new DownloadsView(new Element('section'), { api: {}, onError: assert.fail });
  const drives = ['primary', 'usb-a', 'usb-b'].map((id, i) => ({
    id, label: id, directory: '/test/' + id + '/Torflix', total: 1000, free: 700, used: 300, writable: i < 2,
  }));
  const snapshot = { drives: drives.slice(0, 1), active: 'primary', preferred: 'primary' };
  view.volumeBridge = {
    storageVolumes: () => JSON.stringify(snapshot),
    selectStorageVolume(id) { snapshot.preferred = id; return true; },
  };
  view.refreshVolumes();
  assert.equal(view.volumeNote.hidden, true);
  snapshot.drives = drives;
  view.refreshVolumes();
  const usb = view.volumeRows.get('usb-a');
  assert.equal(view.volumeGrid.children.length, 3);
  assert.equal(usb.meter.value, 30);
  assert.equal(usb.directory.textContent, '/test/usb-a/Torflix');
  assert.equal(view.volumeRows.get('usb-b').button.disabled, true);
  usb.button.focus();
  usb.button.events.click();
  assert.equal(usb.status.textContent, 'After restart');
  assert.equal(view.volumeRows.get('primary').status.textContent, 'In use');
  assert.match(view.volumeNote.textContent, /Write check passed.*reopen/);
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

test('TV storage offers USB selection when the primary volume is absent', () => {
  const view = new DownloadsView(new Element('section'), { api: {}, onError: assert.fail });
  const snapshot = { active: 'private', preferred: 'primary', drives: [
    { id: 'private', label: 'App storage', directory: '/test/private', writable: true, total: 100, used: 10, free: 90 },
    { id: 'usb', label: 'USB', directory: '/test/usb', writable: true, total: 1000, used: 300, free: 700 },
  ] };
  view.volumeBridge = {
    storageVolumes: () => JSON.stringify(snapshot),
    selectStorageVolume(id) { snapshot.preferred = id; return true; },
  };
  assert.equal(view.refreshVolumes(), true);
  assert.equal(view.volumeGrid.hidden, false);
  assert.equal(view.volumeRows.get('private').status.textContent, 'In use');
  assert.match(view.volumeNote.textContent, /using App storage/);
  const usb = view.volumeRows.get('usb');
  usb.button.events.click();
  assert.equal(usb.status.textContent, 'After restart');
  assert.match(view.volumeNote.textContent, /Write check passed.*USB/);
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
  assert.equal(usb.status.textContent, 'In use');
  assert.equal(usb.meter.hidden, true);
  assert.equal(usb.available.textContent, 'Capacity unavailable');
  assert.match(view.volumeNote.textContent, /using USB A/);

  usb.button.focus();
  frames.drives[1].writable = false;
  view.refreshVolumes();
  assert.equal(document.activeElement, view.volumeRows.get('primary').button);
  assert.match(view.volumeNote.textContent, /no longer writable/);
  view.volumeRows.get('primary').button.events.click();
  assert.match(view.volumeNote.textContent, /Could not select/);
});

test('Downloads uses backend cache availability over a fallback drive meter and shows actual cleanup results', async () => {
  let usage = { device: null, bytes: 0, complete: false, cacheDirectory: '/original/cache' };
  const view = new DownloadsView(new Element('section'), { api: { platform: 'android-tv', cacheUsage: async () => usage }, onError: assert.fail });
  view.volumeBridge = { storageVolumes: () => JSON.stringify({ active: 'primary', preferred: 'primary',
    drives: [{ id: 'primary', label: 'Internal storage', writable: true, used: 40, free: 60, total: 100 }] }), selectStorageVolume() {} };
  await view.refreshStorage(false);
  const drive = view.volumeRows.get('primary');
  assert.equal(drive.status.textContent, 'Unavailable');
  assert.equal(drive.meter.hidden, true);
  assert.match(view.volumeNote.textContent, /active cache folder/);
  usage = { ...usage, complete: true, device: { capacityBytes: 100, availableBytes: 60 },
    lastWatchedCleanup: { removedBytes: 1024, removedDownloads: 1 } };
  await view.refreshStorage(false);
  assert.equal(drive.status.textContent, 'In use');
  assert.equal(drive.meter.hidden, false);
  assert.match(view.cacheText.textContent, /removed 1 watched download/);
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

test('finished downloads open Library, where playlist controls never create transfer rows', () => {
  let library = 0;
  const legacy = [];
  const root = new Element('main');
  const page = new DownloadsView(root, { api: {}, onViewLibrary: () => library++, onError: assert.fail });
  page.render([{ id: 'ready', title: 'Downloaded', retention: 'permanent',
    progress: { state: 'complete', downloaded: 500, length: 500 } }]);
  const row = page.rows.get('ready');
  assert.equal(row.library.disabled, false);
  row.library.events.click();
  assert.equal(library, 1);
  const libraryPage = new LibraryView(new Element('main'), { api: {}, onQueuePlay: (item) => legacy.push(item.id) });
  libraryPage.setPlaybackQueue({ items: [{ id: 'old', title: 'Earlier queue item', paused: true },
    { id: 'open', title: 'Playing', playbackOnly: true }] });
  assert.equal(libraryPage.queueList.children.length, 1);
  assert.equal(libraryPage.empty.hidden, true);
  libraryPage.queueList.querySelector('button').events.click();
  assert.deepEqual(legacy, ['old']);
  assert.deepEqual([...page.rows.keys()], ['ready']);
});

test('Library offers both positions without turning an offline choice into a stream', async () => {
  const item = { infoHash: 'a'.repeat(40), fileIndex: 0, title: 'Film', source: 'cached', positionSecs: 900, durationSecs: 2400 };
  const plays = [];
  const view = new LibraryView(new Element('main'), {
    api: { libraryItems: async () => [item], continueHistory: async () => [{ ...item, peerPositionSecs: 15 }],
      offlineItems: async () => [{ ...item, progress: { state: 'complete' } }] },
    onPlay: (file, offline) => plays.push([file.positionSecs, offline]), onError: assert.fail,
  });
  await view.refresh();
  const buttons = view.list.querySelectorAll('button');
  buttons[0].events.click();
  buttons[1].events.click();
  assert.deepEqual(plays, [[900, true], [15, true]]);
});
