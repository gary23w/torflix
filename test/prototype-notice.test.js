// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { shouldShowNotice, DISCLAIMER_URL } from '../src/renderer/views/prototype-notice.js';

test('a first visit in a browser tab is told Torflix is an experimental prototype', () => {
  assert.equal(shouldShowNotice({ platform: 'web', seen: 0 }), true);
});

test('closed once, the notice does not open by itself again', () => {
  assert.equal(shouldShowNotice({ platform: 'web', seen: 1e12 }), false);
});

test('the apps on a computer, a TV or a Pi do not show the notice', () => {
  for (const platform of ['win32', 'darwin', 'linux', 'android-tv', 'pi']) {
    assert.equal(shouldShowNotice({ platform, seen: 0 }), false);
  }
});

test('the full disclaimer is the README section on GitHub', () => {
  const url = new URL(DISCLAIMER_URL);
  assert.equal(url.host, 'github.com');
  assert.equal(url.pathname, '/gary23w/torflix');
  assert.equal(url.hash, '#disclaimer-read-this-first');
});
