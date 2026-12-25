// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { BannerArt } from '../src/renderer/lib/banner-art.js';
import './helpers/renderer-dom.js';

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

test('low memory devices request a bounded banner even on a large display', (t) => {
  const prior = Object.getOwnPropertyDescriptor(navigator, 'deviceMemory');
  Object.defineProperty(navigator, 'deviceMemory', { configurable: true, value: 2 });
  t.after(() => {
    if (prior) Object.defineProperty(navigator, 'deviceMemory', prior);
    else delete navigator.deviceMemory;
  });
  const art = new BannerArt('hero-back');
  art.pixels = 7680;
  art.set({ imdbId: 'tt1234567', backdrop: 'wide', backdropWidth: 3840, poster: 'poster' });
  assert.match(art.element.firstChild.getAttribute('src'), /background\/large\//);
  art.element.firstChild.events.error();
  assert.equal(art.element.firstChild.getAttribute('src'), 'poster');
  art.set({ backdrop: 'wide', backdropWidth: 3840, backdropHD: 'hd', poster: 'poster' });
  assert.equal(art.element.firstChild.getAttribute('src'), 'hd');
  art.element.firstChild.events.error();
  assert.equal(art.element.firstChild.getAttribute('src'), 'poster');
});
