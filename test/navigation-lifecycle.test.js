// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { Nav } from '../src/renderer/lib/nav.js';
import { startPhoneNavigation } from '../src/renderer/lib/phone-navigation.js';
import { TitleView } from '../src/renderer/views/title.js';
import { Element } from './helpers/renderer-dom.js';

test('opening the same film from another search displays the new copies while loading', async () => {
  const pending = () => new Promise(() => {});
  const api = { titlePage: pending, titleInfo: pending, titleCopies: pending, coolDownTitle: async () => {} };
  const view = new TitleView(new Element('section'), { api, browseTitles: () => [], onError: assert.fail });
  const film = { key: 'movie:fixture:2020', kind: 'movie', title: 'Fixture', year: 2020 };
  for (const id of ['a', 'b']) {
    const torrents = [{ title: 'Fixture', infoHash: id.repeat(40) }];
    await view.show({ ...film }, { torrents });
    assert.deepEqual(view.knownTorrents(), torrents);
    view.hide('search');
  }
});

test('title seeds follow the visit across Back and Forward and expire on index changes', () => {
  const nav = new Nav();
  const entry = { view: 'title', key: 'series', tvmazeId: 7 };
  const first = { torrents: ['a'] };
  const second = { torrents: ['b'] };
  nav.go(entry, first);
  nav.go({ ...entry, tvmazeId: 8 }, second);
  nav.back();
  assert.equal(nav.titleSeed(nav.current), first);
  nav.forward();
  assert.equal(nav.titleSeed(nav.current), second);
  nav.clearTitleSeeds();
  assert.equal(nav.titleSeed(nav.current), null);
  nav.back();
  assert.equal(nav.titleSeed(nav.current), null);
  for (let key = 0; key < 110; key++) nav.go({ view: 'title', key }, { key });
  assert.equal(nav.canForward, false);
  assert.equal(nav.entries.length, 100);
  assert.equal(nav.titleSeed(nav.entries[0]).key, 10);
});

test('initial phone focus measures each candidate once and prefers buttons in stable visual order', (t) => {
  class Control {
    constructor(top, left, input = false) {
      this.rect = { top, left };
      this.input = input;
      this.reads = 0;
    }
    matches(selector) { return this.input && selector.startsWith('input'); }
    closest() { return null; }
    getClientRects() { return [this.rect]; }
    getBoundingClientRect() { this.reads++; return this.rect; }
    focus() { document.activeElement = this; }
    scrollIntoView() {}
  }
  const controls = [new Control(0, 0, true), new Control(15, 5), new Control(5, 9), new Control(5, 1), new Control(5, 1)];
  const body = { querySelectorAll: () => controls };
  globalThis.HTMLElement = Control;
  globalThis.getComputedStyle = () => ({ visibility: 'visible' });
  const previousDocument = globalThis.document;
  globalThis.document = { body, activeElement: body, addEventListener() {}, querySelector: () => null };
  t.after(() => {
    globalThis.document = previousDocument;
    delete globalThis.HTMLElement;
    delete globalThis.getComputedStyle;
  });
  startPhoneNavigation({ nav: new Nav() }).ensureFocus();
  assert.equal(document.activeElement, controls[3]);
  assert.deepEqual(controls.map((item) => item.reads), [1, 1, 1, 1, 1]);
});
