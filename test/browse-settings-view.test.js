// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { SettingsView } from '../src/renderer/views/settings.js';
import { defaultSettings } from '../src/main/settings.js';
import { Element } from './helpers/renderer-dom.js';

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('Android Settings finds its storage location and keeps focus on search controls after refresh', (t) => {
  class SettingElement extends Element {
    get textContent() { return this.children?.length ? this.children.map((child) => child.textContent).join('') : this.text; }
    set textContent(value) { this.text = value; }
    setAttribute(key, value) { super.setAttribute(key, value); if (key === 'id') this.id = value; }
  }
  const root = new SettingElement('main');
  t.mock.method(document, 'createElement', (tag) => new SettingElement(tag));
  t.mock.method(document, 'getElementById', (id) => root.querySelectorAll('button').find((button) => button.id === id));
  let opened = 0;
  const view = new SettingsView(root, { api: { platform: 'android-tv' }, onError: assert.fail, onViewDownloads: () => opened++ });
  view.setView({ settings: defaultSettings(), warnings: [], restartRequired: [], activeDownloadDir: '/test/Internal/Torflix' });
  for (const term of ['Show folder', 'FFmpeg (for Dolby']) {
    view.searchText = term;
    view.applySearch();
    assert.equal(view.searchStatus.textContent, 'No matching settings');
  }
  view.searchText = 'Download location';
  view.applySearch();
  assert.equal(view.searchStatus.textContent, '1 of 1 matches');
  root.querySelectorAll('button').find((button) => button.textContent === 'Manage drives').events.click();
  assert.equal(opened, 1);
  view.searchText = 'speed';
  view.applySearch();
  for (const button of ['searchNext', 'searchPrevious']) {
    view[button].focus();
    view.setShare({});
    assert.equal(document.activeElement, view[button]);
  }
});

test('the watched cleanup switch is opt-in and saves the same setting on desktop and Android', async () => {
  for (const platform of ['desktop', 'android-tv']) {
    const root = new Element('main');
    let current = { revision: 0, settings: defaultSettings(), warnings: [], restartRequired: [] };
    const view = new SettingsView(root, { api: { platform, updateSettings: async (patch) => {
      assert.deepEqual(patch, { storage: { cleanWatchedOnLowSpace: true } });
      current = { ...current, revision: 1, settings: { ...current.settings, storage: { ...current.settings.storage, ...patch.storage } } };
      return current;
    } }, onChanged() {}, onError: assert.fail });
    view.setView(current);
    const control = () => root.querySelectorAll('input').find((node) => node.getAttribute('id') === 'setting-storage-cleanWatchedOnLowSpace');
    assert.equal(Boolean(control().checked), false);
    await control().events.change({ target: { checked: true } });
    assert.equal(control().checked, true);
    assert.equal(control().getAttribute('role'), 'switch');
  }
});

test('an unrelated Settings refresh preserves a live numeric edit until a user change', async (t) => {
  const root = new Element('main');
  const writes = [];
  const settings = defaultSettings();
  const snapshot = { settings, warnings: [], restartRequired: [] };
  const view = new SettingsView(root, { api: { updateSettings: async (value) => {
    writes.push(value);
    return { ...snapshot, settings: { ...settings, bandwidth: { ...settings.bandwidth, ...value.bandwidth } } };
  } }, onChanged() {}, onError: assert.fail });
  view.setView(snapshot);
  const field = root.querySelector('[data-setting-number="bandwidth.peerLimit"]');
  field.focus();
  field.value = '405';
  field.valueAsNumber = 405;
  field.validity = { badInput: false };
  field.events.input({ target: field });
  view.setShare({ running: false });
  assert.equal(root.querySelector('[data-setting-number="bandwidth.peerLimit"]'), field);
  assert.deepEqual(writes, []);
  field.events.change({ target: field });
  document.activeElement = null;
  field.events.blur();
  await settle();
  assert.deepEqual(writes, [{ bandwidth: { peerLimit: 405 } }]);
  assert.notEqual(root.querySelector('[data-setting-number="bandwidth.peerLimit"]'), field);
});
