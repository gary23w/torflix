// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { posterCard, fillCard } from '../src/renderer/views/poster-card.js';
import { toast } from '../src/renderer/lib/toast.js';
import { BannerArt } from '../src/renderer/lib/banner-art.js';
import { Element } from './helpers/renderer-dom.js';

test('banner artwork follows the measured display size and falls back to the title poster', (t) => {
  let resize;
  let options;
  globalThis.ResizeObserver = class {
    constructor(callback) { resize = callback; }
    observe(_element, value) { options = value; }
  };
  globalThis.ResizeObserverEntry = class {
    get devicePixelContentBoxSize() { return []; }
  };
  t.after(() => {
    delete globalThis.ResizeObserver;
    delete globalThis.ResizeObserverEntry;
  });
  const art = new BannerArt('hero-back');
  const poster = 'https://upload.wikimedia.org/fixture.jpg';
  art.set({ imdbId: 'tt1234567', image: poster });
  assert.deepEqual(options, { box: 'device-pixel-content-box' });
  assert.equal(art.element.firstChild, undefined, 'artwork waits until the banner is visible');
  const measure = (width) => resize([{ devicePixelContentBoxSize: [{ inlineSize: width, blockSize: 200 }] }]);
  const source = () => art.element.firstChild?.getAttribute('src');
  const base = 'https://images.metahub.space/background/';
  measure(480);
  assert.equal(source(), base + 'small/tt1234567/img');
  measure(1100);
  assert.equal(source(), base + 'medium/tt1234567/img');
  measure(1920);
  assert.equal(source(), base + 'large/tt1234567/img');
  const previousImage = art.element.firstChild;
  measure(3840);
  assert.equal(source(), base + 'original/tt1234567/img');
  const original = art.element.firstChild;
  measure(7680);
  assert.equal(art.element.firstChild, original, 'displays above 1080p can share the original request');
  previousImage.events.error();
  assert.equal(art.element.firstChild, original, 'a superseded request does not change the current banner');
  original.events.error();
  assert.equal(source(), base + 'large/tt1234567/img');
  art.element.firstChild.events.error();
  assert.equal(source(), poster);
  assert.equal(art.element.classList.contains('poster-only'), true);
  art.retry();
  assert.equal(source(), base + 'original/tt1234567/img', 'an explicit refresh retries the same artwork');
  measure(0);
  assert.equal(source(), undefined, 'hidden banners release the active image');
  art.set({ ids: { imdb: 'tt7654321' }, image: poster });
  assert.equal(source(), undefined);
  measure(1920);
  assert.equal(source(), base + 'large/tt7654321/img');
});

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
