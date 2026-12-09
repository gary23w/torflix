// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { JsonStore } from '../src/main/store.js';

test('a blocked replacement keeps the previous file and permits a later save', async (t) => {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'torflix-store-'));
  const file = path.join(directory, 'library.json');
  const temp = file + '.' + process.pid + '.tmp';
  t.after(async () => {
    await fsp.rm(temp, { force: true });
    await fsp.rm(file, { force: true });
    await fsp.rmdir(directory);
  });
  const store = new JsonStore(file, () => ({}));
  const previous = { items: ['saved'] };
  const next = { items: ['new'] };
  await store.save(previous);

  const rename = fsp.rename.bind(fsp);
  let locked = true;
  const replacements = t.mock.method(fsp, 'rename', async (source, destination) => {
    if (locked) throw Object.assign(new Error('File locked'), { code: 'EPERM' });
    return rename(source, destination);
  });
  const errors = t.mock.method(console, 'error', () => {});
  await store.save(next);
  assert.equal(replacements.mock.callCount(), 4);
  assert.equal(errors.mock.callCount(), 1);
  assert.deepEqual(store.loadSync(), previous);
  assert.deepEqual(await fsp.readdir(directory), ['library.json']);

  locked = false;
  await store.save(next);
  assert.deepEqual(store.loadSync(), next);
});
