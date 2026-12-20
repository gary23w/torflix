// SPDX-License-Identifier: MIT OR Apache-2.0
// A store edition (the Microsoft Store package) fixes some settings (STORE_LOCKS): adult
// categories stay hidden and Torflix Social is off. Its bridge starts off. The direct
// downloads keep all three as ordinary settings.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SettingsStore, STORE_LOCKS } from '../src/main/settings.js';

function withDir(fn) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'torflix-edition-'));
    try {
      await fn(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

// What core.js passes on a computer: the direct download switches the bridge on, a store
// edition does not and adds its locks.
const direct = { shareAfterWatching: true, bridge: true };
const store = { shareAfterWatching: true, bridge: false, locks: STORE_LOCKS };

test('a store edition starts with Social off, adult categories hidden and the bridge off', withDir(async (dir) => {
  const s = new SettingsStore(dir, dir, store);
  assert.equal(s.settings.community.service, '');
  assert.equal(s.settings.search.hideAdult, true);
  assert.equal(s.settings.bridge.enabled, false);
  const view = s.view();
  assert.deepEqual(view.lockedFields.sort(), ['community.service', 'search.hideAdult']);
  assert.ok(!view.warnings.some((w) => w.includes('bridge')), 'no bridge notice');
}));

test('a store edition holds its locks whatever the settings file says', withDir(async (dir) => {
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ search: { hideAdult: false }, community: { service: 'https://torflix-social.vercel.app' } }));
  const s = new SettingsStore(dir, dir, store);
  assert.equal(s.settings.community.service, '');
  assert.equal(s.settings.search.hideAdult, true);
}));

test('a store edition refuses to switch a locked setting, and saves nothing', withDir(async (dir) => {
  const s = new SettingsStore(dir, dir, store);
  for (const [patch, field] of [
    [{ community: { service: 'https://torflix-social.vercel.app' } }, 'community.service'],
    [{ search: { hideAdult: false } }, 'search.hideAdult'],
  ]) {
    assert.throws(() => s.update(patch), (err) => {
      assert.deepEqual(err.fieldErrors, [{ field, message: STORE_LOCKS[field].reason }]);
      return true;
    });
  }
  assert.equal(s.settings.community.service, '');
  assert.equal(s.settings.search.hideAdult, true);
}));

test('a store edition still changes every other setting, the bridge included', withDir(async (dir) => {
  const s = new SettingsStore(dir, dir, store);
  const view = s.update({ search: { resultsPerSearch: 50 }, browse: { region: 'GB' }, bridge: { enabled: true } });
  assert.equal(view.settings.search.resultsPerSearch, 50);
  assert.equal(view.settings.browse.region, 'GB');
  assert.equal(view.settings.bridge.enabled, true);
  assert.equal(view.settings.community.service, '');
}));

test('the direct download keeps Social, the adult filter and the bridge as ordinary settings', withDir(async (dir) => {
  const s = new SettingsStore(dir, dir, direct);
  assert.equal(s.settings.community.service, 'https://torflix-social.vercel.app');
  assert.equal(s.settings.bridge.enabled, true);
  assert.equal(s.view().lockedFields, undefined);
  const view = s.update({ community: { service: '' }, search: { hideAdult: false }, bridge: { enabled: false } });
  assert.equal(view.settings.community.service, '');
  assert.equal(view.settings.search.hideAdult, false);
  assert.equal(view.settings.bridge.enabled, false);
}));

test('a TV is a bridge from its first start, with small allowances and a notice that says so', withDir(async (dir) => {
  // What core.js passes on a TV.
  const s = new SettingsStore(dir, dir, { bridge: true, smallBridge: true });
  assert.equal(s.settings.bridge.enabled, true);
  assert.deepEqual([s.settings.bridge.dailyGb, s.settings.bridge.memberGb, s.settings.bridge.diskGb], [5, 2, 2]);
  assert.ok(s.view().warnings.some((w) => w.includes('now a bridge') && w.includes('5 GB a day')), 'the notice names the TV allowance');
  // Switched off by its owner, it stays off at the next start.
  s.update({ bridge: { enabled: false } });
  await s.flush();
  const again = new SettingsStore(dir, dir, { bridge: true, smallBridge: true });
  assert.equal(again.settings.bridge.enabled, false);
}));
