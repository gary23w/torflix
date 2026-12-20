// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { FilesView } from '../src/renderer/views/files.js';

test('returning from a preview finds the refreshed file row or the first remaining file', () => {
  let focused;
  const row = (name) => ({ focus() { focused = name; } });
  const rows = new Map([['.file-row', row('first')], ['[data-file-index="3"]', row('original')]]);
  const page = { main: { querySelector: (selector) => rows.get(selector) } };
  rows.set('[data-file-index="3"]', row('refreshed'));
  FilesView.prototype.returnToFile.call(page, 3);
  assert.equal(focused, 'refreshed');
  rows.delete('[data-file-index="3"]');
  FilesView.prototype.returnToFile.call(page, 3);
  assert.equal(focused, 'first');
});
