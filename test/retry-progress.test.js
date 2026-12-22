// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCommands, invokeCommand } from '../src/main/commands.js';
import { Library, emptyQueue } from '../src/main/library.js';
import { Streams } from '../src/main/streams.js';
import { JsonStore as WebStore } from '../src/web/shims/store.js';

/** Wait at the same point where a forced stop would leave the previous JSON file in place. */
function pauseReplacement(t, file) {
  const reached = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const rename = fsp.rename;
  t.mock.method(fsp, 'rename', async (from, to) => {
    if (to === file) {
      reached.resolve();
      await resume.promise;
    }
    return rename(from, to);
  });
  return { waiting: reached.promise, release: resume.resolve };
}

test('the player report waits for its watch checkpoint to replace the library file', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'torflix-watch-checkpoint-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const library = new Library(dir);
  const infoHash = 'a'.repeat(40);
  library.opened({ infoHash, fileIndex: 0, title: 'Fixture', source: 'magnet:?xt=urn:btih:' + infoHash });
  await library.progress(infoHash, 0, { positionSecs: 40, durationSecs: 120 });
  const streams = new Streams({ library });
  streams.streams.set(1, { infoHash, fileIndex: 0, revision: 1 });
  const commands = createCommands({ library, streams }, {});
  const { waiting, release } = pauseReplacement(t, path.join(dir, 'library.json'));
  let replied = false;
  const report = invokeCommand(commands, 'reportPlayback', [1, { positionSecs: 95, durationSecs: 120 }])
    .then((value) => { replied = true; return value; });
  try {
    await waiting;
    assert.equal(replied, false);
    assert.equal(new Library(dir).resumePosition(infoHash, 0), 40);
  } finally {
    release();
  }
  assert.deepEqual(await report, { ok: true, value: true });
  assert.equal(new Library(dir).resumePosition(infoHash, 0), 95);
});

test('an identical pause retries a failed checkpoint before acknowledging playback', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'torflix-retry-checkpoint-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const library = new Library(dir);
  const infoHash = 'a'.repeat(40);
  library.opened({ infoHash, fileIndex: 0, title: 'Fixture', source: 'magnet:?xt=urn:btih:' + infoHash });
  await library.progress(infoHash, 0, { positionSecs: 40, durationSecs: 120 });
  const streams = new Streams({ library, server: { status: () => null } });
  streams.streams.set(1, { infoHash, fileIndex: 0, revision: 1 });
  const commands = createCommands({ library, streams }, {});
  const pause = () => invokeCommand(commands, 'reportPlayback', [1, { positionSecs: 95, durationSecs: 120, playing: false }]);
  t.mock.method(fsp, 'rename', async () => { throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' }); }, { times: 1 });
  assert.deepEqual(await pause(), { ok: true, value: false });
  assert.equal(new Library(dir).resumePosition(infoHash, 0), 40);
  assert.deepEqual(await pause(), { ok: true, value: true });
  assert.equal(new Library(dir).resumePosition(infoHash, 0), 95);
});

test('web storage quota failures leave a checkpoint eligible for retry', async (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  });
  const data = new Map();
  let full = false;
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    setItem(key, value) {
      if (full) throw new Error('Quota exceeded');
      data.set(key, value);
    },
    getItem: (key) => data.get(key) ?? null,
  } });
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'torflix-web-checkpoint-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const library = new Library(dir);
  library.libraryStore = new WebStore('library.json', () => ({}));
  const infoHash = 'c'.repeat(40);
  library.opened({ infoHash, fileIndex: 0, title: 'Fixture', source: 'magnet:?xt=urn:btih:' + infoHash });
  const pause = () => library.progress(infoHash, 0, { positionSecs: 95, durationSecs: 120, revision: 1 });
  full = true;
  assert.equal(await pause(), false);
  full = false;
  assert.equal(await pause(), true);
  assert.equal(library.libraryStore.loadSync().items[Library.key(infoHash, 0)].positionSecs, 95);
});

test('the queue command waits for the new queue file before replying', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'torflix-queue-checkpoint-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const library = new Library(dir);
  const commands = createCommands({ library }, {});
  const infoHash = 'a'.repeat(40);
  const queue = { ...emptyQueue(), items: [{ id: 'fixture', source: 'magnet:?xt=urn:btih:' + infoHash,
    infoHash, fileIndex: 0, title: 'Fixture', torrentName: null, sizeBytes: null }] };
  const { waiting, release } = pauseReplacement(t, path.join(dir, 'queue.json'));
  let replied = false;
  const save = invokeCommand(commands, 'saveQueue', [queue]).then((value) => { replied = true; return value; });
  try {
    await waiting;
    assert.equal(replied, false);
    assert.deepEqual(new Library(dir).loadQueue(), emptyQueue());
  } finally {
    release();
  }
  const result = await save;
  assert.equal(result.ok, true);
  assert.deepEqual(new Library(dir).loadQueue(), result.value);
});

test('a rejected queue write never reaches the scheduler or the next session', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'torflix-rejected-queue-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const library = new Library(dir);
  const commands = createCommands({ library }, {});
  const infoHash = 'b'.repeat(40);
  const queue = { ...emptyQueue(), items: [{ id: 'fixture', source: 'magnet:?xt=urn:btih:' + infoHash,
    infoHash, fileIndex: 0, title: 'Fixture', torrentName: null, sizeBytes: null }] };
  let published = false;
  library.on('queue-changed', () => { published = true; });
  t.mock.method(fsp, 'rename', async () => { throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' }); });
  const result = await invokeCommand(commands, 'saveQueue', [queue]);
  assert.equal(result.ok, false);
  assert.equal(published, false);
  assert.deepEqual(library.loadQueue(), emptyQueue());
  assert.deepEqual(new Library(dir).loadQueue(), emptyQueue());
});
