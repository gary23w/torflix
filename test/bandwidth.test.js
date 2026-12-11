// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SettingsStore } from '../src/main/settings.js';
import { Downloads } from '../src/main/downloads.js';
import { Streams } from '../src/main/streams.js';
import { createCommands } from '../src/main/commands.js';

test('a first run on a computer shares after watching', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'torflix-settings-'));
  try {
    const first = new SettingsStore(dir, dir, { shareAfterWatching: true });
    assert.equal(first.settings.bandwidth.seedAfterWatching, true);
    assert.equal(first.settings.bandwidth.seedRatioTarget, 2);
    assert.deepEqual(first.view().warnings, []); // a new installation is told nothing
    first.update({ bandwidth: { seedAfterWatching: false } });
    await first.store.flush();
    // Turned off by its owner: the next start leaves it off, and says nothing.
    const next = new SettingsStore(dir, dir, { shareAfterWatching: true });
    assert.equal(next.settings.bandwidth.seedAfterWatching, false);
    assert.deepEqual(next.view().warnings, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an installation that had sharing off is switched on once, and told', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'torflix-settings-'));
  try {
    // As an earlier version saved it: sharing off, and no record of the switch.
    const old = new SettingsStore(dir, dir);
    old.update({ bandwidth: { peerLimit: 50 } });
    await old.store.flush();
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
    delete saved.bandwidth.sharingSwitchedOn;
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(saved));
    // A TV or a Pi: nothing changes.
    assert.equal(new SettingsStore(dir, dir).settings.bandwidth.seedAfterWatching, false);
    const updated = new SettingsStore(dir, dir, { shareAfterWatching: true });
    assert.equal(updated.settings.bandwidth.seedAfterWatching, true);
    assert.equal(updated.settings.bandwidth.peerLimit, 50);
    assert.equal(updated.view().warnings.length, 1);
    assert.match(updated.view().warnings[0], /Keep sharing after watching/);
    await updated.store.flush();
    assert.deepEqual(new SettingsStore(dir, dir, { shareAfterWatching: true }).view().warnings, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the transfer bar can request just the link statistics while full queue callers keep their rows', () => {
  const snapshot = { link: { usedBps: 500, uploadBps: 0 }, items: [{ id: 'queued' }] };
  const commands = createCommands({ downloads: { current: () => snapshot } }, {});
  assert.deepEqual(commands.queueDownloads({ includeItems: false }), { link: snapshot.link });
  assert.deepEqual(commands.queueDownloads(), snapshot);
});

test('fresh and upgraded profiles wait for Play, including profiles that used whole-file playback', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'torflix-settings-'));
  try {
    const store = new SettingsStore(dir, dir);
    const s = store.settings;
    assert.equal(s.playback.prebufferTitles, false);
    assert.equal(s.bandwidth.seedAfterWatching, false);
    assert.equal(s.search.preloadTopResult, false);
    assert.equal(s.search.prefetchResults, false);
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({
      playback: { warmUp: true, defaultSpeed: 1.5 }, bandwidth: { backgroundDownloads: true },
    }));
    const upgraded = new SettingsStore(dir, dir);
    assert.equal(upgraded.settings.playback.prebufferTitles, false);
    assert.equal(upgraded.settings.playback.defaultSpeed, 1.5);
    assert.equal('backgroundDownloads' in upgraded.settings.bandwidth, false);
    upgraded.update({ playback: { prebufferTitles: true } });
    assert.equal(new SettingsStore(dir, dir).settings.playback.prebufferTitles, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** A downloader over fake torrents; `tick()` runs one round of its once-a-second work. */
function rig({ backgroundDownloads = false, seedAfterWatching = false, entries = [], queue = [], stream = null, offline, maxDownloads = 0 } = {}) {
  const added = [];
  const engine = {
    entries: new Map(entries.map((e) => [e.id, e])),
    byInfoHash: (h) => entries.find((e) => e.infoHash === h) ?? null,
    bySource: () => null,
    files: () => [{ index: 0, path: 'Film.mkv', length: 100, kind: 'video' }],
    file: (e) => e.file,
    totals: () => ({ downloadBps: 0, uploadBps: 0 }),
    add: (source) => (added.push(source), new Promise(() => {})),
  };
  const settings = { settings: { bandwidth: { backgroundDownloads, seedAfterWatching, seedRatioTarget: 2, seedTimeLimitMinutes: 0, maxDownloads } } };
  const library = { queue: { items: queue, current: null, order: 'inOrder' } };
  const streams = { active: () => stream, server: { status: () => null } };
  const d = new Downloads({ engine, library, streams, settings, offline });
  return {
    d,
    added,
    tick: async () => {
      d.start();
      await new Promise((r) => setTimeout(r, 1150));
      d.stop();
    },
  };
}

const torrent = () => ({ destroyed: false, paused: false, wires: [{ destroyed: false, destroy() { this.destroyed = true; } }], files: [{ length: 100, downloaded: 10 }], pause() { this.paused = true; }, resume() { this.paused = false; }, ratio: 0, uploadSpeed: 0 });
const entry = (id, hash) => {
  const t = torrent();
  return { id, infoHash: hash, source: `magnet:?xt=urn:btih:${hash}`, ready: true, claimed: true, origin: 'user', torrent: t, file: { length: 100, downloaded: 10, select() {}, deselect() {} }, bgSelected: new Set(), completedAt: null, pausedForSeeding: false };
};

test('only playback that needs the network reserves a download slot', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const playing = entry(1, 'a'.repeat(40));
  const offline = {
    items: [{ id: 'offline', source: 'magnet:?xt=urn:btih:' + 'b'.repeat(40), infoHash: 'b'.repeat(40), fileIndex: 0 }],
    storageWaitReason: () => null,
  };
  for (const options of [{ paused: true }, { offlineOnly: true }, {}]) {
    const stream = { id: 1, entry: playing, file: playing.file, fileIndex: 0, firstFrameMs: null, startedAt: Date.now(), ...options };
    const { d, added } = rig({ entries: [playing], stream, offline, maxDownloads: 1 });
    d.start();
    try {
      t.mock.timers.tick(1000);
      assert.equal(added.length, options.paused || options.offlineOnly ? 1 : 0);
    } finally {
      d.stop();
    }
  }
});

test('a pause reported by the player releases the download slot while loading', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const playing = entry(1, 'a'.repeat(40));
  const stream = { id: 1, entry: playing, file: playing.file, fileIndex: 0, firstFrameMs: null, startedAt: Date.now() };
  const streams = new Streams({ library: {}, server: { status: () => null } });
  streams.streams.set(1, stream);
  const commands = createCommands({ streams }, {});
  const offline = {
    items: [{ id: 'offline', source: 'magnet:?xt=urn:btih:' + 'b'.repeat(40), infoHash: 'b'.repeat(40), fileIndex: 0 }],
    storageWaitReason: () => null,
  };
  const { d, added } = rig({ entries: [playing], stream, offline, maxDownloads: 1 });
  d.start();
  t.after(() => d.stop());
  t.mock.timers.tick(1000);
  assert.equal(added.length, 0);
  commands.reportPlayback(1, { paused: true });
  t.mock.timers.tick(1000);
  assert.equal(added.length, 1);
});

test('a playlist waits for Play without opening a torrent', async () => {
  const { d, added, tick } = rig({ queue: [{ id: 'q1', source: 'magnet:?xt=urn:btih:' + 'a'.repeat(40), infoHash: 'a'.repeat(40), fileIndex: null, title: 'Film', paused: false, skipped: false }] });
  await tick();
  assert.deepEqual(added, []);
  assert.equal(d.snapshot.items[0].state, 'queued');
  assert.equal(d.snapshot.items[0].waitReason, null);
});

test('a legacy whole-file setting cannot start a playlist transfer', async () => {
  const { added, tick } = rig({ backgroundDownloads: true, queue: [{ id: 'q1', source: 'magnet:?xt=urn:btih:' + 'a'.repeat(40), infoHash: 'a'.repeat(40), fileIndex: null, title: 'Film', paused: false, skipped: false }] });
  await tick();
  assert.deepEqual(added, []);
});

test('not sharing: a torrent nothing plays disconnects; the one playing stays', async () => {
  const idle = entry(1, 'b'.repeat(40));
  const playing = entry(2, 'c'.repeat(40));
  const { tick } = rig({ entries: [idle, playing], stream: { id: 7, entry: playing, file: playing.file, fileIndex: 0, durationSecs: null, startedAt: Date.now(), firstFrameMs: 10 } });
  await tick();
  assert.equal(idle.torrent.paused, true);
  assert.ok(idle.torrent.wires.every((w) => w.destroyed));
  assert.equal(playing.torrent.paused, false);
  assert.ok(playing.torrent.wires.every((w) => !w.destroyed));
});

test('sharing on: a half-watched torrent outside the queue keeps its peers', async () => {
  const idle = entry(1, 'd'.repeat(40));
  const { tick } = rig({ seedAfterWatching: true, entries: [idle] });
  await tick();
  assert.equal(idle.torrent.paused, false);
});

test('seeding pauses at the ratio or time limit and resumes when the limit is lifted', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const idle = entry(1, 'a'.repeat(40));
  idle.wake = () => idle.torrent.resume();
  const pause = t.mock.method(idle.torrent, 'pause');
  const disconnect = t.mock.method(idle.torrent.wires[0], 'destroy');
  const { d } = rig({
    entries: [idle], seedAfterWatching: true,
    queue: [{ id: 'q1', source: idle.source, infoHash: idle.infoHash, fileIndex: 0, paused: true }],
  });
  d.start();
  t.after(() => d.stop());
  idle.torrent.ratio = 2;
  t.mock.timers.tick(1000);
  t.mock.timers.tick(1000);
  assert.equal(pause.mock.callCount(), 1);
  assert.equal(disconnect.mock.callCount(), 1);

  d.settings.settings.bandwidth.seedRatioTarget = 0;
  t.mock.timers.tick(1000);
  assert.equal(idle.torrent.paused, false);

  d.library.queue.items = [];
  idle.completedAt = Date.now() - 120_000;
  d.settings.settings.bandwidth.seedTimeLimitMinutes = 1;
  t.mock.timers.tick(1000);
  assert.equal(idle.torrent.paused, true);
  assert.equal(pause.mock.callCount(), 2);
});

test('preloads and prefetches are left to look after themselves', async () => {
  const preload = { ...entry(1, 'e'.repeat(40)), claimed: false, origin: 'preload' };
  const { tick } = rig({ entries: [preload] });
  await tick();
  assert.equal(preload.torrent.paused, false);
});

test('the sharing timer starts when the requested episode finishes inside an incomplete pack', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1000 });
  const idle = entry(12, 'd'.repeat(40));
  idle.torrent.files[0].downloaded = 100;
  idle.torrent.files.push({ length: 100, downloaded: 0 });
  const { d } = rig({ entries: [idle], seedAfterWatching: true });
  d.settings.settings.bandwidth.seedTimeLimitMinutes = 1;
  d.settings.settings.bandwidth.seedRatioTarget = 0;
  d.start();
  t.after(() => d.stop());
  t.mock.timers.tick(1000);
  assert.equal(idle.torrent.paused, false);
  t.mock.timers.tick(61_000);
  assert.equal(idle.torrent.paused, true);
  assert.equal(idle.completedAt, null);
});
