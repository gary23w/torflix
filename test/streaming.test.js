// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import { tvCopies } from '../src/android/tv-copies.js';
import { parseQuality } from '../src/shared/quality.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { EventEmitter, once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { Selections } from 'webtorrent/lib/selections.js';
import TorrentFile from 'webtorrent/lib/file.js';
import Torrent from 'webtorrent/lib/torrent.js';
import { addFocus, removeFocus, MovingFocus, FOCUS_PRIORITY } from '../src/main/pieces.js';
import { ResumeStore } from '../src/main/resume.js';
import { Downloads } from '../src/main/downloads.js';
import { Streams } from '../src/main/streams.js';
import { StreamServer } from '../src/main/stream-server.js';
import { createCommands } from '../src/main/commands.js';
import { Library } from '../src/main/library.js';

test('control-only reports update player state without writing a resume checkpoint', () => {
  const checkpoints = [];
  const streams = new Streams({ library: { progress: (...args) => checkpoints.push(args) }, server: { status: () => null } });
  const stream = { id: 1, infoHash: 'a'.repeat(40), fileIndex: 0, revision: 0, seeks: 0 };
  streams.streams.set(1, stream);
  const commands = createCommands({ streams }, {});
  commands.reportPlayback(1, { paused: true, volume: 0.35, hasAudioTracks: true });
  assert.equal(stream.paused, true);
  assert.equal(stream.playerVolume, 0.35);
  assert.equal(stream.hasAudioTracks, true);
  assert.deepEqual(checkpoints, []);
  commands.reportPlayback(1, { positionSecs: 20, durationSecs: 100, paused: false, volume: 2 });
  assert.equal(stream.paused, false);
  assert.equal(stream.playerVolume, 0.35);
  assert.equal(checkpoints.length, 1);
});

test('watch history measures playback across seeks, speeds and sessions for each episode independently', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'torflix-watch-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const hash = 'c'.repeat(40);
  const file = { infoHash: hash, fileIndex: 1, source: 'magnet:?xt=urn:btih:' + hash, title: 'Fixture.S01E02.mkv',
    torrentName: 'Fixture Season 1' };
  const library = new Library(dir);
  library.opened(file);
  library.opened({ ...file, fileIndex: 0, title: 'Fixture.S01E01.mkv' });
  const streams = new Streams({ library, server: { status: () => null } });
  const commands = createCommands({ streams, library }, {});
  const start = (id) => streams.streams.set(id, { id, infoHash: hash, fileIndex: 1, revision: 0, seeks: 0 });
  const sample = (id, at, positionSecs, playing, rate = 1, extra = {}) => commands.reportPlayback(id, {
    sampledAtMs: at * 1000, positionSecs, playing, playbackRate: rate, durationSecs: 1200, ...extra,
  });
  start(1);
  sample(1, 0, 0, false);               // Opening and initial buffering.
  sample(1, 10, 0, true);
  sample(1, 15, 5, false);              // Five seconds played, then a pause.
  sample(1, 75, 5, true, 2);
  sample(1, 80, 15, false, 2);          // Ten seconds of media at double speed.
  sample(1, 85, 15, true);              // A buffering interval.
  sample(1, 88, 900, false, 1, { seek: true });
  sample(1, 92, 900, true, 0.5);
  sample(1, 96, 902, false, 0.5);       // Two seconds of media at half speed.
  sample(1, 96, 902, false, 0.5);
  sample(1, 91, 41, true);              // Late sample from before the seek.
  assert.equal(library.resumePosition(hash, 1), 902);
  assert.equal(library.get(hash, 1).watchTimeSecs, 17);
  assert.equal(library.get(hash, 0).watchTimeSecs, 0);
  assert.equal(library.get(hash, 0).lastPlayedAtSecs, null);
  assert.equal(library.get(hash, 1).completed, false);
  await library.flush();

  const restored = new Library(dir);
  streams.library = restored;
  restored.opened(file);
  start(2);
  sample(2, 100, 902, true);
  sample(2, 102, 1198, false, 1, { seek: true });
  sample(2, 110, 1198, true);
  sample(2, 112, 1200, false, 1, { ended: true });
  assert.equal(restored.get(hash, 1).watchTimeSecs, 21);
  assert.equal(restored.get(hash, 1).completed, true);
  assert.ok(restored.get(hash, 1).lastPlayedAtSecs > 0);
  assert.equal(restored.get(hash, 1).title, file.title);
  const watchedAt = restored.finishedWatchingAt(hash, 1);
  restored.opened(file);
  start(3);
  sample(3, 200, 0, false);
  await restored.flush();
  const replay = new Library(dir);
  assert.equal(replay.finishedWatchingAt(hash, 1), watchedAt, 'loading a replay preserves the completion');
  assert.equal(replay.resumePosition(hash, 1), null);
  streams.library = replay;
  replay.opened(file);
  start(4);
  sample(4, 205, 0, true);
  sample(4, 220, 15, false);
  assert.equal(replay.get(hash, 1).watchTimeSecs, 36);
  assert.equal(replay.get(hash, 0).watchTimeSecs, 0);
  assert.equal(replay.finishedWatchingAt(hash, 1), watchedAt);
  assert.equal(replay.resumePosition(hash, 1), 15);
  await replay.clear();
  await replay.flush();
  assert.deepEqual(new Library(dir).list(), []);
});

/** A torrent with WebTorrent 3's real selection list and just enough else for the helpers. */
function fakeTorrent({ pieces = 100, pieceLength = 1024 * 1024, have = [] } = {}) {
  const bits = new Set(have);
  const t = {
    ready: true,
    destroyed: false,
    pieceLength,
    pieces: new Array(pieces).fill(null),
    bitfield: { get: (i) => bits.has(i), buffer: new Uint8Array(Math.ceil(pieces / 8)) },
    _selections: new Selections(),
    select: Torrent.prototype.select,
    _select: Torrent.prototype._select,
    _deselect: Torrent.prototype._deselect,
    _debug() {},
    critical: [],
    updates: 0,
  };
  t.critical = (a, b) => t.criticalCalls.push([a, b]);
  t.criticalCalls = [];
  t._updateSelections = () => (t.updates += 1);
  t.have = (i) => bits.add(i);
  return t;
}

const items = (t) => t._selections._items.map((s) => `${s.from}-${s.to}@${s.priority}${s.isStreamSelection ? 's' : ''}`);

test('a focus goes ahead of the file and the player reads, without merging into them', () => {
  const t = fakeTorrent();
  t.select(0, 99, 0); // the rest of the file being watched
  t._selections.insert({ from: 40, to: 99, offset: 0, priority: 1, isStreamSelection: true }); // a player read
  const f = addFocus(t, 40, 42);
  assert.ok(f);
  assert.deepEqual(items(t), [`40-42@${FOCUS_PRIORITY}s`, '40-99@1s', '0-99@0']);
  assert.deepEqual(t.criticalCalls, [[40, 42]]);
  // torrent.select() of the same pieces would have lifted the whole file to its priority:
  const merged = fakeTorrent();
  merged.select(0, 99, 0);
  merged.select(40, 42, FOCUS_PRIORITY);
  assert.deepEqual(items(merged), [`0-99@${FOCUS_PRIORITY}`]);
});

test('removing a focus removes exactly that one, not a read over the same pieces', () => {
  const t = fakeTorrent();
  const read = { from: 5, to: 6, offset: 0, priority: FOCUS_PRIORITY, isStreamSelection: true };
  t._selections.insert(read);
  const f = addFocus(t, 5, 6);
  removeFocus(t, f);
  assert.equal(t._selections._items.length, 1);
  assert.equal(t._selections._items[0], read);
  removeFocus(t, f); // twice is harmless
  assert.equal(t._selections._items.length, 1);
});

test('no focus when every piece of the run is already there', () => {
  const t = fakeTorrent({ have: [3, 4, 5] });
  assert.equal(addFocus(t, 3, 5), null);
  assert.ok(addFocus(t, 3, 6));
});

test('a moving focus follows the reader and leaves nothing behind', () => {
  const t = fakeTorrent({ pieceLength: 8 * 1024 * 1024 });
  const file = { _torrent: t, offset: 0, length: 100 * 8 * 1024 * 1024 };
  const m = new MovingFocus(file);
  m.moveTo(0);
  assert.deepEqual(items(t), ['0-2@3s']); // 24 MiB of 8 MiB pieces
  m.moveTo(8 * 1024 * 1024 * 10 + 5);
  assert.deepEqual(items(t), ['10-12@3s']);
  m.clear();
  assert.deepEqual(items(t), []);
});

test('resume data: metadata once, the piece map, forgetting, pruning', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'torflix-resume-'));
  try {
    const store = new ResumeStore(dir);
    const hash = 'a'.repeat(40);
    const t = { infoHash: hash, torrentFile: Buffer.from('d4:infod4:name1:xee'), pieces: new Array(12).fill(null), bitfield: { buffer: new Uint8Array([0b10100000, 0b00010000, 0, 0]) } };
    assert.deepEqual(store.load(hash), { torrentFile: null, bitfield: null });
    await store.saveMetadata(t);
    await store.saveBitfield(t);
    const loaded = store.load(hash);
    assert.equal(loaded.torrentFile.toString(), 'd4:infod4:name1:xee');
    assert.deepEqual([...loaded.bitfield], [0b10100000, 0b00010000]); // exactly ceil(12 / 8) bytes
    assert.deepEqual(store.load('not a hash'), { torrentFile: null, bitfield: null });
    await store.forget(hash);
    assert.deepEqual(store.load(hash), { torrentFile: null, bitfield: null });
    for (let i = 0; i < 5; i++) await store.saveMetadata({ ...t, infoHash: String(i).repeat(40) });
    await store.prune(3);
    assert.equal(fs.readdirSync(dir).filter((n) => n.endsWith('.torrent')).length, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an unclean Android restart rechecks pieces while a clean restart keeps the saved map', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'torflix-resume-retry-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = new ResumeStore(dir);
  const infoHash = 'a'.repeat(40);
  const torrent = { infoHash, torrentFile: Buffer.from('metadata'), pieces: [null], bitfield: { buffer: Buffer.from([0x80]) } };
  await first.beginAndroidSession();
  await first.saveMetadata(torrent);
  await first.saveBitfield(torrent);

  // The first child exited without finishing its session.
  const stamped = path.join(dir, infoHash + '.verified');
  fs.writeFileSync(stamped, Buffer.alloc(33, 1));
  const restarted = new ResumeStore(dir);
  await restarted.beginAndroidSession();
  assert.equal(fs.existsSync(stamped), false);
  assert.deepEqual(restarted.load(infoHash), { torrentFile: torrent.torrentFile, bitfield: null });
  await restarted.saveBitfield(torrent);
  await restarted.endAndroidSession();

  const clean = new ResumeStore(dir);
  await clean.beginAndroidSession();
  assert.deepEqual(clean.load(infoHash), { torrentFile: torrent.torrentFile, bitfield: torrent.bitfield.buffer });
  await clean.endAndroidSession();
});

/** Streams over a fake engine whose adds resolve when the test says so. */
function fakeStreams({ path = 'Film.mkv', paths = [path] } = {}) {
  const pending = new Map();
  const entries = new Map();
  const entryFor = (hash) => {
    if (!entries.has(hash)) {
      const torrent = fakeTorrent({ pieces: 1000 });
      const file = new TorrentFile(torrent, { offset: 0, length: 1e9, path, name: path });
      entries.set(hash, { id: entries.size + 1, infoHash: hash, name: hash, torrent, file, bgSelected: new Set(), lastUsedAt: 0 });
    }
    return entries.get(hash);
  };
  const engine = {
    debug: false,
    add: (_source, { infoHash }) => new Promise((resolve) => pending.set(infoHash, () => resolve(entryFor(infoHash)))),
    files: () => paths.map((path, index) => ({ index, path, length: 1e9, kind: 'video' })),
    file: (entry) => entry.file,
    magnetOf: (entry) => `magnet:?xt=urn:btih:${entry.infoHash}`,
  };
  const server = { register() {}, unregister() {}, url: (id) => `http://x/${id}`, status: () => null };
  const library = { opened() {}, resumePosition: () => null, get: () => null };
  const settings = { settings: { playback: { resumePosition: true } } };
  return { streams: new Streams({ engine, server, library, settings }), resolve: (hash) => pending.get(hash)() };
}

test('a Play overtaken by a newer one gives up instead of replacing it', async () => {
  const { streams, resolve } = fakeStreams();
  const slow = streams.start({ source: 'magnet:?a', infoHash: 'a' });
  const fast = streams.start({ source: 'magnet:?b', infoHash: 'b' });
  resolve('b');
  const b = await fast;
  resolve('a');
  await assert.rejects(slow, (err) => err.kind === 'superseded');
  assert.equal(streams.active().infoHash, 'b');
  assert.equal(streams.active().id, b.streamId);
});

test('Play on what is already playing keeps the same stream', async () => {
  const { streams, resolve } = fakeStreams();
  const first = streams.start({ source: 'magnet:?a', infoHash: 'a' });
  resolve('a');
  const a = await first;
  const again = streams.start({ source: 'magnet:?a', infoHash: 'a' });
  resolve('a');
  assert.equal((await again).streamId, a.streamId);
  assert.equal(streams.streams.size, 1);
});

test('a DLNA takeover closes the local stream with its own reason', async () => {
  const { streams, resolve } = fakeStreams();
  const stopped = [];
  streams.onStopped = (id, reason) => stopped.push([id, reason]);
  const local = streams.start({ source: 'magnet:?a', infoHash: 'a' });
  resolve('a');
  const original = await local;
  const external = streams.start({ source: 'magnet:?b', infoHash: 'b', positionSecs: 0, externalPlayer: true });
  resolve('b');
  await external;
  assert.deepEqual(stopped, [[original.streamId, 'externalPlayback']]);
  assert.equal(streams.active().externalPlayer, true);
});

test('Play fetches a Matroska file’s end with its start, an MP4’s only with what is left over', async () => {
  const opened = async (path) => {
    const { streams, resolve } = fakeStreams({ path });
    const start = streams.start({ source: 'magnet:?a', infoHash: 'a' });
    resolve('a');
    await start;
    return streams.active().entry.torrent;
  };
  const last = 953; // the piece of byte 1e9 - 1, at 1 MiB a piece
  const mkv = await opened('Film.mkv');
  assert.deepEqual(items(mkv), ['0-3@3s', `${last - 2}-${last}@3s`]);
  assert.deepEqual(mkv.criticalCalls, [[0, 3], [last - 2, last]]);
  const mp4 = await opened('Film.mp4');
  assert.deepEqual(items(mp4), ['0-3@3s', `${last - 2}-${last}@1s`]);
  assert.deepEqual(mp4.criticalCalls, [[0, 3]]);
});

test('a playback read keeps read-ahead and cancels only its own selections', { timeout: 5000 }, async (t) => {
  const pieceLength = 1024;
  const torrent = Object.assign(new EventEmitter(), fakeTorrent({ pieces: 128, pieceLength }));
  const file = new TorrentFile(torrent, { offset: 9, length: 120 * pieceLength, path: 'Video.mp4', name: 'Video.mp4' });
  const ready = Promise.withResolvers();
  torrent.critical = ready.resolve;
  const server = new StreamServer();
  await server.listen();
  t.after(() => server.close());
  server.register({ id: 1, file, title: file.name });
  const url = server.url(1, file.name);
  const request = http.get(url, { headers: { Range: 'bytes=0-' }, agent: false });
  request.on('error', () => {});
  await ready.promise;
  assert.deepEqual(items(torrent), ['0-47@3s', '0-120@1s']);
  assert.equal(torrent.listenerCount('verified'), 1);
  const overlapReady = Promise.withResolvers();
  torrent.critical = overlapReady.resolve;
  const overlap = http.get(url, { headers: { Range: 'bytes=0-' }, agent: false });
  overlap.on('error', () => {});
  await overlapReady.promise;
  assert.deepEqual(items(torrent), ['0-47@3s', '0-47@3s', '0-120@1s', '0-120@1s']);
  assert.equal(torrent.listenerCount('verified'), 2);
  const [response, overlapResponse] = server.status(1).pending;
  const closed = once(response, 'close');
  request.destroy();
  await closed;
  assert.deepEqual(items(torrent), ['0-47@3s', '0-120@1s']);
  assert.equal(torrent.listenerCount('verified'), 1);
  const overlapClosed = once(overlapResponse, 'close');
  overlap.destroy();
  await overlapClosed;
  assert.deepEqual(items(torrent), []);
  assert.equal(torrent.listenerCount('verified'), 0);
  assert.equal(server.status(1).pending.size, 0);

  const bytes = Buffer.from(Array.from({ length: 2 * pieceLength }, (_, i) => i % 251));
  torrent.have(0);
  torrent.have(1);
  torrent.store = { get(index, { offset, length }, callback) {
    const at = index * pieceLength + offset;
    callback(null, bytes.subarray(at, at + length));
  } };
  for (const [start, end] of [[0, 0], [1000, 1100]]) {
    const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}`, Connection: 'close' } });
    assert.equal(res.status, 206);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes.subarray(file.offset + start, file.offset + end + 1));
  }
});

test('an open-ended reader at its first missing piece holds competing downloads as the player catches up', { timeout: 5000 }, async (t) => {
  const pieceLength = 16_384;
  const torrent = Object.assign(new EventEmitter(), fakeTorrent({ pieces: 100, pieceLength, have: Array.from({ length: 40 }, (_, i) => i) }));
  torrent.store = { get(_index, { length }, callback) { callback(null, Buffer.alloc(length)); } };
  const file = new TorrentFile(torrent, { offset: 0, length: 100 * pieceLength, path: 'Fixture.mp4', name: 'Fixture.mp4' });
  const server = new StreamServer();
  await server.listen();
  t.after(() => server.close());
  let starts = 0;
  const engine = {
    entries: new Map(), byInfoHash: () => null, bySource: () => null, totals: () => ({ downloadBps: 0, uploadBps: 0 }),
    add: () => { starts++; return new Promise(() => {}); },
  };
  const queue = { items: [{ id: 'q', title: 'Another film', source: 'fixture', infoHash: 'b', fileIndex: 0 }], current: null, order: 'inOrder' };
  const library = { progress() {}, queue };
  const settings = { settings: { bandwidth: { maxDownloads: 0 } } };
  const streams = new Streams({ engine, server, library, settings });
  streams.streams.set(1, { id: 1, entry: { infoHash: 'a', torrent }, fileIndex: 0, infoHash: 'a', file, revision: 0, firstFrameMs: 5 });
  server.register({ id: 1, file, title: file.name });
  const url = server.url(1, file.name);
  const ready = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  torrent.on('newListener', (name) => { if (name === 'verified') waiting.resolve(); });
  const request = http.get(url, { headers: { Range: 'bytes=0-' }, agent: false }, (res) => {
    let received = 0;
    res.on('data', (bytes) => {
      received += bytes.length;
      if (received === 40 * pieceLength) ready.resolve();
    });
  });
  request.on('error', ready.reject);
  t.after(() => request.destroy());
  await Promise.all([ready.promise, waiting.promise]);
  assert.equal(torrent.listenerCount('verified'), 1);
  assert.equal(server.status(1).positionBytes, 40 * pieceLength);
  streams.report(1, { positionSecs: 5, durationSecs: 100 });
  assert.equal(streams.stats(1).bufferedSecs, 35); // The player has not consumed all the bytes it read.
  streams.report(1, { positionSecs: 40, durationSecs: 100 });
  assert.equal(streams.stats(1).bufferedSecs, 0);
  const offline = { items: queue.items.map((item) => ({ ...item })), storageWaitReason: () => null };
  const downloads = new Downloads({ engine, library, streams, settings, offline });
  downloads.start();
  t.after(() => downloads.stop());
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal(downloads.current().link.pressure, 'starving');
  assert.equal(downloads.offlineItems()[0].progress.waitReason, 'playback');
  assert.equal(starts, 0);

  // Seeking back supersedes the old playhead immediately, even before the next position report.
  const range = await fetch(url, { headers: { Range: 'bytes=0-0', Connection: 'close' } });
  assert.equal((await range.arrayBuffer()).byteLength, 1);
  assert.equal(streams.stats(1).positionBytes, 1);
  const internal = await fetch(server.internalUrl(1), { headers: { Range: 'bytes=77-79', Connection: 'close' } });
  assert.equal((await internal.arrayBuffer()).byteLength, 3);
  assert.equal(streams.stats(1).positionBytes, 1);
});

test('a replacement must contain the right episode before the current stream closes', async () => {
  const { streams, resolve } = fakeStreams({ path: 'Fixture.S01E09.mkv' });
  const playing = streams.start({ source: 'magnet:?a', infoHash: 'a' });
  resolve('a');
  const before = await playing;
  for (const options of [{ pick: { season: 1, episode: 3 } }, { expectedEpisode: { season: 1, episode: 3 } }]) {
    const opening = streams.start({ source: 'magnet:?b', infoHash: 'b', replacing: true, ...options });
    assert.equal(streams.active().id, before.streamId);
    resolve('b');
    await assert.rejects(opening, (err) => err.kind === 'noEpisode');
    assert.equal(streams.active().id, before.streamId);
  }
  const next = streams.start({ source: 'magnet:?c', infoHash: 'c', replacing: true, pick: { season: 1, episode: 9 }, positionSecs: 840 });
  resolve('c');
  assert.equal((await next).resumePositionSecs, 840);
});

test('a TV single-episode replacement accepts one untagged video but rejects ambiguous or wrong episodes', async () => {
  const title = 'Fixture.S01E03.480p.x264';
  const infoHash = 'b'.repeat(40);
  const candidate = { title, infoHash, link: 'magnet:?xt=urn:btih:' + infoHash, seeders: 20, peers: 0,
    sizeBytes: 4e9, quality: parseQuality(title, 'Movies', 4e9, null, { audioConverts: true }) };
  const [replacement] = await tvCopies({ settings: { settings: { search: {} } } }, {
    name: 'Fixture.S01E03.720p.x264', tried: [], candidates: [candidate],
  });
  for (const paths of [['video.mkv'], ['video.mkv', 'other.mkv'], ['Fixture.S01E09.mkv']]) {
    const { streams, resolve } = fakeStreams({ path: paths[0], paths });
    const opening = streams.start({ ...replacement, positionSecs: 840 });
    resolve(infoHash);
    if (paths.length === 1 && paths[0] === 'video.mkv') assert.equal((await opening).resumePositionSecs, 840);
    else await assert.rejects(opening, (err) => err.kind === 'noEpisode');
  }
});
