// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCommands, invokeCommand } from '../src/main/commands.js';
import { Library, emptyQueue } from '../src/main/library.js';
import { JsonStore as WebStore } from '../src/web/shims/store.js';

for (const platform of ['desktop', 'browser']) {
  test(platform + ' queue write failure preserves the last accepted queue and allows retry', async (t) => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'torflix-queue-write-'));
    t.after(() => fsp.rm(dir, { recursive: true, force: true }));
    const library = new Library(dir);
    let blocked = false;
    if (platform === 'browser') {
      const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
      t.after(() => {
        if (original) Object.defineProperty(globalThis, 'localStorage', original);
        else delete globalThis.localStorage;
      });
      const data = new Map();
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
        getItem: (key) => data.get(key) ?? null,
        setItem(key, value) {
          if (blocked) throw new Error('Quota exceeded');
          data.set(key, value);
        },
      } });
      library.queueStore = new WebStore('queue.json', emptyQueue);
    }
    const commands = createCommands({ library }, {});
    const previous = { ...emptyQueue(), order: 'fastest' };
    assert.equal((await invokeCommand(commands, 'saveQueue', [previous])).ok, true);
    const published = [];
    library.on('queue-changed', (queue) => published.push(queue));
    const file = library.queueStore.file;
    // A regular file cannot be the parent directory for a new queue file.
    if (platform === 'desktop') library.queueStore.file = path.join(file, 'blocked.json');
    blocked = true;
    const result = await invokeCommand(commands, 'saveQueue', [emptyQueue()]);
    assert.equal(result.ok, false);
    assert.deepEqual(published, []);
    assert.deepEqual(library.loadQueue(), previous);
    library.queueStore.file = file;
    assert.deepEqual(library.queueStore.loadSync(), previous);
    blocked = false;
    assert.equal((await invokeCommand(commands, 'saveQueue', [emptyQueue()])).ok, true);
    assert.deepEqual(published, [emptyQueue()]);
    assert.deepEqual(library.queueStore.loadSync(), emptyQueue());
  });
}
