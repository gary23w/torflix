// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mayReload, RELOAD_ONCE_MS } from '../src/web/stream-server.js';

const storeOf = () => {
  const kept = new Map();
  return { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v) };
};

test('a page without its worker reloads itself once, not in a loop', () => {
  const store = storeOf();
  assert.equal(mayReload(store, 1_000_000), true);
  // The reloaded page is still without its worker: it stays as it is.
  assert.equal(mayReload(store, 1_000_000 + 5000), false);
  // Much later (another forced reload), it may again.
  assert.equal(mayReload(store, 1_000_000 + RELOAD_ONCE_MS + 1), true);
});

test('a page that cannot remember does not reload itself', () => {
  const broken = {
    getItem() {
      throw new Error('denied');
    },
    setItem() {},
  };
  assert.equal(mayReload(broken, 1_000_000), false);
});
