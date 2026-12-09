// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { posterCard, fillCard } from '../src/renderer/views/poster-card.js';
import { toast } from '../src/renderer/lib/toast.js';
import { Element } from './helpers/renderer-dom.js';

test('a poster keeps its image when ratings change and switches to a placeholder when artwork disappears', () => {
  const artworkOrigin = 'https://artwork.example.invalid/';
  const updatedPoster = new URL('second.jpg', artworkOrigin).href;
  const item = { key: 'film', kind: 'movie', title: 'Fixture', meta: { poster: new URL('first.jpg', artworkOrigin).href } };
  const card = posterCard(item, { onOpen() {} });
  const image = card.querySelector('img');
  item.meta.rating = 7;
  fillCard(card, item);
  assert.equal(card.querySelector('img'), image);
  item.meta.poster = updatedPoster;
  fillCard(card, item);
  assert.equal(image.getAttribute('src'), updatedPoster);
  delete item.meta.poster;
  fillCard(card, item);
  assert.equal(card.querySelector('img'), undefined);
  assert.ok(card.querySelector('.poster-text'));
});

test('a toast action runs only once during dismissal', (t) => {
  const host = new Element('div');
  t.mock.method(document, 'getElementById', () => host);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  toast('Saved', { action: 'Undo', onAction: () => { calls++; } });
  const action = host.querySelector('.toast-action');
  action.events.click();
  action.events.click();
  assert.equal(calls, 1);
  t.mock.timers.tick(200);
  assert.equal(host.children.length, 0);
});
