// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import parseTorrent, { toTorrentFile } from 'parse-torrent';
import { Cache, diskBytes, managedCacheDir } from '../src/main/cache.js';
import { createCommands } from '../src/main/commands.js';
import { Downloads } from '../src/main/downloads.js';
import { Engine } from '../src/main/engine.js';
import { Library } from '../src/main/library.js';
import { OfflineDownloads } from '../src/main/offline-downloads.js';
import { ResumeStore } from '../src/main/resume.js';
import { SettingsStore } from '../src/main/settings.js';
import { StreamServer } from '../src/main/stream-server.js';
import { Streams } from '../src/main/streams.js';

const RESERVE = 256 * 1024 * 1024;
const FILE_SIZE = 16 * 1024;
const payload = Buffer.alloc(FILE_SIZE, 42);
const pieceHash = createHash('sha1').update(payload).digest();

// Only the free-space counter and incoming torrent discovery are simulated. The
// manifest, media files, catalogue, library and hash removal use their real paths.
async function setup(t, releases) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'torflix-watched-'));
  const dataDir = path.join(root, 'profile');
  const downloadDir = path.join(root, 'drive');
  await mkdir(downloadDir);
  const cacheDir = await managedCacheDir(dataDir, downloadDir);
  const resume = new ResumeStore(path.join(dataDir, 'resume'));
  const settings = new SettingsStore(dataDir, downloadDir);
  const library = new Library(dataDir);
  const engine = new Engine({ downloadDir: cacheDir, settings, resume });
  engine.parseTorrent = parseTorrent;
  const files = [];
  const rows = [];
  const now = Date.now();
  for (const [name, episodes] of Object.entries(releases)) {
    const info = { name, 'piece length': FILE_SIZE, pieces: Buffer.concat(episodes.map(() => pieceHash)),
      files: episodes.map((ep, i) => ({ length: FILE_SIZE, path: [ep.name ?? ('E' + (i + 1) + '.mkv')] })) };
    const torrentFile = toTorrentFile({ info, announce: [], urlList: [] });
    const { infoHash, files: manifest } = await parseTorrent(torrentFile);
    await resume.saveMetadata({ infoHash, torrentFile });
    for (const [i, ep] of episodes.entries()) {
      const filePath = manifest[i].path;
      const file = path.join(engine.storagePath(infoHash), filePath);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, payload);
      files.push({ path: file, bytes: diskBytes(statSync(file)) });
      if (ep.unlisted) continue;
      const id = name + '-' + i;
      const row = { id, infoHash, fileIndex: i, source: 'magnet:?xt=urn:btih:' + infoHash, title: id,
        torrentName: name, sizeBytes: FILE_SIZE, filePath, storageRoot: ep.elsewhere ? path.join(root, 'usb') : downloadDir,
        completedAt: ep.pending ? null : now - 120_000, retention: ep.retention ?? 'temporary' };
      if (ep.requestAge) row.requestedAt = now - ep.requestAge;
      if (!ep.streamOnly) rows.push(row);
      if (ep.history === 'missing') continue;
      const item = library.opened({ ...row, cacheRoot: cacheDir });
      library.progress(infoHash, i, { ended: ep.history !== 'partial', positionSecs: 30, durationSecs: 90 });
      if (item.completed) item.watchedAt = now - (ep.age ?? 20_000);
      if (ep.legacyHistory) delete item.watchedAt;
    }
  }
  const catalogue = path.join(dataDir, 'offline.json');
  await writeFile(catalogue, JSON.stringify({ items: rows }));
  const disk = { free: RESERVE };
  const offline = new OfflineDownloads({ dataDir, downloadDir, engine, settings, library, preloader: { claim() {} },
    freeBytes: () => {
      if (disk.free === null) throw new Error('Drive disconnected');
      return disk.free + files.reduce((bytes, file) => existsSync(file.path) ? bytes : bytes + file.bytes, 0);
    } });
  const cache = new Cache({ managedDir: cacheDir, engine, settings, offline, library });
  t.after(async () => {
    await Promise.all([offline.flush(), library.flush(), settings.flush()]);
    await rm(root, { recursive: true, force: true });
  });
  const enable = () => settings.update({ storage: { cleanWatchedOnLowSpace: true } });
  const check = async () => {
    const reason = offline.storageWaitReason();
    await offline.flush();
    return reason;
  };
  return { dataDir, downloadDir, disk, files, engine, library, settings, offline, cache, catalogue, rows, enable, check };
}

test('pressure clears finished streams with an empty offline catalogue and preserves unfinished siblings and history', async (t) => {
  const r = await setup(t, { Finished: [{ streamOnly: true }], Mixed: [{ streamOnly: true }, { streamOnly: true, history: 'partial' }] });
  r.enable();
  assert.equal(r.offline.items.length, 0);
  assert.equal(await r.check(), 'storage');
  assert.deepEqual(r.files.map((file) => existsSync(file.path)), [false, true, true]);
  assert.equal(r.library.list().length, 3);
  assert.equal(r.offline.lastWatchedCleanup.removedStreams, 1);
});

test('low space releases fully watched packs and preserves history, other drives and protected copies', async (t) => {
  const rig = await setup(t, {
    Watched: [{}, {}, { name: 'English.srt', unlisted: true }], Mixed: [{}, { history: 'partial' }],
    Permanent: [{}, { retention: 'permanent' }], Queued: [{}], Active: [{}], Pending: [{ pending: true }],
    NoHistory: [{ history: 'missing' }], DownloadedAgain: [{ age: 300_000 }], LegacyHistory: [{ legacyHistory: true }],
    UnlistedEpisode: [{}, { unlisted: true }], Elsewhere: [{ elsewhere: true }],
  });
  const { offline, library, disk, cache, files, rows, engine } = rig;
  assert.equal(rig.settings.settings.storage.cleanWatchedOnLowSpace, false);
  assert.equal(await rig.check(), 'storage');
  rig.enable();
  assert.equal(new SettingsStore(rig.dataDir, rig.downloadDir).settings.storage.cleanWatchedOnLowSpace, true);
  disk.free = null;
  assert.equal(await rig.check(), 'storageUnavailable');
  disk.free = RESERVE + 1;
  assert.equal(await rig.check(), null);
  assert.ok(files.every((file) => existsSync(file.path)));
  const cursor = { ...rows[0], id: 'last-played', played: true, playbackOnly: true };
  const queued = rows.find((row) => row.torrentName === 'Queued');
  library.saveQueue({ items: [cursor, { ...queued, infoHash: null, source: queued.source + '&dn=Queued' }], current: cursor.id });
  engine.entries.set(1, { infoHash: rows.find((row) => row.torrentName === 'Active').infoHash });
  disk.free = RESERVE;
  assert.equal(await rig.check(), 'storage');
  assert.deepEqual(files.filter((file) => !existsSync(file.path)).map((file) => path.basename(file.path)), ['E1.mkv', 'E2.mkv', 'English.srt']);
  assert.deepEqual(library.queue.items.map((item) => item.id), [queued.id]);
  assert.equal(library.get(cursor.infoHash, 0).completed, true);
  assert.deepEqual(offline.otherRoots.map((item) => item.id), ['Elsewhere-0']);
  assert.deepEqual(JSON.parse(await readFile(rig.catalogue)).items.map((item) => item.id).sort(),
    rows.filter((row) => row.torrentName !== 'Watched').map((row) => row.id).sort());
  assert.equal((await cache.usage()).lastWatchedCleanup.removedDownloads, 2);
});

test('single-file and season admission reserve space, use the oldest watched release and recheck concurrent requests', async (t) => {
  const rig = await setup(t, { Recent: [{ age: 10_000 }], Oldest: [{ age: 75_000 }] });
  rig.enable();
  const length = rig.files[0].bytes;
  assert.ok(length > 0);
  let size = length * 10;
  rig.disk.free = RESERVE + 1;
  const { engine, offline, library, settings } = rig;
  engine.add = async (_source, { infoHash }) => ({ infoHash, torrent: { name: 'Incoming' } });
  engine.files = () => [{ index: 0, kind: 'video', length: size, path: 'New.Show.S01E01.mkv' }];
  engine.magnetOf = (entry) => 'magnet:?xt=urn:btih:' + entry.infoHash;
  const commands = createCommands({ engine, library, settings, offline }, {});
  const request = (digit) => {
    const infoHash = digit.repeat(40);
    return { source: 'magnet:?xt=urn:btih:' + infoHash, infoHash };
  };
  await assert.rejects(commands.downloadOffline(request('a')), { kind: 'storage' });
  assert.ok(rig.files.every((file) => existsSync(file.path)), 'an impossible request leaves every watched release alone');
  size = length;
  const result = await offline.addSeason({ series: 'New Show', seriesKey: 'tv:new-show:', season: 1,
    episodes: [{ number: 1, name: 'One' }], copies: [request('a')], resolveEpisode: () => [] });
  assert.deepEqual(result, { added: 1, missing: [] });
  assert.deepEqual(rig.files.map((file) => existsSync(file.path)), [true, false]);
  assert.equal(offline.items.filter((row) => row.torrentName === 'Oldest').length, 0);
  const replies = await Promise.allSettled([commands.downloadOffline(request('b')), commands.downloadOffline(request('c'))]);
  assert.deepEqual(replies.map((reply) => reply.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(replies.find((reply) => reply.status === 'rejected').reason.kind, 'storage');
  assert.equal(offline.items.length, 2);
  assert.equal(offline.items.filter((row) => row.torrentName === 'Incoming').length, 2);
});

test('a failed catalogue write keeps watched media on disk for automatic and manual cleanup', async (t) => {
  const rig = await setup(t, { Saved: [{}] });
  rig.enable();
  const cursor = { ...rig.rows[0], id: 'last-played', played: true, playbackOnly: true };
  rig.library.saveQueue({ items: [cursor], current: cursor.id });
  let removals = 0;
  rig.library.on('expired-playback-row', () => removals++);
  const original = await readFile(rig.catalogue, 'utf8');
  t.mock.method(rig.offline.store, 'saveSync', () => { throw Object.assign(new Error('Profile is full'), { code: 'ENOSPC' }); });
  await rig.check();
  assert.equal(rig.offline.lastWatchedCleanup.failed, true);
  assert.equal(rig.library.queue.current, cursor.id);
  assert.equal(removals, 0);
  rig.library.saveQueue({ items: [], current: null });
  assert.equal((await rig.cache.clear()).removedDownloads, 0);
  assert.ok(existsSync(rig.files[0].path));
  assert.equal(rig.offline.items.length, 1);
  assert.equal(await readFile(rig.catalogue, 'utf8'), original);
});

test('end-of-playback during an explicit download counts and ambiguous manifests keep their files', async (t) => {
  const rig = await setup(t, {
    FinishedDuringTransfer: [{ requestAge: 180_000, age: 150_000 }],
    ChangedSubtitle: [{}, { name: 'English.srt', unlisted: true }],
    CaseAlias: [{ name: 'Episode.mkv' }, { name: 'EPISODE.mkv', unlisted: true }],
  });
  const sub = rig.files.find((file) => file.path.endsWith('.srt'));
  await writeFile(sub.path, 'locally edited subtitle');
  rig.enable();
  await rig.check();
  assert.equal(existsSync(rig.files[0].path), false);
  assert.ok(rig.files.slice(1).every((file) => existsSync(file.path)));
});

test('a download finishing during inspection releases its reservation before another file is deleted', async (t) => {
  const rig = await setup(t, { ExistingJob: [{ pending: true }], Old: [{}], Newer: [{}] });
  rig.enable();
  const { engine, offline, rows, files, disk } = rig;
  const length = files[1].bytes;
  disk.free = RESERVE + FILE_SIZE + 1;
  let downloaded = 0;
  const active = { ready: true, infoHash: rows[0].infoHash };
  engine.entries.set(1, active);
  engine.file = () => ({ length: FILE_SIZE, downloaded });
  engine.add = async (_source, { infoHash }) => ({ infoHash, torrent: { name: 'Incoming' } });
  engine.files = () => [{ index: 0, kind: 'video', length, path: 'Film.mkv' }];
  engine.magnetOf = (entry) => 'magnet:?xt=urn:btih:' + entry.infoHash;
  const parse = engine.parseTorrent;
  t.mock.method(engine, 'parseTorrent', async (metadata) => {
    if (!downloaded) {
      downloaded = FILE_SIZE;
      disk.free -= FILE_SIZE;
    }
    return parse(metadata);
  });
  assert.equal((await offline.add({ source: 'fixture', infoHash: 'e'.repeat(40) })).added, true);
  assert.equal(downloaded, FILE_SIZE);
  assert.equal(files.filter((file) => !existsSync(file.path)).length, 1);
});

test('an overlapping watched cleanup invalidates the size-cap measurement', async (t) => {
  const rig = await setup(t, { Watched: [{}], Unwatched: [{ history: 'missing' }] });
  const [watched, unwatched] = rig.files;
  // This pass needs to remove only one file. Watched cleanup wins the race to it.
  rig.settings.settings.storage.cacheLimitGb = (watched.bytes + unwatched.bytes / 2) / 1e9;
  const save = rig.offline.evictCached.bind(rig.offline);
  let overlapped = false;
  t.mock.method(rig.offline, 'evictCached', async (hash, remove) => {
    if (!overlapped) {
      overlapped = true;
      rig.settings.settings.storage.cleanWatchedOnLowSpace = true;
      await rig.check();
    }
    return save(hash, remove);
  });
  await rig.cache.enforce();
  assert.equal(overlapped, true);
  assert.equal(existsSync(watched.path), false);
  assert.equal(existsSync(unwatched.path), true);
});

test('a protection change during inspection cancels deletion while a failed unlink restores intact rows', async (t) => {
  const rig = await setup(t, { Rewatch: [{}], Locked: [{}] });
  rig.enable();
  const original = rig.engine.removeCachedStorage.bind(rig.engine);
  t.mock.method(rig.engine, 'removeCachedStorage', (hash, commit, inspect) => {
    if (hash === rig.rows[0].infoHash) {
      return original(hash, commit, async (dir) => {
        const ok = await inspect(dir);
        rig.library.progress(hash, 0, { positionSecs: 15, durationSecs: 90, watchedSecs: 15 });
        return ok;
      });
    }
    return original(hash, () => {
      assert.equal(commit(), true);
      throw Object.assign(new Error('File locked'), { code: 'EBUSY' });
    }, inspect);
  });
  await rig.check();
  assert.ok(rig.files.every((file) => existsSync(file.path)));
  assert.equal(rig.library.get(rig.rows[0].infoHash, 0).completed, true);
  assert.equal(rig.library.resumePosition(rig.rows[0].infoHash, 0), 15);
  assert.equal(rig.offline.lastWatchedCleanup.failed, true);
  assert.deepEqual(JSON.parse(await readFile(rig.catalogue)).items.map((item) => item.id).sort(), ['Locked-0', 'Rewatch-0']);
});

test('a leftover last-played cursor cannot redownload a reclaimed show after a restart', async (t) => {
  const rig = await setup(t, { Film: [{}] });
  rig.enable();
  await rig.check();
  const row = { ...rig.rows[0], id: 'last', playbackOnly: true };
  rig.library.saveQueue({ items: [row], current: row.id });
  const add = t.mock.method(rig.engine, 'add', async () => { throw new Error('Unexpected download'); });
  const scheduler = new Downloads({ engine: rig.engine, settings: rig.settings, streams: { active: () => null },
    library: rig.library, offline: rig.offline });
  t.mock.timers.enable({ apis: ['setInterval'] });
  scheduler.start();
  try {
    t.mock.timers.tick(1000);
    assert.equal(add.mock.callCount(), 0);
    assert.equal(scheduler.current().items[0].state, 'queued');
  } finally {
    scheduler.stop();
  }
});

test('a verified offline stream keeps its media until close and its history after cleanup', { timeout: 15_000 }, async (t) => {
  const { default: WebTorrent } = await import('webtorrent');
  const rig = await setup(t, { Offline: [{ history: 'missing' }] });
  const { engine, offline, library, settings } = rig;
  // The fixture serves verified pieces from disk without peers.
  engine.client = new WebTorrent({ dht: false, tracker: false, lsd: false, utp: false, natUpnp: false, natPmp: false });
  const server = new StreamServer();
  const streams = new Streams({ engine, server, library, settings });
  const commands = createCommands({ engine, streams, offline, settings, library, preloader: { status: () => null, claim() {} } }, {});
  try {
    await server.listen();
    const item = rig.rows[0];
    const play = await commands.startStream({ ...item, offlineOnly: true });
    assert.deepEqual(Buffer.from(await (await fetch(play.url)).arrayBuffer()), payload);
    commands.reportPlayback(play.streamId, { ended: true, positionSecs: 90, durationSecs: 90 });
    rig.enable();
    assert.equal(await rig.check(), 'storage');
    assert.ok(existsSync(rig.files[0].path), 'the stream still has the file open');
    commands.stopStream(play.streamId);
    await engine.remove(engine.byInfoHash(item.infoHash));
    offline.storageWaitReason(Date.now() + 60_000);
    await offline.flush();
    assert.equal(existsSync(rig.files[0].path), false);
    assert.deepEqual(offline.items, []);
    await library.flush();
    assert.equal(new Library(rig.dataDir).get(item.infoHash, 0).completed, true);
  } finally {
    streams.stopAll();
    await server.close();
    await engine.destroy();
  }
});
