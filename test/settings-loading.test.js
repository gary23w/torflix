// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { SettingsView } from '../src/renderer/views/settings.js';

function createPage(t) {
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
  return new SettingsView(new Element(), { api: {} });
}

test('typing in Settings before the first response keeps the query', (t) => {
  const page = createPage(t);
  page.search.value = 'volume';
  page.search.input();
  assert.equal(page.search.value, 'volume');
});

test('standalone help text keeps the related settings visible', (t) => {
  const page = createPage(t);
  const row = { textContent: 'Show posters', classList: { toggle() {} } };
  const section = {
    querySelector: () => ({ textContent: 'Browse' }),
    querySelectorAll: (selector) => selector === '.field' ? [row] : [{ textContent: 'Information comes from Wikidata' }],
  };
  page.view = {};
  page.sections.children = [section];
  page.search.value = 'wikidata';
  page.search.input();
  assert.equal(section.hidden, false);
  assert.equal(row.hidden, false);
  assert.equal(page.matches.textContent, '1 match');
  page.search.value = 'unrelated';
  page.search.input();
  assert.equal(section.hidden, true);
});
