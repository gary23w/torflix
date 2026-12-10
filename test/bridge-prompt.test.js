// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { shouldPrompt, PROMPT_AGAIN_MS, APP_URL } from '../src/renderer/views/bridge-prompt.js';

const visitor = { available: true, account: null };

test('in a browser tab, somebody who has not joined is prompted when they play', () => {
  assert.equal(shouldPrompt({ platform: 'web', status: visitor, last: 0, now: 1e12 }), true);
});

test('a member, an app, and a copy with no Social are never prompted', () => {
  assert.equal(shouldPrompt({ platform: 'web', status: { available: true, account: { address: 'A' } }, last: 0, now: 1e12 }), false);
  assert.equal(shouldPrompt({ platform: 'win32', status: visitor, last: 0, now: 1e12 }), false);
  assert.equal(shouldPrompt({ platform: 'web', status: { available: false }, last: 0, now: 1e12 }), false);
  assert.equal(shouldPrompt({ platform: 'web', status: null, last: 0, now: 1e12 }), false);
});

test('put off, the prompt stays away for a while and then comes back', () => {
  const at = 1e12;
  assert.equal(shouldPrompt({ platform: 'web', status: visitor, last: at, now: at + PROMPT_AGAIN_MS - 1 }), false);
  assert.equal(shouldPrompt({ platform: 'web', status: visitor, last: at, now: at + PROMPT_AGAIN_MS }), true);
});

test('the app is offered from the releases of this repository', () => {
  assert.equal(new URL(APP_URL).host, 'github.com');
  assert.ok(APP_URL.endsWith('/releases/latest'));
});
