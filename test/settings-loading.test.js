// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { SettingsView } from '../src/renderer/views/settings.js';
import { Element } from './helpers/renderer-dom.js';

test('the settings search is not interactive before the sections load', () => {
  const root = new Element('main');
  new SettingsView(root, { api: {} });
  assert.ok(root.querySelector('.empty'));
  assert.equal(root.querySelectorAll('input').length, 0);
});
