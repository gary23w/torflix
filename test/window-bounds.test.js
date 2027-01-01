// SPDX-License-Identifier: MIT OR Apache-2.0

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { fitWindow, watchWindowDisplay, windowSize } from '../src/main/window-bounds.js';

const primary = { x: 0, y: 0, width: 1920, height: 1040 };
const scaled = { x: -960, y: 24, width: 960, height: 516 };

test('window defaults fit the scaled work area and keep normal desktop sizes', () => {
  assert.deepEqual(windowSize(primary), { width: 1280, height: 800, minWidth: 960, minHeight: 600 });
  assert.deepEqual(windowSize(scaled), { width: 960, height: 516, minWidth: 960, minHeight: 516 });
  assert.deepEqual(fitWindow({ x: -1000, y: 30, width: 1280, height: 800 }, scaled), scaled);
  const placed = { x: 140, y: 96, width: 1200, height: 850 };
  assert.deepEqual(fitWindow(placed, primary), placed);
});

test('display changes respect fullscreen, restore minimums and detach on close', () => {
  let workArea = primary;
  let bounds = { x: 140, y: 96, width: 1200, height: 850 };
  let minimum;
  let fullscreen = false;
  const screen = Object.assign(new EventEmitter(), {
    getDisplayMatching: (rect) => {
      assert.deepEqual(rect, bounds);
      return { workArea, scaleFactor: 2 };
    },
  });
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, isMaximized: () => false, isMinimized: () => false,
    isFullScreen: () => fullscreen,
    getBounds: () => bounds,
    setMinimumSize: (...size) => { minimum = size; },
    setBounds: (next) => { bounds = next; },
  });
  watchWindowDisplay(win, screen);
  bounds.x = -35;
  screen.emit('display-metrics-changed');
  assert.equal(bounds.x, -35);
  fullscreen = true;
  workArea = scaled;
  screen.emit('display-metrics-changed');
  assert.deepEqual(minimum, [960, 600]);
  fullscreen = false;
  win.emit('leave-full-screen');
  assert.deepEqual(minimum, [960, 516]);
  assert.deepEqual(bounds, scaled);
  workArea = primary;
  screen.emit('display-removed');
  assert.deepEqual(minimum, [960, 600]);
  assert.deepEqual(bounds, { x: 0, y: 24, width: 960, height: 600 });
  fullscreen = true;
  bounds = { x: 100, y: -700, width: 1100, height: 800 };
  screen.emit('display-removed');
  assert.equal(bounds.y, -700);
  fullscreen = false;
  win.emit('leave-full-screen');
  assert.equal(bounds.y, 0);
  win.emit('move');
  win.emit('closed');
  assert.equal(screen.listenerCount('display-metrics-changed'), 0);
  assert.equal(screen.listenerCount('display-removed'), 0);
});
