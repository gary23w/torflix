// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { Player } from '../src/renderer/views/player.js';
import * as Q from '../src/renderer/lib/queue.js';
import { Element } from './helpers/renderer-dom.js';

test('the player shows a download ETA only while saving the playing file for offline use', () => {
  const statusEl = new Element('div');
  const stats = { peersLive: 2, fileDownloaded: 1000, fileLength: 10_000 };
  const player = { statusEl, stats, video: { paused: false }, downRate: 2000, bufferedSecs: () => 12 };
  const text = () => statusEl.children.flatMap((span) => span.children.map((child) => child.textContent)).join(' ');
  Player.prototype.renderStatus.call(player);
  assert.match(text(), /12s ahead/);
  assert.doesNotMatch(text(), /Offline download|ETA/);
  stats.downloadingForOffline = true;
  Player.prototype.renderStatus.call(player);
  assert.match(text(), /Offline download 10%/);
  assert.match(text(), /ETA/);
  stats.offlineOnly = true;
  Player.prototype.renderStatus.call(player);
  assert.equal(text(), 'Playing offline');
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

test('a DLNA takeover clears the local player without waiting for another video', () => {
  const source = readFileSync(new URL('../src/renderer/app.js', import.meta.url), 'utf8');
  const handler = source.slice(source.indexOf("api.on('stream-stopped'"), source.indexOf('// Sharing to TVs started'));
  const state = { playing: { info: { streamId: 7 } }, opening: 'The last local title' };
  let unloaded = false;
  let message;
  const context = {
    api: { on: (_event, fn) => fn({ streamId: 7, reason: 'externalPlayback' }) },
    state, player: { unload: () => { unloaded = true; } }, updateRail() {},
    showLoadingStage: assert.fail,
    showIdleStage: (text) => { message = text; },
  };
  runInNewContext(handler, context);
  assert.equal(state.playing, null);
  assert.equal(unloaded, true);
  assert.match(message, /device on your network/);
});

test('a failed offline play leaves the previous video and its stage attached', async () => {
  const source = readFileSync(new URL('../src/renderer/app.js', import.meta.url), 'utf8');
  const play = source.slice(source.indexOf('async function playItem('), source.indexOf('/** A release name short enough'));
  const original = { info: { streamId: 7 }, itemId: 'first' };
  const state = { playing: original, queue: { items: [] } };
  const errors = [];
  const result = await runInNewContext(play + '; playItem(item, state.queue, { start: { offlineOnly: true } });', {
    state, item: { title: 'Second', source: 'fixture' }, performance, native: false, bridgePrompt: null,
    copyRun: {}, playSeq: 0, setTimeout, clearTimeout, NO_DATA_MS: 20000,
    markBusy() {}, stage: { classList: { remove: () => assert.fail('existing stage was replaced') } },
    nav: { go: () => assert.fail('failed offline open navigated') },
    api: { startStream: async () => { throw new Error('Offline file is unavailable'); } },
    onError: (error) => errors.push(error.message), showIdleStage: () => assert.fail('existing player was cleared'),
  });
  assert.equal(state.playing, original);
  assert.equal(result.state, 'failed');
  assert.deepEqual(errors, ['Offline file is unavailable']);
});

test('opening follows the replacement copy, while a new Play supersedes both attempts', async () => {
  const source = readFileSync(new URL('../src/renderer/app.js', import.meta.url), 'utf8');
  const play = source.slice(source.indexOf('async function playItem('), source.indexOf('/** A release name short enough'));
  for (const supersede of [false, true]) {
    const timers = [];
    const alternate = Promise.withResolvers();
    const loaded = [];
    const state = { playing: null, queue: { items: [] } };
    const info = (id) => ({ infoHash: id.repeat(40), streamId: id, fileIndex: 0 });
    const item = (id) => ({ id, source: id, title: id });
    const context = runInNewContext(play + `
      function begin(item, options) { return playItem(item, Q.queueForPlayback(state.queue, item), options); }
      function switchCopy() { return begin(next, { switching: true }); }
      ({ opening: begin(first), playItem: begin });
    `, {
      state, first: item('a'), next: item('b'), performance, native: false, bridgePrompt: null, Q,
      currentView: 'player', copyRun: {}, playSeq: 0, NO_DATA_MS: 20000,
      setTimeout: (fn) => timers.push(fn), clearTimeout() {},
      api: { startStream: ({ source }) => source === 'a' ? new Promise(() => {}) : source === 'b' ? alternate.promise : Promise.resolve(info('c')) },
      player: { load: (item) => loaded.push(item.streamId) },
      stage: { classList: { remove() {} } }, nav: { go() {} }, console: { info() {} },
      markBusy() {}, showLoadingStage() {}, showPlayerDiscussion() {}, replace() {}, updateRail() {}, refreshTorrents() {},
      saveQueue: (queue) => { state.queue = queue; },
      onError: assert.fail, showIdleStage: assert.fail,
    });
    timers[0]();
    if (supersede) assert.equal((await context.playItem(item('c'))).state, 'opened');
    alternate.resolve(info('b'));
    assert.equal((await context.opening).state, supersede ? 'superseded' : 'opened');
    assert.deepEqual(loaded, [supersede ? 'c' : 'b']);
  }
});

test('verified offline playback prepares the native player before opening a different or resumed stream', async () => {
  const source = readFileSync(new URL('../src/renderer/app.js', import.meta.url), 'utf8');
  const play = source.slice(source.indexOf('async function playItem('), source.indexOf('/** A release name short enough'));
  for (const streamId of [7, 8]) {
    const opening = Promise.withResolvers();
    const events = [];
    const hash = 'b'.repeat(40);
    const info = { streamId, infoHash: hash, fileName: 'Fixture.mkv', url: 'http://127.0.0.1/fixture' };
    const old = { ...info, streamId: 7 };
    const state = { playing: { info: old, itemId: 'previous' }, queue: { items: [] } };
    const player = Object.assign(Object.create(Player.prototype), {
      info: old, nativePosition: 12,
      native: {
        prepare: (data) => events.push(['prepare', JSON.parse(data).playId]),
        play: (data) => events.push(['play', JSON.parse(data).streamId]),
      },
      settings: () => ({ playback: { defaultSpeed: 1 } }),
      nativeSubtitles: () => [], renderCenter() {},
      load(next, sequence) {
        this.info = next;
        assert.equal(this.playNative(next, 0, sequence), true);
      },
    });
    const outcome = runInNewContext(play + '; playItem(item, state.queue, { start: { offlineOnly: true } });', {
      state, item: { id: 'next', title: 'Fixture', source: 'fixture' }, performance, native: true, bridgePrompt: null, player,
      copyRun: {}, playSeq: 0, setTimeout, clearTimeout, NO_DATA_MS: 20000, Q,
      markBusy() {}, stage: { classList: { remove() {} } }, nav: { go() {} }, replace() {},
      api: { startStream: () => opening.promise },
      updateRail() {}, refreshTorrents() {}, showPlayerDiscussion() {}, console: { info() {} },
      onError: assert.fail, showIdleStage: assert.fail,
    });
    assert.deepEqual(events, [], 'verification precedes the native player launch');
    opening.resolve(info);
    assert.equal((await outcome).state, 'opened');
    assert.deepEqual(events, [['prepare', 1], ['play', streamId]]);
  }
});

test('Next rechecks offline episodes that finish or are removed during playback', async () => {
  const source = readFileSync(new URL('../src/renderer/app.js', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const start = source.indexOf('function seriesNext(');
  const fn = source.slice(start, source.indexOf('\n}\n', start) + 2);
  const episode = { season: 1, number: 2 };
  let ready = null;
  const next = runInNewContext(fn + '\nseriesNext', {
    nextInSeries: async () => ready, api: {}, titleView: {},
  });
  const playing = { info: {} };
  const first = next(playing);
  assert.equal(next(playing), first, 'a pending lookup is shared');
  assert.equal(await first, null);
  ready = episode;
  assert.equal(await next(playing), episode);
  ready = null;
  assert.equal(await next(playing), null);
});
