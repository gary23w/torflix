// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { Element } from './helpers/renderer-dom.js';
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

test('Back to file keeps focus through delayed details and a torrent list refresh', async () => {
  let resolveDetails;
  const details = new Promise((resolve) => { resolveDetails = resolve; });
  const page = new FilesView(new Element('div'), { api: {
    torrentDetails: () => details,
    previewFile: async () => ({ kind: 'text', text: 'hello' }),
  } });
  const file = { index: 3, path: 'notes.txt', length: 5, kind: 'text' };
  const torrents = [{ id: 1, name: 'Notes', files: [file], totalLength: 5 }];
  page.setTorrents(torrents);
  page.show(1);
  page.selected = file.index;
  await page.renderPreview();
  const back = () => page.preview.querySelector('button');
  back().focus();
  resolveDetails({ pieceLength: 16 });
  await details;
  assert.equal(document.activeElement, back());
  page.setTorrents(torrents);
  assert.equal(document.activeElement, back());
  back().events.click();
  const refreshed = page.main.querySelector('.file-row');
  assert.equal(document.activeElement, refreshed);
  await page.renderPreview();
  assert.equal(document.activeElement, refreshed);
});
