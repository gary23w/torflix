// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { SettingsView } from '../src/renderer/views/settings.js';
import { Element } from './helpers/renderer-dom.js';

function fixture() {
  const root = new Element('main');
  const section = new Element('section');
  section.classList.add('settings-section');
  root.append(section);
  const view = Object.assign(Object.create(SettingsView.prototype), {
    root, searchStatus: {}, searchIndex: 0, searchNext: {}, searchPrevious: {},
  });
  return { section, view };
}

test('Settings search finds standalone help without duplicating labels inside fields', () => {
  const { section, view } = fixture();
  const help = new Element('p', 'Wikipedia and Wikidata receive film titles.');
  help.classList.add('settings-help');
  section.append(help);
  const field = new Element('div', 'Show titles');
  field.classList.add('field');
  field.append(new Element('label', 'Show titles'));
  section.append(field);
  view.searchText = 'wikidata';
  view.applySearch();
  assert.ok(help.classList.contains('settings-search-current'));
  view.searchText = 'show titles';
  view.applySearch();
  assert.equal(view.searchStatus.textContent, '1 of 1 matches');
  assert.ok(field.classList.contains('settings-search-current'));
  assert.ok(!help.classList.contains('settings-search-match'));
});

test('Settings search reveals pairing options on navigation and skips unavailable controls', () => {
  const { section, view } = fixture();
  const route = new Element('label', 'Pair across trusted subnets');
  const options = new Element('details');
  const port = new Element('label', 'TCP port');
  options.append(port);
  section.append(route);
  section.append(options);
  view.searchText = 'trusted subnets';
  view.applySearch();
  assert.ok(route.classList.contains('settings-search-current'));
  view.searchText = 'tcp port';
  view.applySearch();
  assert.ok(!options.open);
  let scrolled = false;
  port.scrollIntoView = () => { assert.equal(options.open, true); scrolled = true; };
  view.applySearch({ navigate: true });
  assert.ok(scrolled);
  options.hidden = true;
  view.applySearch();
  assert.equal(view.searchStatus.textContent, 'No matching settings');
});
