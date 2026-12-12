// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import * as Q from '../src/renderer/lib/queue.js';

const source = readFileSync(new URL('../src/renderer/app.js', import.meta.url), 'utf8');
const opening = source.match(/^async function playItem\([\s\S]*?^\}/m)[0];
const noop = () => {};
const infoHash = 'a'.repeat(40);
const item = (fileIndex) => Q.makeItem({ source: 'pack', title: 'Episode', fileIndex, infoHash });

async function play(startStream) {
  const saved = [item(1), item(2)];
  const state = { queue: { items: saved } };
  const cursor = item(null);
  const errors = [];
  const playItem = runInNewContext(`(${opening})`, {
    Q, state, api: { startStream, platform: 'web' }, performance, console, playSeq: 0, bridgePrompt: null,
    native: false, stage: { classList: { remove: noop } }, nav: { go: noop }, player: { load: noop },
    setTimeout, clearTimeout, NO_DATA_MS: 20000, markBusy: noop, showLoadingStage: noop, updateRail: noop,
    refreshTorrents: noop, replace: noop, showPlayerDiscussion: noop, saveQueue: (q) => { state.queue = q; },
    showIdleStage: (message) => errors.push(message), onError: (e) => errors.push(e.message),
  });
  const result = await playItem(cursor, Q.queueForPlayback(state.queue, cursor));
  return { state, result, saved, errors };
}

test('a rejected stream leaves the loading stage and displays the actual error', async () => {
  const { result, errors } = await play(async () => { throw new Error('No video'); });
  assert.equal(result.state, 'failed');
  assert.deepEqual(errors, ['No video', 'No video']);
});

test('opening a pack keeps the matching saved episode and the next playlist item', async () => {
  const { state, saved, result } = await play(async () => ({ infoHash, streamId: 1, fileIndex: 1 }));
  assert.equal(result.state, 'opened');
  assert.deepEqual(state.queue.items.map((row) => row.id), saved.map((row) => row.id));
  assert.equal(state.playing.itemId, saved[0].id);
  assert.equal(state.queue.current, saved[0].id);
});
