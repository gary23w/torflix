// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from 'node:assert/strict';
import { access, mkdtemp, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { Cache, managedCacheDir } from '../src/main/cache.js';
import { createCommands } from '../src/main/commands.js';
import { Downloads } from '../src/main/downloads.js';
import { Engine } from '../src/main/engine.js';
import { Library } from '../src/main/library.js';
import { OfflineDownloads, plannedCatalogue } from '../src/main/offline-downloads.js';
import { isVerifiedFile } from '../src/main/pieces.js';
import { Preloader } from '../src/main/preloader.js';
import { Prefetch } from '../src/main/prefetch.js';
import { ResumeStore } from '../src/main/resume.js';
import { SettingsStore } from '../src/main/settings.js';
import { StreamServer } from '../src/main/stream-server.js';
import { Streams } from '../src/main/streams.js';

const RESERVE = 256 * 1024 * 1024;

test('restarting the download scheduler leaves only one polling interval', (t) => {
  let polls = 0;
  const downloads = new Downloads({
    library: { queue: { items: [] } }, settings: { settings: { bandwidth: {} } },
    streams: { active: () => null },
    engine: { entries: new Map(), totals() { polls++; return { downloadBps: 0, uploadBps: 0 }; } },
  });
  t.mock.timers.enable({ apis: ['setInterval'] });
  t.after(() => downloads.stop());
  downloads.start();
  downloads.start();
  t.mock.timers.tick(1000);
  assert.equal(polls, 1);
  downloads.stop();
  t.mock.timers.tick(1000);
  assert.equal(polls, 1);
  downloads.start();
  t.mock.timers.tick(1000);
  assert.equal(polls, 2);
});

test('a full catalogue can only reuse slots freed by the planned low-space cleanup', () => {
  const rows = [{ id: 'watched' }, { id: 'new' }];
  const candidates = [
    { streamed: true, items: [], bytes: 100 },
    { streamed: false, items: [rows[0]], bytes: 200 },
  ];
  assert.deepEqual(plannedCatalogue(rows, candidates, 100), rows);
  assert.deepEqual(plannedCatalogue(rows, candidates, 101), [rows[1]]);
  candidates[1].bytes = 0;
  assert.deepEqual(plannedCatalogue(rows, candidates, 101), rows);
});

test('invalid download metadata is rejected before low-space cleanup starts', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'torflix-admission-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const infoHash = 'a'.repeat(40);
  const source = 'magnet:?xt=urn:btih:' + infoHash;
  let cleanupChecks = 0;
  const offline = new OfflineDownloads({
    dataDir: dir, downloadDir: dir, freeBytes: () => RESERVE,
    settings: { settings: { storage: { cleanWatchedOnLowSpace: true } } },
    library: { list() { cleanupChecks++; return []; } },
    engine: {
      add: async () => ({ infoHash, torrent: { name: 'x'.repeat(1025) } }),
      files: () => [{ index: 0, kind: 'video', length: 500, path: 'Film.mkv' }],
      magnetOf: () => source, byInfoHash: () => null,
    },
  });
  await assert.rejects(offline.add({ source, fileIndex: 0 }), /Bad torrent name/);
  assert.equal(cleanupChecks, 0);
  assert.deepEqual(offline.items, []);
});

test('checking a season queue reads its file list and each file’s progress once per pass', () => {
  const entry = { ready: true };
  let listReads = 0;
  let progressReads = 0;
  const progress = Array.from({ length: 24 }, (_, index) => index);
  const files = Array.from({ length: 24 }, (_, index) => ({
    index, path: `Episode ${index + 1}.mkv`, kind: 'video', length: 100 + index,
    get downloaded() { progressReads++; return progress[index]; },
  }));
  const items = files.map(({ index }) => ({ id: String(index), source: 'season', fileIndex: index }));
  items.push({ id: 'main', source: 'season', fileIndex: null });
  const downloads = new Downloads({
    library: { queue: { items } },
    engine: {
      bySource: () => entry,
      files: () => { listReads++; return [...files].reverse(); },
      file: (_, index) => files[index],
    },
  });
  const ids = items.map((item) => item.id);
  assert.deepEqual(downloads.readiness(ids).map((item) => item.downloaded), [...progress, progress.at(-1)]);
  assert.equal(listReads, 1);
  assert.equal(progressReads, 24);
  progress[23] = files[23].length;
  assert.equal(downloads.readiness(ids).at(-1).state, 'complete');
  assert.equal(listReads, 2);
  assert.equal(progressReads, 48);
});

test('failed admission releases its metadata probe and keeps an existing playback entry', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'torflix-probe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hash = 'a'.repeat(40);
  const entry = { infoHash: hash, ready: true, claimed: false, torrent: { name: 'Fixture' }, bgSelected: new Set() };
  const magnet = 'magnet:?xt=urn:btih:' + hash;
  const file = { index: 0, kind: 'video', length: 500, downloaded: 0, path: 'Fixture.mkv' };
  const removed = [];
  let free = RESERVE;
  const engine = {
    add: async (_source, { origin }) => { entry.origin = origin; return entry; },
    files: () => [file],
    magnetOf: () => magnet,
    remove: async (entry) => { removed.push(entry); },
    byInfoHash: () => entry,
    file: () => file,
  };
  const offline = new OfflineDownloads({ dataDir: dir, downloadDir: dir, engine, preloader: { claim() {} }, freeBytes: () => free });
  await assert.rejects(offline.add({ source: magnet, fileIndex: 2 }), { kind: 'notPlayable' });
  await assert.rejects(offline.add({ source: magnet, fileIndex: 0 }), { kind: 'storage' });
  assert.equal(offline.items.length, 0);
  assert.deepEqual(removed, [entry, entry]);
  entry.claimed = true;
  await assert.rejects(offline.add({ source: magnet, fileIndex: 0 }), { kind: 'storage' });
  assert.equal(removed.length, 2);
  free += 1000;
  assert.equal((await offline.add({ source: magnet, fileIndex: 0 })).added, true);
  assert.equal(removed.length, 2);
});

test('receiving all blocks is not enough until every piece is verified', () => {
  const file = { offset: 0, length: 32, downloaded: 32,
    _torrent: { pieceLength: 16, pieces: [null, {}], bitfield: { get: (index) => index === 0 } } };
  assert.equal(isVerifiedFile(file), false);
  file._torrent.bitfield.get = () => true;
  assert.equal(isVerifiedFile(file), true);
});

test('an explicit download persists and serves verified bytes after restart without its seeder', { timeout: 25_000 }, async (t) => {
  const { default: WebTorrent } = await import('webtorrent');
  const root = await mkdtemp(path.join(os.tmpdir(), 'torflix-offline-'));
  const downloadDir = path.join(root, 'files');
  const dataDir = path.join(root, 'data');
  await mkdir(downloadDir);
  let rig;
  let free = RESERVE + 1;
  // The fixture connects over loopback TCP only. Windows can reserve the matching UDP port.
  const seeder = new WebTorrent({ utp: false, tracker: false, dht: false, lsd: false, natUpnp: false, natPmp: false });
  const destroySeeder = () => new Promise((resolve) => seeder.destroyed ? resolve() : seeder.destroy(resolve));
  t.after(async () => {
    await rig?.stop();
    await destroySeeder();
    await rm(root, { recursive: true, force: true });
  });
  const bytes = wavFixture();
  const seeded = await new Promise((resolve) => seeder.seed(bytes, { name: 'Fixture.wav', private: true, path: root }, resolve));

  const managed = await managedCacheDir(dataDir, downloadDir);
  const start = async (legacy = false) => {
    const settings = new SettingsStore(dataDir, downloadDir);
    const library = new Library(dataDir);
    const resume = new ResumeStore(path.join(dataDir, 'resume'));
    const activeDir = legacy ? downloadDir : managed;
    const engine = new Engine({ utp: false, downloadDir: activeDir, legacyDir: legacy ? null : downloadDir, legacyHashes: new Set([seeded.infoHash]), settings, resume });
    const server = new StreamServer();
    await Promise.all([engine.start(), server.listen()]);
    engine.client.tracker = false;
    engine.client.lsd = false;
    engine.client.dht?.destroy();
    engine.client.dht = false;
    const streams = new Streams({ engine, server, library, settings });
    const offline = new OfflineDownloads({ dataDir, downloadDir, engine, preloader: { claim() {} }, freeBytes: () => free });
    const downloads = new Downloads({ engine, library, streams, settings, offline });
    const cache = new Cache({ managedDir: activeDir, engine, library, settings, offline });
    downloads.start();
    return { engine, streams, offline, downloads, cache, library, async stop() {
      downloads.stop();
      streams.stopAll();
      await server.close();
      await engine.destroy();
      await library.flush();
    } };
  };

  rig = await start(true);
  const source = seeded.magnetURI;
  const infoHash = seeded.infoHash;
  const entry = await rig.engine.add(null, { bytes: seeded.torrentFile, infoHash });
  const request = { source, infoHash, fileIndex: 0, pick: null, title: 'Synthetic offline audio', retention: 'permanent' };
  await assert.rejects(rig.offline.add(request), { kind: 'storage' });
  assert.equal(rig.offline.items.length, 0);
  free = RESERVE + 8 * 1024 * 1024;
  const result = await rig.offline.add(request);
  assert.equal(result.added, true);
  assert.equal((await rig.offline.add(request)).added, false);
  assert.equal(rig.library.queue.items.length, 0);
  await assert.rejects(rig.streams.start({ ...request, offlineOnly: true }), { kind: 'notDownloaded' });

  await waitFor(() => entry.bgSelected.has(0));
  assert.equal(entry.torrent.addPeer('127.0.0.1:' + seeder.torrentPort), true);
  await waitFor(() => rig.downloads.offlineItems()[0]?.progress?.state === 'complete');
  await waitFor(() => !rig.engine.byInfoHash(infoHash));
  await destroySeeder();
  // Preview cleanup in a later visit must preserve an unwatched permanent download.
  const savedFile = path.join(rig.engine.storagePath(infoHash), 'Fixture.wav');
  const preview = new Preloader({ engine: rig.engine, settings: rig.engine.settings, library: rig.library });
  try {
    await preview.preload({ link: source, infoHash, reason: 'title', owner: 'test' });
    await preview.cancel({ owner: 'test' });
    assert.deepEqual(await readFile(savedFile), Buffer.from(bytes));
  } finally {
    await preview.destroy();
  }
  const prefetch = new Prefetch({ engine: rig.engine });
  const prefetched = new Promise((resolve) => prefetch.once('prefetched', resolve));
  prefetch.request([{ key: infoHash, infoHash, link: source }]);
  await prefetched;
  await prefetch.reset();
  assert.deepEqual(await readFile(savedFile), Buffer.from(bytes));
  await rig.stop();
  rig = null;

  // Start the next version with the older flat file still in its former selected folder.
  const oldCopy = path.join(downloadDir, 'Fixture.wav');
  const unrelated = path.join(downloadDir, 'Unrelated.wav');
  await writeFile(oldCopy, bytes);
  await writeFile(unrelated, 'not part of the cached torrent');
  // A full cache trim before rediscovery must also respect the persistent offline entry.
  free = 1;
  rig = await start();
  await rig.cache.clear();
  await assert.rejects(access(oldCopy), { code: 'ENOENT' });
  await waitFor(() => rig.downloads.offlineItems()[0]?.progress?.state === 'complete');
  assert.equal(rig.engine.byInfoHash(infoHash), null, 'completed file stays dormant at startup');
  const playing = await rig.streams.start({ ...request, offlineOnly: true });
  assert.equal(rig.engine.byInfoHash(infoHash).torrent.discovery.tracker, undefined);
  const response = await fetch(playing.url);
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(bytes));
  assert.equal(rig.engine.byInfoHash(infoHash).torrent.numPeers, 0);
  assert.equal(await rig.offline.remove(result.item.id), true);
  assert.deepEqual(rig.downloads.offlineItems(), []);

  // A temporary selection expires in the cache without restarting the torrent.
  rig.streams.stopAll();
  const temporary = await rig.offline.add({ ...request, retention: undefined });
  assert.equal(temporary.item.retention, 'temporary');
  await waitFor(() => rig.downloads.offlineItems()[0]?.progress?.state === 'complete');
  const otherRoot = path.join(root, 'different-folder');
  const other = new OfflineDownloads({ dataDir, downloadDir: otherRoot, engine: {}, preloader: {} });
  assert.deepEqual(other.items, []);
  const original = new OfflineDownloads({ dataDir, downloadDir, engine: rig.engine, preloader: {} });
  assert.equal(original.items[0].id, temporary.item.id);
  const active = await rig.streams.start({ ...request, offlineOnly: true });
  const queued = { ...request, id: 'current', torrentName: null, sizeBytes: bytes.length };
  rig.library.saveQueue({ ...rig.library.queue, items: [queued], current: queued.id });
  rig.offline.items[0].completedAt = Date.now() - 8 * 24 * 60 * 60 * 1000;
  await rig.cache.enforce();
  assert.equal(rig.offline.items.length, 1, 'active stream protects its bytes');
  rig.streams.stop(active.streamId);
  await waitFor(() => !rig.engine.storageBusy(infoHash));
  await rig.cache.enforce();
  assert.equal(rig.offline.items.length, 1, 'the explicit playlist still owns the download after playback stops');
  rig.library.saveQueue({ ...rig.library.queue, items: [{ ...queued, playbackOnly: true }], current: queued.id });
  await rig.cache.enforce();
  assert.deepEqual(rig.downloads.offlineItems(), []);
  assert.deepEqual(rig.library.queue.items, []);
  await assert.rejects(access(path.join(rig.engine.storagePath?.(infoHash) ?? managed, 'Fixture.wav')), { code: 'ENOENT' });
  assert.equal(await readFile(unrelated, 'utf8'), 'not part of the cached torrent');
  assert.equal(rig.engine.byInfoHash(infoHash), null);
});

async function waitFor(predicate) {
  for (let elapsed = 0; elapsed < 5000; elapsed += 25) {
    if (predicate()) return;
    await delay(25);
  }
  assert.fail('The expected download state did not arrive.');
}

function wavFixture() {
  const wav = Buffer.alloc(44 + 160_000);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  for (let offset = 44; offset < wav.length; offset += 2) wav.writeInt16LE((offset % 36 - 18) * 400, offset);
  return wav;
}


test('failed settings and queue writes preserve the last accepted state', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'torflix-store-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const settings = new SettingsStore(root, root);
  const library = new Library(root);
  await mkdir(path.join(root, 'settings.json'));
  await mkdir(path.join(root, 'queue.json'));
  assert.throws(() => settings.update({ storage: { offlineRetention: 'permanent' } }));
  assert.equal(settings.settings.storage.offlineRetention, 'temporary');
  assert.throws(() => library.saveQueue({ ...library.loadQueue(), order: 'fastest' }));
  assert.equal(library.loadQueue().order, 'inOrder');
});

test('a downloaded episode keeps its file when its series gains a TVmaze ID', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'torflix-episode-id-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = { index: 0, path: 'Show.S01E01.mkv', kind: 'video', length: 1024 };
  const removed = [];
  const engine = {
    add: async (source) => ({ infoHash: source.repeat(40), torrent: { name: 'Show' }, origin: 'offline-probe' }),
    files: () => [file],
    magnetOf: (entry) => 'magnet:?xt=urn:btih:' + entry.infoHash,
    byInfoHash: () => null,
    remove: async (entry) => { removed.push(entry.infoHash); },
  };
  const options = { dataDir: root, downloadDir: root, engine, preloader: { claim() {} }, freeBytes: () => RESERVE + 8192 };
  const offline = new OfflineDownloads(options);
  const legacy = { series: 'Show', seriesKey: 'tv:show:2021', season: 1, episode: 1 };
  const identified = { ...legacy, seriesKey: 'tvmaze:41', tvmazeId: 41, year: 2021 };
  const first = await offline.add({ source: 'a', episode: legacy, retention: 'permanent' });
  const update = await offline.add({ source: 'b', episode: identified });
  assert.equal(update.added, false);
  assert.equal(update.item.id, first.item.id);
  assert.equal(update.item.infoHash, first.item.infoHash);
  assert.equal(update.item.retention, 'permanent');
  assert.equal(update.item.episode.tvmazeId, 41);
  assert.deepEqual(removed, ['b'.repeat(40)]);

  const restored = new OfflineDownloads(options);
  assert.deepEqual(restored.items, [update.item]);
  const season = await restored.addSeason({ ...legacy, episodes: [{ number: 1 }], copies: [],
    resolveEpisode: async () => [{ source: 'c' }] });
  assert.deepEqual(season, { added: 0, missing: [] });
  assert.equal((await restored.add({ source: 'c', episode: legacy })).added, false);
  assert.equal((await restored.add({ source: 'd', episode: { ...identified, seriesKey: 'tvmaze:42', tvmazeId: 42, year: 2022 } })).added, true);
  assert.deepEqual(restored.items.map(({ episode }) => episode.tvmazeId), [41, 42]);
});

test('a season queues matching pack files and individual copies, reporting gaps without duplicates', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'torflix-season-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const video = (index, path) => ({ index, path, kind: 'video', length: 1024 });
  const pack = { infoHash: 'a'.repeat(40), torrent: { name: 'Pack' }, files: [
    video(0, 'Show.S01E01.mkv'), video(1, 'Show.S01E03.mkv'), video(2, 'Show.S02E02.mkv'),
  ] };
  const single = { infoHash: 'b'.repeat(40), torrent: { name: 'Single' }, files: [video(0, 'episode.mkv')] };
  const wrong = { infoHash: 'c'.repeat(40), torrent: { name: 'Wrong' }, files: [
    video(0, 'Show.S01E03.mkv'), video(1, 'unlabelled.mkv'),
  ] };
  const tried = [];
  const engine = {
    add: async (source) => {
      tried.push(source);
      if (source === 'offline') throw new Error('No metadata');
      return source === 'pack' ? pack : source === 'wrong' ? wrong : single;
    },
    files: (entry) => entry.files,
    magnetOf: (entry) => 'magnet:?xt=urn:btih:' + entry.infoHash,
    byInfoHash: () => null,
  };
  const options = { dataDir: root, downloadDir: root, engine, preloader: { claim() {} }, freeBytes: () => RESERVE + 8192 };
  const offline = new OfflineDownloads(options);
  const lookedUp = [];
  const request = {
    series: 'Show', seriesKey: 'tv:show', season: 1,
    episodes: [1, 2, 3, 4].map((number) => ({ number, name: 'Episode ' + number })),
    copies: [{ source: 'pack', infoHash: pack.infoHash }],
    resolveEpisode: async (number) => {
      lookedUp.push(number);
      return number === 2 ? [{ source: 'offline' }, { source: 'wrong' }, { source: 'single', infoHash: single.infoHash }] : [];
    },
  };
  assert.deepEqual(await offline.addSeason(request), { added: 3, missing: [4] });
  assert.deepEqual(lookedUp, [2, 4]);
  assert.deepEqual(tried, ['pack', 'offline', 'wrong', 'single']);
  assert.deepEqual(offline.items.map((item) => [item.episode.episode, item.infoHash, item.fileIndex]),
    [[1, pack.infoHash, 0], [2, single.infoHash, 0], [3, pack.infoHash, 1]]);
  const restored = new OfflineDownloads(options);
  assert.deepEqual(restored.items, offline.items);
  assert.deepEqual(await restored.addSeason(request), { added: 0, missing: [4] });
  assert.deepEqual(await restored.addSeason({ ...request, episodes: [{ number: 4 }], copies: [],
    resolveEpisode: async () => [{ source: 'single', infoHash: single.infoHash }] }), { added: 0, missing: [4] });
  const insufficient = new OfflineDownloads({ ...options, dataDir: path.join(root, 'small'), freeBytes: () => RESERVE + 1024 });
  await assert.rejects(insufficient.addSeason(request), { kind: 'storage' });
  assert.deepEqual(insufficient.items, []);


});


test('completed permanent downloads are not reserved again before the engine reopens them', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'torflix-reserve-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entries = new Map(['old', 'new', 'next'].map((name, index) => [name, {
    infoHash: String(index + 1).repeat(40),
    torrent: { name },
    files: [{ index: 0, path: name + '.mkv', kind: 'video', length: 1024 }],
  }]));
  const engine = {
    add: async (source) => entries.get(source),
    files: (entry) => entry.files,
    magnetOf: (entry) => 'magnet:?xt=urn:btih:' + entry.infoHash,
    byInfoHash: () => null,
    storagePath: (hash) => path.join(root, '.torrents', hash),
    resume: { async saveMetadata() {}, async saveBitfield() {} },
  };
  let free = RESERVE + 2048;
  const options = { dataDir: root, downloadDir: root, engine, preloader: { claim() {} }, freeBytes: () => free };
  const offline = new OfflineDownloads(options);
  const first = await offline.add({ source: 'old', retention: 'permanent' });
  const oldPath = engine.storagePath(first.item.infoHash);
  await mkdir(oldPath, { recursive: true });
  await writeFile(path.join(oldPath, 'old.mkv'), Buffer.alloc(1024));
  await offline.persistReady(entries.get('old'), [first.item.id]);
  const restarted = new OfflineDownloads(options);
  assert.ok(restarted.items[0].completedAt > 0);
  free = RESERVE + 1024;
  assert.equal((await restarted.add({ source: 'new' })).added, true);
  await assert.rejects(restarted.add({ source: 'next' }), { kind: 'storage' });
  await rm(path.join(oldPath, 'old.mkv'));
  free = RESERVE + 2048;
  await assert.rejects(restarted.add({ source: 'next' }), { kind: 'storage' });
});

test('dormant checks use the chunk-store leaf and only eligible legacy locations', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'torflix-dormant-path-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cache = path.join(root, 'managed');
  await mkdir(cache);
  const infoHash = 'd'.repeat(40);
  const resume = new ResumeStore(path.join(root, 'resume'));
  await resume.ready;
  const engine = new Engine({ downloadDir: cache, legacyDir: root, resume });
  const offline = new OfflineDownloads({ dataDir: root, downloadDir: root, engine });
  const saved = { infoHash, completedAt: Date.now(), filePath: 'Films/Name?.mkv', sizeBytes: 8 };
  const file = path.join(engine.storagePath(infoHash), 'Films', 'Name.mkv');
  await mkdir(path.join(root, 'Films'));
  await writeFile(path.join(root, 'Films', 'Name.mkv'), Buffer.alloc(8));
  await writeFile(path.join(resume.dir, infoHash + '.torrent'), Buffer.from('fixture'));
  assert.equal(await offline.isSavedOnDisk(saved), false, 'unrelated same-size file in the selected directory');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, Buffer.alloc(8));
  assert.equal(await offline.isSavedOnDisk(saved), true);
  await rm(file);
  engine.legacyHashes.add(infoHash);
  assert.equal(await offline.isSavedOnDisk(saved), true, 'known pre-upgrade location');
  await mkdir(path.join(cache, '.imports'));
  await writeFile(path.join(cache, '.imports', infoHash), '');
  assert.equal(await offline.isSavedOnDisk(saved), false, 'a cleared import cannot use its former original');
});

test('large offline catalogues check files asynchronously with bounded workers and detect later removals', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'torflix-dormant-stats-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const offline = new OfflineDownloads({ dataDir: root, downloadDir: root, engine: { byInfoHash: () => null } });
  const now = Date.now();
  offline.items = Array.from({ length: 1000 }, (_, index) => ({
    id: String(index), filePath: 'film.mkv', completedAt: now, retention: 'permanent',
  }));
  let calls = 0;
  let active = 0;
  let peak = 0;
  let missing;
  offline.isSavedOnDisk = async (item) => {
    calls++;
    peak = Math.max(peak, ++active);
    await new Promise(setImmediate);
    active--;
    return item.id !== missing;
  };
  const pending = offline.refreshSavedFiles(now);
  assert.equal(offline.savedFileStatus(offline.items[0]), null);
  assert.ok(calls < offline.items.length);
  await pending;
  assert.equal(offline.savedFileStatus(offline.items[0]), true);
  await offline.refreshSavedFiles(now + 1000);
  assert.equal(calls, 1000);
  assert.ok(peak <= 8);
  missing = '0';
  await offline.refreshSavedFiles(now + 31_000);
  assert.equal(offline.savedFileStatus(offline.items[0]), false);
  assert.equal(offline.savedFileStatus(offline.items[1]), true);
});

test('recovery honours free space, playback pressure and the active torrent limit', async (t) => {
  const items = Array.from({ length: 4 }, (_, i) => ({ id: 'offline-' + i, infoHash: String(i).repeat(40),
    source: 'source-' + i, completedAt: 1, fileIndex: 0, filePath: 'Film.mkv', sizeBytes: 10 }));
  const started = [];
  let space = false;
  let playing = null;
  const downloads = new Downloads({
    engine: { entries: new Map(), byInfoHash: () => null, bySource: () => null, async add(source) { started.push(source); },
      totals: () => ({ downloadBps: 0, uploadBps: 0 }) },
    offline: { items, storageWaitReason: () => space ? null : 'storage', isExpired: () => false, savedFileStatus: () => false },
    streams: { active: () => playing }, settings: { settings: { bandwidth: { maxDownloads: 1 } } },
    library: { queue: { current: null, items: [] } },
  });
  t.mock.timers.enable({ apis: ['setInterval'] });
  t.after(() => downloads.stop());
  downloads.start();
  t.mock.timers.tick(1000);
  assert.ok(downloads.offlineItems().every((row) => row.progress.waitReason === 'storage'));
  assert.deepEqual(started, []);
  space = true;
  // The first download belongs to the same pack, but it is a different episode.
  playing = { entry: { infoHash: items[0].infoHash }, fileIndex: 1, file: { length: 100, downloaded: 0 },
    startedAt: Date.now(), firstFrameMs: null };
  t.mock.timers.tick(1000);
  assert.ok(downloads.offlineItems().every((row) => row.progress.waitReason === 'playback'));
  assert.deepEqual(started, []);
  playing = null;
  t.mock.timers.tick(1000);
  assert.deepEqual(started, [items[0].source]);
  assert.ok(downloads.offlineItems().slice(1).every((row) => row.progress.waitReason === 'limit'));
});

test('Play selects only its buffer until Download is pressed, including on upgraded profiles', (t) => {
  const infoHash = 'c'.repeat(40);
  const tfile = { index: 0, kind: 'video', length: 16, downloaded: 0, offset: 0, path: 'Film.mkv',
    select() { selections++; }, deselect() { deselections++; } };
  const torrent = { files: [tfile], bitfield: { get: () => false }, pieceLength: 16, pieces: [{}], wires: [] };
  tfile._torrent = torrent;
  const entry = { infoHash, torrent, bgSelected: new Set(), ready: true, claimed: true };
  const saved = { id: 'offline-job', infoHash, fileIndex: 0, source: 'film', sizeBytes: 16 };
  let space = true;
  let selections = 0;
  let deselections = 0;
  let playing = { entry, file: tfile, fileIndex: 0, firstFrameMs: null, startedAt: Date.now() };
  const offline = { items: [], storageWaitReason: () => space ? null : 'storage' };
  const queue = { current: null, items: [] };
  const bandwidth = { backgroundDownloads: false };
  const downloads = new Downloads({ offline, library: { queue }, streams: { active: () => playing },
    settings: { settings: { bandwidth } }, engine: { entries: new Map([[1, entry]]), byInfoHash: () => entry,
      files: () => [tfile], file: () => tfile, totals: () => ({ downloadBps: 0, uploadBps: 0 }) } });
  t.mock.timers.enable({ apis: ['setInterval'] });
  t.after(() => downloads.stop());
  downloads.start();
  const tick = () => t.mock.timers.tick(1000);
  tick();
  assert.equal(selections, 0, 'streaming alone uses bounded player requests');
  bandwidth.backgroundDownloads = true;
  tick();
  assert.equal(selections, 0, 'a legacy preference cannot turn Play into a full-file transfer');
  offline.items = [saved];
  tick();
  assert.equal(selections, 1, 'an explicit download selects the playing file');
  queue.items = [{ ...saved, fileIndex: null }];
  space = false;
  tick();
  assert.equal(deselections, 1);
  assert.equal(downloads.offlineItems()[0].progress.waitReason, 'storage');
  assert.equal(downloads.current().items[0].waitReason, 'storage');
  playing = null;
  torrent.pause = () => {};
  tick();
  assert.equal(selections, 1, 'the playlist cannot bypass the hold after playback stops');
  space = true;
  tick();
  assert.equal(selections, 2, 'a playlist row with the same ID cannot mask the explicit job');
  offline.items = [];
  tick();
  assert.equal(deselections, 2, 'removing the offline job leaves the playlist intact and stops full-file selection');
});

test('missing expired downloads release their reservation and leave the catalogue', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'torflix-expired-reservation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const settings = new SettingsStore(root, root);
  const engine = new Engine({ downloadDir: root, settings });
  const hash = 'e'.repeat(40);
  const saved = { id: 'expired', source: 'source', infoHash: hash, fileIndex: 0, torrentName: 'Old', title: 'Old',
    filePath: 'Old.mkv', sizeBytes: 2_000_000, completedAt: Date.now() - 8 * 86_400_000, retention: 'temporary', storageRoot: root };
  await writeFile(path.join(root, 'offline.json'), JSON.stringify({ items: [saved], current: null }));
  const offline = new OfflineDownloads({ dataDir: root, downloadDir: root, engine, preloader: { claim() {} }, freeBytes: () => RESERVE + 1_000_000 });
  engine.add = async () => ({ infoHash: 'a'.repeat(40), torrent: { name: 'New' } });
  engine.files = () => [{ index: 0, length: 100, kind: 'video', path: 'New.mkv' }];
  engine.magnetOf = (entry) => 'magnet:?xt=urn:btih:' + entry.infoHash;
  assert.equal((await offline.add({ source: 'new' })).added, true);
  const library = new Library(root);
  library.saveQueue({ items: [{ ...saved, id: 'played', playbackOnly: true }], current: 'played' });
  await new Cache({ managedDir: root, engine, library, settings, offline }).enforce();
  assert.deepEqual(offline.items.map((item) => item.title), ['New.mkv']);
  assert.equal(library.loadQueue().current, null);
  assert.equal(library.loadQueue().items.length, 0);
});

test('choosing a recovery folder durably binds unscoped downloads to the previous volume', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'torflix-volume-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = path.join(root, 'previous');
  const replacement = path.join(root, 'replacement');
  const items = ['temporary', 'permanent'].map((retention, i) => ({ id: 'old-' + i, source: 'source',
    infoHash: String(i + 1).repeat(40), fileIndex: 0, torrentName: 'File', title: 'File', sizeBytes: 128,
    retention, completedAt: Date.now(), filePath: 'File.mkv' }));
  await writeFile(path.join(root, 'offline.json'), JSON.stringify({ items }));
  const options = { dataDir: root, downloadDir: replacement, engine: {} };
  const recovered = new OfflineDownloads({ ...options, legacyDownloadDir: original });
  assert.deepEqual(recovered.items, []);
  assert.ok(recovered.otherRoots.every((item) => item.storageRoot === original));
  assert.deepEqual(new OfflineDownloads(options).items, []);
  assert.equal(new OfflineDownloads({ ...options, downloadDir: original }).items.length, 2);
});


test('an offline entry with a missing file is failed instead of waiting for peers forever', async (t) => {
  const item = { id: 'missing-file', infoHash: 'f'.repeat(40), fileIndex: 3, sizeBytes: 128 };
  const entry = { ready: true, torrent: { destroyed: true }, bgSelected: new Set() };
  const engine = {
    entries: new Map([[item.infoHash, entry]]), byInfoHash: () => entry, files: () => [],
    totals: () => ({ downloadBps: 0, uploadBps: 0 }),
  };
  const downloads = new Downloads({
    engine, offline: { items: [item], storageWaitReason: () => null },
    library: { queue: { current: null, items: [] } }, streams: { active: () => null },
    settings: { settings: { bandwidth: {} } },
  });
  t.after(() => downloads.stop());
  downloads.start();
  await waitFor(() => downloads.offlineItems()[0]?.progress);
  const progress = downloads.offlineItems()[0].progress;
  assert.equal(progress.state, 'failed');
  assert.equal(progress.error, 'This file is not in the torrent.');
  assert.equal(progress.retry, false);
});


test('native Android volume selection overrides old desktop-style folder settings only for Android', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'torflix-volume-settings-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previous = path.join(root, 'previous');
  const native = path.join(root, 'selected-volume');
  const first = new SettingsStore(root, native);
  first.update({ storage: { downloadDir: previous } });
  const desktop = new SettingsStore(root, native);
  const android = new SettingsStore(root, native, { managedVolume: true });
  assert.equal(desktop.activeDownloadDir, previous);
  assert.equal(android.activeDownloadDir, native);
  assert.equal(android.settings.storage.downloadDir, previous);
});

test('a failed metadata lookup releases its slot to a healthy torrent during backoff', async (t) => {
  const items = ['bad', 'healthy'].map((source, i) => ({ source, id: source, infoHash: String(i + 1).repeat(40), fileIndex: 0 }));
  const attempted = [];
  const downloads = new Downloads({
    engine: { entries: new Map(), byInfoHash: () => null, bySource: () => null,
      async add(source) { attempted.push(source); if (source === 'bad') throw Error('No metadata'); },
      totals: () => ({ downloadBps: 0, uploadBps: 0 }) },
    library: { queue: { items: [], current: null } }, streams: { active: () => null },
    offline: { items, storageWaitReason: () => null },
    settings: { settings: { bandwidth: { maxDownloads: 1 } } },
  });
  t.after(() => downloads.stop());
  t.mock.timers.enable({ apis: ['setInterval'] });
  downloads.start();
  t.mock.timers.tick(1000);
  await new Promise(setImmediate);
  t.mock.timers.tick(1000);
  assert.deepEqual(attempted, ['bad', 'healthy']);
  assert.equal(downloads.offlineItems()[0].progress.state, 'failed');
});

test('a large season uses one pack lookup, batches readiness writes, and atomically replaces a failed copy', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'torflix-long-season-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const episodes = Array.from({ length: 1001 }, (_, index) => ({ number: index + 1, name: 'Episode ' + (index + 1) }));
  const torrent = { name: 'Fixture', pieceLength: 16, pieces: episodes.map(() => null), bitfield: { get: () => true }, destroyed: true };
  const files = episodes.map(({ number }, index) => ({
    index, length: 16, downloaded: 16, offset: index * 16, path: 'Fixture.S01E' + number + '.mkv', kind: 'video', _torrent: torrent,
  }));
  const pack = { infoHash: 'a'.repeat(40), torrent, files, bgSelected: new Set(), ready: true };
  const replacement = { ...pack, infoHash: 'b'.repeat(40), files: [files[0]] };
  let lookups = 0;
  let mapWrites = 0;
  const engine = {
    entries: new Map([[pack.infoHash, pack]]),
    async add(source) { lookups++; return source === 'pack' ? pack : replacement; },
    files: (entry) => entry.files, file: (entry, i) => {
      const file = entry.files.find((file) => file.index === i);
      if (!file) throw Object.assign(new Error('Missing file'), { kind: 'noSuchFile' });
      return file;
    },
    byInfoHash(hash) { return this.entries.get(hash); },
    magnetOf: (entry) => 'magnet:?xt=urn:btih:' + entry.infoHash,
    totals: () => ({ downloadBps: 0, uploadBps: 0 }),
    resume: { async saveMetadata() {}, async saveBitfield() { mapWrites++; } },
  };
  const options = { dataDir: root, downloadDir: root, engine, preloader: { claim() {} }, freeBytes: () => RESERVE + 50_000 };
  const offline = new OfflineDownloads(options);
  const commands = createCommands({
    offline, settings: { settings: { storage: { offlineRetention: 'permanent' } } },
    titles: { findCopies: async () => ({ torrents: [{ link: 'pack', infoHash: pack.infoHash, season: 1, episode: null }] }) },
  }, {});
  const series = { key: 'tv:fixture', kind: 'tv', title: 'Fixture' };
  assert.deepEqual(await commands.downloadOffline({ seasonRequest: { series, season: 1, episodes } }), { added: 1001, missing: [] });
  assert.equal(lookups, 1);
  const downloads = new Downloads({ engine, offline, library: { queue: { items: [], current: null } },
    streams: { active: () => null }, settings: { settings: { bandwidth: {} } } });
  t.after(() => downloads.stop());
  t.mock.timers.enable({ apis: ['setInterval'] });
  downloads.start();
  t.mock.timers.tick(1000);
  await new Promise(setImmediate);
  downloads.stop();
  await offline.flush();
  assert.equal(mapWrites, 1);
  assert.ok(new OfflineDownloads(options).items.every((item) => item.completedAt));
  const first = offline.items[0];
  pack.files = files.slice(1);
  const request = { source: 'replacement', infoHash: replacement.infoHash, fileIndex: 0, title: 'Episode 1', episode: first.episode };
  const result = await commands.downloadOffline(request);
  assert.equal(result.added, true);
  assert.equal(result.item.infoHash, replacement.infoHash);
  assert.equal(offline.items.length, episodes.length);
  assert.equal(offline.items.some((item) => item.id === first.id), false);
  assert.equal((await commands.downloadOffline(request)).added, false);
});

test('a permanent download follows the managed cache through an alias, never a replacement drive', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'torflix-cache-binding-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const selected = path.join(root, 'drive');
  const alias = path.join(root, 'alias');
  await mkdir(selected);
  await symlink(selected, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const managed = await managedCacheDir(root, selected);
  const infoHash = 'a'.repeat(40);
  const item = { id: 'saved', source: 'source', infoHash, fileIndex: 0, torrentName: 'Film', title: 'Film',
    sizeBytes: 4, filePath: 'Film.mkv', storageRoot: path.toNamespacedPath(selected), retention: 'permanent' };
  const file = path.join(root, 'offline.json');
  await writeFile(file, JSON.stringify({ items: [item] }));
  const engine = new Engine({ downloadDir: await managedCacheDir(root, alias), legacyDir: alias });
  engine.migrateLegacyStorage = async () => {};
  const folder = engine.storagePath(infoHash);
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, 'Film.mkv'), 'film');
  const offline = new OfflineDownloads({ dataDir: root, downloadDir: alias, engine });
  assert.equal(offline.items[0].cacheRoot, managed);
  const cache = new Cache({ managedDir: managed, engine, offline, settings: new SettingsStore(root, alias), library: new Library(root) });
  assert.equal((await cache.usage()).reclaimableDownloads, 0);
  assert.equal((await cache.clear()).removedDownloads, 0);
  await rename(selected, path.join(root, 'disconnected'));
  await mkdir(selected);
  const replacement = await managedCacheDir(root, selected, { replaceMissing: true });
  assert.notEqual(replacement, managed);
  const reopen = () => new OfflineDownloads({ dataDir: root, downloadDir: selected, engine: { downloadDir: replacement } });
  assert.equal(reopen().items.length, 0);
  assert.equal(reopen().otherRoots.length, 1);
  await writeFile(file, JSON.stringify({ items: [item] }));
  assert.equal(reopen().items.length, 0, 'older catalogues also belong to the original drive');
});
