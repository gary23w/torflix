// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { pickNext, isAndroid, startTv } from '../src/renderer/lib/tv.js';
import { Nav } from '../src/renderer/lib/nav.js';
import { Player } from '../src/renderer/views/player.js';
import { cuesToSrt } from '../src/renderer/lib/subtitles.js';
import { toWire } from '../src/android/bridge.js';

const box = (left, top, w = 100, hgt = 60) => ({ left, top, right: left + w, bottom: top + hgt });
const cand = (name, rect) => ({ rect, item: name });

test('the remote moves to the next control straight ahead', () => {
  // A row of posters, a second row below, the rail on the left.
  const row1 = [cand('a1', box(100, 100)), cand('a2', box(220, 100)), cand('a3', box(340, 100))];
  const row2 = [cand('b1', box(100, 200)), cand('b2', box(220, 200)), cand('b3', box(340, 200))];
  const rail = [cand('r1', box(0, 100, 60, 40)), cand('r2', box(0, 160, 60, 40)), cand('r3', box(0, 220, 60, 40))];
  const all = [...row1, ...row2, ...rail];
  const from = box(220, 100);
  assert.equal(pickNext(from, all, 'right'), 'a3');
  assert.equal(pickNext(from, all, 'left'), 'a1');
  assert.equal(pickNext(from, all, 'down'), 'b2');
  assert.equal(pickNext(from, all, 'up'), null);
  // From the first poster, left goes to the rail button beside it, not the one nearest a corner.
  assert.equal(pickNext(box(100, 100), all, 'left'), 'r1');
  // Down the rail stays in the rail.
  assert.equal(pickNext(box(0, 100, 60, 40), all, 'down'), 'r2');
});

test('a control in line wins over a nearer one off to the side', () => {
  const from = box(100, 100);
  const inLine = cand('far-below', box(100, 400));
  const aside = cand('near-diagonal', box(260, 180));
  assert.equal(pickNext(from, [inLine, aside], 'down'), 'far-below');
});

test('the Android bridge keeps its platform identifier on TVs and touch devices', () => {
  assert.equal(isAndroid({ platform: 'android-tv' }), true);
  assert.equal(isAndroid({}), false);
  assert.equal(isAndroid(undefined), false);
});

test('the TV routes a vertical wheel to the hovered row and releases it at either edge', (t) => {
  let listener;
  class Target {
    closest(selector) { return selector === '.view' ? page : row; }
  }
  let top = 0;
  const page = {
    clientHeight: 120,
    get scrollTop() { return top; },
    set scrollTop(value) { top = Math.max(0, Math.min(1000, value)); },
  };
  let left = 0;
  const row = {
    clientWidth: 80, scrollWidth: 240,
    get scrollLeft() { return left; },
    set scrollLeft(value) { left = Math.max(0, Math.min(160, value)); },
  };
  const globals = {
    Element: Target,
    WheelEvent: { DOM_DELTA_LINE: 1, DOM_DELTA_PAGE: 2 },
    getComputedStyle: () => ({ fontSize: '20px' }),
    document: { documentElement: { classList: { add() {} } }, addEventListener(type, handler, options) {
      if (type === 'wheel') { listener = handler; assert.equal(options.passive, false); }
    } },
    window: { addEventListener() {} },
  };
  Object.assign(globalThis, globals);
  t.after(() => { for (const key of Object.keys(globals)) delete globalThis[key]; });
  startTv({ api: { on() {} }, nav: new Nav() });
  const wheel = (deltaY, props = {}) => {
    let captured = false;
    listener({ target: new Target(), cancelable: true, deltaY, deltaX: 0, deltaMode: 0,
      preventDefault() { captured = true; }, ...props });
    return [captured, left];
  };
  assert.deepEqual(wheel(-8), [false, 0]);
  assert.deepEqual(wheel(12), [true, 12]);
  assert.deepEqual(wheel(2, { deltaMode: 1 }), [true, 52]);
  assert.deepEqual(wheel(2, { deltaMode: 2 }), [true, 160]);
  assert.deepEqual(wheel(1, { deltaMode: 2 }), [true, 160]);
  assert.equal(top, 120);
  assert.deepEqual(wheel(-12, { deltaX: -20 }), [false, 160]);
  assert.deepEqual(wheel(-12, { ctrlKey: true }), [false, 160]);
  assert.deepEqual(wheel(-12, { cancelable: false }), [false, 160]);
  assert.deepEqual(wheel(-12, { target: { closest: () => null } }), [false, 160]);
  assert.deepEqual(wheel(-12), [true, 148]);
  assert.equal(top, 120);
  assert.deepEqual(wheel(-500), [true, 0]);
  assert.deepEqual(wheel(-20), [true, 0]);
  assert.equal(top, 100);
});

test('touch Android keeps native Back without enabling TV focus handling', (t) => {
  const globals = {
    document: {
      documentElement: { classList: { add: () => assert.fail('TV styling was enabled') } },
      addEventListener() {},
      activeElement: null,
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    window: { addEventListener: () => assert.fail('TV keyboard handling was enabled') },
    HTMLElement: class {},
  };
  Object.assign(globalThis, globals);
  t.after(() => {
    for (const key of Object.keys(globals)) delete globalThis[key];
  });
  const nav = new Nav({ view: 'browse' });
  let back;
  startTv({
    api: { on: (event, listener) => { if (event === 'tv-back') back = listener; } },
    nav,
    exit: assert.fail,
    tvLayout: false,
  });
  nav.go({ view: 'downloads' });
  back();
  assert.equal(nav.current.view, 'browse');
});

test('a visit to another page clears the TV root Back confirmation', (t) => {
  const classList = { add() {} };
  const globals = {
    document: {
      documentElement: { classList },
      body: { classList },
      addEventListener() {},
      activeElement: null,
      querySelectorAll: () => [],
      querySelector: () => null,
      getElementById: () => null,
    },
    window: { addEventListener() {} },
    HTMLElement: class {},
  };
  Object.assign(globalThis, globals);
  t.after(() => {
    for (const key of Object.keys(globals)) delete globalThis[key];
  });
  let now = 100_000;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', () => 0);
  const nav = new Nav({ view: 'browse' });
  let back;
  let exits = 0;
  startTv({
    api: { on: (event, listener) => { if (event === 'tv-back') back = listener; } },
    nav,
    exit: () => { exits += 1; },
  });

  back();
  nav.go({ view: 'title', key: 'example' });
  now += 500;
  back();
  assert.equal(nav.current.view, 'browse');
  now += 300;
  back();
  assert.equal(exits, 0);
  now += 300;
  back();
  assert.equal(exits, 1);
});

test('a TV no-data warning leaves the player open unless the app switches copies', () => {
  const info = { streamId: 3 };
  const notices = [];
  let leaves = 0;
  const player = {
    info,
    nativeOpen: true,
    nativeEnded: false,
    noDataReported: false,
    onNoData: (value) => notices.push(value),
    onLeave: () => { leaves += 1; },
    renderCenter() {},
  };
  const emit = (type) => Player.prototype.handleNative.call(player, { type, streamId: 3 });

  emit('nodata');
  emit('nodata');
  assert.deepEqual(notices, [info]);
  assert.equal(player.nativeOpen, true);
  assert.equal(leaves, 0);

  emit('closed');
  assert.equal(player.nativeOpen, false);
  assert.equal(leaves, 1);

  // Replacing the native item sends a final close for the previous stream.
  player.nativeOpen = true;
  player.pendingPlayId = 9;
  Player.prototype.handleNative.call(player, { type: 'closed', streamId: 3, playId: 8 });
  assert.equal(leaves, 1);
  assert.equal(player.pendingPlayId, 9);
});

test('cues become an SRT file the TV player reads, with markup escaped', () => {
  const srt = cuesToSrt([
    { startMs: 1000, endMs: 2500, text: 'Hello <there> & you' },
    { startMs: 3_723_004, endMs: 3_725_000, text: 'Two\nlines' },
  ]);
  assert.equal(srt, '1\n00:00:01,000 --> 00:00:02,500\nHello &lt;there&gt; &amp; you\n\n2\n01:02:03,004 --> 01:02:05,000\nTwo\nlines\n');
});

test('the TV replays a finished stream from zero and resumes an unfinished one in place', () => {
  const starts = [];
  const player = Object.assign(Object.create(Player.prototype), {
    info: { streamId: 3 }, nativeOpen: true, nativeEnded: false, nextResumeId: -1,
    native: { play: (spec) => starts.push(JSON.parse(spec).resumePositionSecs) },
    nativeSubtitles: () => [], settings: () => ({ playback: {} }), onEnded() {}, renderCenter() {},
  });
  const emit = (type, positionSecs) => player.handleNative({ type, streamId: 3, positionSecs, durationSecs: 120 });
  emit('ended', 120);
  emit('closed', 120);
  assert.equal(player.resumeNative(), true);
  emit('closed', 43);
  assert.equal(player.resumeNative(), true);
  assert.deepEqual(starts, [0, 43]);
});

test('a prepared Play of the current TV stream accepts either order of its ready and closed events', () => {
  for (const closeFirst of [true, false]) {
    const sent = [];
    const player = Object.assign(Object.create(Player.prototype), {
      info: { streamId: 3 }, nativeOpen: true, nativeEnded: false, nativePlayId: 8, nativePosition: 40,
      native: { prepare() {}, play: (value) => sent.push(JSON.parse(value)) },
      nativeSubtitles: () => [], settings: () => ({ playback: {} }), renderCenter() {},
      onLeave: assert.fail, onEnded: assert.fail, onError: assert.fail,
    });
    const oldEvent = (type) => player.handleNative({ type, streamId: 3, playId: 8, positionSecs: 42 });
    player.prepareNative(9, 'Fixture');
    if (closeFirst) oldEvent('closed');
    assert.equal(player.resumeNative(9), true);
    if (!closeFirst) oldEvent('closed');
    for (const type of ['ended', 'error', 'nodata', 'closed']) oldEvent(type);
    assert.deepEqual(sent.map(({ playId, resumePositionSecs, resumeCurrent }) => [playId, resumePositionSecs, resumeCurrent]),
      [[9, closeFirst ? 42 : 40, true]]);
    assert.equal(player.nativeOpen, true);
    assert.equal(player.nativePlayId, 9);
    assert.equal(player.pendingPlayId, null);
    assert.equal(player.resumeNative(9), false);
  }
});

test('dismissed, failed and superseded TV preparations cannot reopen or close a later visit', () => {
  let leaves = 0;
  const cancelled = [];
  const started = [];
  const player = Object.assign(Object.create(Player.prototype), {
    info: { streamId: 3 }, nativeOpen: false, nativePosition: 12, nextResumeId: -1,
    native: { prepare() {}, cancel: (id) => cancelled.push(id), play: (value) => started.push(JSON.parse(value).playId) },
    nativeSubtitles: () => [], settings: () => ({ playback: {} }), renderCenter() {}, onLeave: () => leaves++,
  });
  player.prepareNative(4, 'Fixture');
  player.handleNative({ type: 'closed', streamId: -1, playId: 4 });
  assert.equal(player.resumeNative(4), false);
  player.prepareNative(5, 'Fixture');
  player.prepareNative(6, 'Fixture');
  player.cancelNative(5);
  assert.equal(player.resumeNative(5), false);
  player.cancelNative(6);
  player.handleNative({ type: 'closed', streamId: -1, playId: 6 });
  assert.equal(player.resumeNative(6), false);
  assert.equal(player.resumeNative(), true);
  player.handleNative({ type: 'closed', streamId: 3, playId: -1 });
  assert.equal(player.resumeNative(), true);
  player.handleNative({ type: 'closed', streamId: 3, playId: -1 });
  assert.deepEqual(cancelled, [6]);
  assert.deepEqual(started, [-1, -2]);
  assert.equal(leaves, 2);
  assert.equal(player.nativeOpen, true);
});

/** Runs the page's bridge shim in a sandbox with a stand-in backend. */
function loadShim({ answer, native = null }) {
  const calls = [];
  const sources = [];
  const sandbox = {
    Uint8Array,
    btoa,
    atob,
    JSON,
    console,
    fetch: async (url, opts) => {
      calls.push({ url, body: JSON.parse(opts.body), headers: opts.headers });
      const a = answer(url);
      return { ok: a.status === undefined, status: a.status ?? 200, json: async () => a };
    },
    EventSource: class {
      constructor(url) {
        this.url = url;
        sources.push(this);
      }
    },
  };
  if (native) sandbox.tpNative = native;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(new URL('../src/android/tp-shim.js', import.meta.url), 'utf8'), sandbox);
  return { tp: sandbox.tp, calls, sources, sandbox };
}

test('the shim sends commands to the bridge in its wire format, bytes included', async () => {
  const { tp, calls } = loadShim({ answer: () => ({ ok: true, value: { cues: [], raw: { $bytes: 'AQI=' } } }) });
  const value = await tp.parseSubtitles(new Uint8Array([1, 2]), 'x.srt');
  assert.equal(calls[0].url, '/rpc/parseSubtitles');
  assert.equal(calls[0].headers['Content-Type'], 'application/json');
  assert.deepEqual(calls[0].body, toWire([new Uint8Array([1, 2]), 'x.srt']));
  assert.ok(value.raw instanceof Uint8Array);
  assert.deepEqual([...value.raw], [1, 2]);
  assert.equal(tp.platform, 'android-tv');
  assert.ok(Object.isFrozen(tp));
});

test('a failed command throws with the kind and field errors the page relies on', async () => {
  const fieldErrors = [{ field: 'playback.defaultSpeed', message: 'Choose a speed between 0.5× and 3×.' }];
  const { tp } = loadShim({ answer: (url) => (url.endsWith('updateSettings') ? { ok: false, error: { kind: 'invalidSettings', message: 'Bad', fieldErrors } } : { status: 403 }) });
  await assert.rejects(tp.updateSettings({}), (err) => err.kind === 'invalidSettings' && err.fieldErrors[0].field === 'playback.defaultSpeed');
  await assert.rejects(tp.listTorrents(), (err) => err.kind === 'bridge');
});

test('events from the backend and from the app reach subscribers, bytes revived', () => {
  const { tp, sources, sandbox } = loadShim({ answer: () => ({ ok: true, value: null }) });
  assert.equal(sources[0].url, '/events');
  const got = [];
  const off = tp.on('open-torrent', (p) => got.push(p));
  tp.on('tv-back', (p) => got.push(['back', p]));
  tp.on('native-player', (p) => got.push(p));
  sources[0].onmessage({ data: JSON.stringify({ name: 'open-torrent', payload: { kind: 'file', value: { $bytes: 'AQI=' } } }) });
  assert.ok(got[0].value instanceof Uint8Array);
  sandbox.__tpNativeEmit('tv-back', 'null');
  sandbox.__tpNativeEmit('native-player', JSON.stringify({ type: 'ended', streamId: 3 }));
  assert.deepEqual(got.slice(1), [['back', null], { type: 'ended', streamId: 3 }]);
  off();
  sources[0].onmessage({ data: JSON.stringify({ name: 'open-torrent', payload: { kind: 'magnet', value: 'magnet:?' } }) });
  assert.equal(got.length, 3);
});

test('links open through the app on the TV, and only http(s) ones', async () => {
  const opened = [];
  const { tp, calls } = loadShim({ answer: () => ({ ok: true, value: true }), native: { openLink: (u) => opened.push(u) } });
  assert.equal(await tp.openLink('https://example.org/x'), true);
  await assert.rejects(tp.openLink('file:///etc/passwd'), (err) => err.kind === 'invalid');
  assert.deepEqual(opened, ['https://example.org/x']);
  assert.equal(calls.length, 0);
});
