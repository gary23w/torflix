// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { readSettingNumber, SettingsView } from '../src/renderer/views/settings.js';

function input(value, { badInput = false } = {}) {
  return { value, valueAsNumber: value === '' ? NaN : Number(value), validity: { badInput } };
}

test('empty optional settings clear their limits, but empty required settings do not save zero', () => {
  const limits = { min: 0, max: 500 };
  assert.deepEqual(readSettingNumber(input(''), { ...limits, optional: true }), { value: null });
  assert.deepEqual(readSettingNumber(input(''), limits), { error: 'Enter a value.' });
  assert.deepEqual(readSettingNumber(input('0'), limits), { value: 0 });
  assert.deepEqual(readSettingNumber(input('', { badInput: true }), { ...limits, optional: true }), { error: 'Enter a number.' });
});

test('number validation preserves decimal ratios and checks integer limits and special port ranges', () => {
  assert.deepEqual(readSettingNumber(input('1.2'), { min: 0, max: 100, step: 'any' }), { value: 1.2 });
  assert.deepEqual(readSettingNumber(input('10.2'), { min: 0, max: 100 }), { error: 'Enter a whole number.' });
  assert.deepEqual(readSettingNumber(input('105'), { min: 0, max: 100 }), { error: 'Enter a value from 0 to 100.' });
  const port = { min: 0, max: 65535, valid: (value) => value === 0 || value >= 1024, hint: 'Choose an allowed port.' };
  assert.deepEqual(readSettingNumber(input('443'), port), { error: 'Choose an allowed port.' });
  assert.deepEqual(readSettingNumber(input('65535'), port), { value: 65535 });
});

test('an older Settings refresh or update response cannot overwrite an accepted change', async () => {
  const view = Object.create(SettingsView.prototype);
  const snapshot = (revision) => ({ revision, settings: { advanced: {}, playback: { defaultSpeed: 1 + revision } } });
  const read = Promise.withResolvers();
  const writes = [Promise.withResolvers(), Promise.withResolvers()];
  const changed = [];
  Object.assign(view, {
    view: snapshot(0), refreshRequest: 0, latestFieldWrites: new Map(), shareRevision: 0, fieldErrors: new Map(),
    api: {
      getSettings: () => read.promise, appInfo: async () => ({}), cacheUsage: async () => ({ files: 3 }),
      mediaTools: async () => ({}), shareStatus: async () => ({}), updateSettings: ({ seq }) => writes[seq].promise,
    },
    render() {}, onError: assert.fail, onChanged: (value) => changed.push(value.revision),
  });
  const refreshing = view.refresh();
  const older = view.update({ seq: 0 });
  const newer = view.update({ seq: 1 });
  writes[1].resolve(snapshot(2));
  await newer;
  read.resolve(snapshot(0));
  writes[0].resolve(snapshot(1));
  await Promise.all([refreshing, older]);
  view.setView(snapshot(1));
  assert.equal(view.view.settings.playback.defaultSpeed, 3);
  assert.deepEqual(changed, [2]);
  assert.equal(view.usage.files, 3);
});

test('late validation errors belong to the field and the edit that produced them', async () => {
  const view = Object.create(SettingsView.prototype);
  const requests = [];
  Object.assign(view, {
    view: { revision: 0 }, latestFieldWrites: new Map(), fieldErrors: new Map(),
    api: { updateSettings() {
      const pending = Promise.withResolvers();
      requests.push(pending);
      return pending.promise;
    } },
    render() {}, onChanged() {}, onError: assert.fail,
  });
  const previous = view.update({ network: { incomingPeers: { port: 12 } } });
  const current = view.update({ network: { incomingPeers: { port: 4096 } } });
  const separate = view.update({ bandwidth: { peerLimit: 2 } });
  requests[1].resolve({ revision: 1 });
  await current;
  requests[0].reject({ fieldErrors: [{ field: 'network.incomingPeers.port', message: 'Invalid port' }] });
  requests[2].reject({ fieldErrors: [{ field: 'bandwidth.peerLimit', message: 'Too few peers' }] });
  await Promise.all([previous, separate]);
  assert.deepEqual([...view.fieldErrors], [['bandwidth.peerLimit', 'Too few peers']]);
});
