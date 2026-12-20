// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { SettingsView } from '../src/renderer/views/settings.js';

test('typing in Settings before the first response keeps the query', (t) => {
  class Element {
    children = [];
    classList = { add() {}, contains: () => false };
    addEventListener(name, fn) { this[name] = fn; }
    append(child) { this.children.push(child); }
    setAttribute() {}
    querySelector() { return null; }
    querySelectorAll() { return []; }
  }
  globalThis.Node = Element;
  globalThis.document = { createElement: () => new Element(), createTextNode: () => new Element(), documentElement: new Element() };
  t.after(() => { delete globalThis.Node; delete globalThis.document; });
  const page = new SettingsView(new Element(), { api: {} });
  page.search.value = 'volume';
  page.search.input();
  assert.equal(page.search.value, 'volume');
});
