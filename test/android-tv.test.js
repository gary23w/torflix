// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { pickNext, isTv } from '../src/renderer/lib/tv.js';
import { cuesToSrt } from '../src/renderer/lib/subtitles.js';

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

test('only Android TV turns on remote control', () => {
  assert.equal(isTv({ platform: 'android-tv' }), true);
  assert.equal(isTv({}), false);
  assert.equal(isTv(undefined), false);
});

test('cues become an SRT file the TV player reads, with markup escaped', () => {
  const srt = cuesToSrt([
    { startMs: 1000, endMs: 2500, text: 'Hello <there> & you' },
    { startMs: 3_723_004, endMs: 3_725_000, text: 'Two\nlines' },
  ]);
  assert.equal(srt, '1\n00:00:01,000 --> 00:00:02,500\nHello &lt;there&gt; &amp; you\n\n2\n01:02:03,004 --> 01:02:05,000\nTwo\nlines\n');
});
