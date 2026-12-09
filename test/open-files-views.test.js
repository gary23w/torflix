// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate as settle } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { OpenView } from '../src/renderer/views/open.js';
import { FilesView } from '../src/renderer/views/files.js';
import { Nav } from '../src/renderer/lib/nav.js';
import { isPlayable } from '../src/shared/files.js';
import { Element } from './helpers/renderer-dom.js';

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
