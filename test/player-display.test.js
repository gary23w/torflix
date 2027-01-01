// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { drawPieceMap } from '../src/renderer/lib/player-display.js';
import { Player, savedAudioPreferences } from '../src/renderer/views/player.js';

test('piece maps follow fractional scaling and display changes without redundant resizes', () => {
  const sizes = [], fills = [];
  const ctx = { fillRect: (...args) => fills.push(args), clearRect() {} };
  const canvas = new Proxy({ clientWidth: 200, clientHeight: 8, getContext: () => ctx }, {
    set(target, key, value) {
      sizes.push([key, value]);
      return Reflect.set(target, key, value);
    },
  });
  const stats = { pieceMap: [255, 0], fileLength: 100, positionBytes: 50 };
  for (const scale of [1, 1.25, 2, 2]) drawPieceMap(canvas, stats, true, scale);
  assert.deepEqual(sizes, [
    ['width', 200], ['height', 8], ['width', 250], ['height', 10], ['width', 400], ['height', 16],
  ]);
  assert.deepEqual(fills.at(-1), [198, 0, 4, 16]);
  drawPieceMap(canvas, {}, true, 2);
  assert.deepEqual(fills.at(-1), [0, 0, 400, 16]);
  drawPieceMap({ clientWidth: 0, clientHeight: 0 }, stats);
});

test('invalid and unavailable audio preferences cannot break player startup', () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const prefs = { 'tp.volume': 'NaN', 'tp.muted': '1' };
  try {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (key) => prefs[key] } });
    assert.deepEqual(savedAudioPreferences(), { volume: 1, muted: true });
    prefs['tp.volume'] = '0';
    assert.equal(savedAudioPreferences().volume, 0);
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new Error('blocked'); } });
    assert.deepEqual(savedAudioPreferences(), { volume: 1, muted: false });
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  }
});

test('metadata probes audio only for the current stream and skips an unloaded player', () => {
  const probes = [];
  const player = Object.assign(Object.create(Player.prototype), {
    video: { duration: 20 }, seek: { el: { setAttribute() {} } }, pendingStart: null,
    setupAudio(info) { probes.push(info.streamId); this.audioInfo = {}; },
    report() {}, renderControls() {},
  });
  player.onMeta();
  player.info = { streamId: 3 };
  player.onMeta();
  player.onMeta();
  assert.deepEqual(probes, [3]);
});

test('silent playback hint waits for playback progress and appears only once', () => {
  const video = { currentTime: 2, webkitAudioDecodedByteCount: 0 };
  let hints = 0;
  const player = Object.assign(Object.create(Player.prototype), {
    video, silentCheckPending: true, showNotice() { hints++; },
  });
  player.onTime();
  video.currentTime = 6;
  for (const state of ['paused', 'seeking', 'ended', 'error']) {
    video[state] = true;
    player.onTime();
    video[state] = false;
  }
  assert.equal(hints, 0);
  player.onTime();
  player.onTime();
  assert.equal(hints, 1);
});
