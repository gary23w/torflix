// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Library } from '../src/main/library.js';
import { createCommands } from '../src/main/commands.js';
import { identityOf, progressFor, Titles } from '../src/main/titles.js';
import { localWatchSnapshot, MAX_WATCH_RECORDS, syncedWatchHistory } from '../src/main/watch-history.js';
import { WatchSync, allowsWatchPeer } from '../src/main/watch-sync.js';
import { titleActions } from '../src/renderer/lib/title-actions.js';
import { continueWatching } from '../src/renderer/views/browse.js';
import { WatchSyncView } from '../src/renderer/views/watch-sync.js';
import './helpers/renderer-dom.js';

const networks = async () => [{ address: '127.0.0.1', netmask: '255.255.255.255' }];
const networkTimeout = () => ({ signal: AbortSignal.timeout(4500) });

const film = { kind: 'movie', key: 'movie:fixturefilm:2020', title: 'Fixture Film', year: 2020 };
const series = { kind: 'tv', key: 'tv:fixtureshow:2021', title: 'Fixture Show', year: 2021, tvmazeId: 42 };
const episode = { series: series.title, seriesKey: series.key, tvmazeId: 42, year: 2021, season: 2, episode: 4 };
const media = (hash, title, extra) => ({
  infoHash: hash.repeat(40), fileIndex: 0, source: 'magnet:?xt=urn:btih:' + hash.repeat(40),
  title, torrentName: title, filePath: 'fixture/cache/' + title, mediaKind: 'video', ...extra,
});
const tvFilm = media('a', 'Fixture.Film.2020.1080p.mkv');
const pcEpisode = media('b', 'Fixture.Show.2021.S02E04.720p.mp4', { episode });
const tvEpisode = media('c', 'Fixture.Show.2021.S02E04.1080p.mp4', { episode });
const played = (library, row, positionSecs, extra) => {
  library.opened(row);
  library.progress(row.infoHash, row.fileIndex, { positionSecs, durationSecs: 2400, watchedSecs: 3, ...extra });
};
const result = (sync, req) => progressFor(sync.history(), identityOf(req));

test('paired profiles exchange film and episode progress, resume local copies and reconnect', { timeout: 16_000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'torflix-watch-sync-'));
  const devices = [];
  t.after(async () => {
    for (const device of devices) await Promise.all([device.sync.close(), device.library.flush()]);
    await rm(root, { recursive: true, force: true });
  });
  const device = (label, offlineItems) => {
    const dataDir = path.join(root, label);
    const library = new Library(dataDir);
    const sync = new WatchSync({ dataDir, library, networks, offlineItems });
    const value = { dataDir, library, sync };
    devices.push(value);
    return value;
  };
  const offline = () => [{ ...tvEpisode, progress: { state: 'complete' } }];
  let tv = device('tv', offline);
  let pc = device('pc');
  const unpaired = device('unpaired');
  tv.sync.start();
  pc.sync.start();
  assert.equal(pc.sync.timer, null);
  played(tv.library, tvFilm, 1510);
  played(pc.library, pcEpisode, 782);

  const { invite: { codes: [code] } } = await tv.sync.makeInvite();
  assert.equal(tv.sync.timer, null, 'an invite only needs its expiry timer');
  const wrong = code.replace(/[0-9A-F]$/, (last) => last === '0' ? '1' : '0');
  await assert.rejects(unpaired.sync.connect(wrong), /Could not sync/);
  assert.equal(tv.sync.status().paired, false);
  assert.equal(unpaired.sync.history().length, 0);

  assert.equal((await pc.sync.connect(code)).online, true);
  for (const { sync } of [tv, pc]) {
    const timer = sync.timer;
    assert.ok(timer);
    sync.start();
    assert.equal(sync.timer, timer, 'starting twice keeps a single interval');
  }
  assert.equal(tv.sync.status().online, true);
  assert.equal(tv.sync.status().invite, null);
  await assert.rejects(unpaired.sync.connect(code), /Could not sync/, 'one invite connects one device');

  const filmProgress = result(pc.sync, film);
  assert.equal(filmProgress.resume.resumeSecs, 1510);
  assert.equal(filmProgress.resume.canReopen, false);
  const localCopy = { link: 'fixture film copy' };
  const filmAction = titleActions({ kind: 'movie', progress: filmProgress, best: localCopy }).primary;
  assert.equal(filmAction.label, 'Resume from 25:10');
  assert.deepEqual(filmAction.play, { kind: 'torrent', torrent: localCopy, positionSecs: 1510 });
  assert.equal(pc.library.list().length, 1, 'peer progress does not turn into a local file');

  const tvTitles = new Titles({
    browse: { titles: new Map() }, metadata: { peek: () => null }, library: tv.library, watchSync: tv.sync,
  });
  const episodeAction = titleActions({ kind: 'tv', progress: tvTitles.page(series).progress, episodes: [] }).primary;
  assert.equal(episodeAction.label, 'Resume S2 E4 from 13:02');
  assert.equal(episodeAction.play.positionSecs, 782);
  assert.equal(episodeAction.play.item.source, tvEpisode.source);
  assert.equal(episodeAction.play.item.offlineOnly, true);
  assert.equal((await tvTitles.episode(series, 2, 4)).fileIndex, tvEpisode.fileIndex);
  assert.deepEqual(continueWatching(tv.sync.history()).find((item) => item.kind === 'tv').resumeEpisode, { season: 2, episode: 4 });

  await Promise.all([tv.sync.close(), pc.sync.close(), tv.library.flush(), pc.library.flush()]);
  assert.equal(tv.sync.timer, null);
  assert.equal(pc.sync.timer, null);
  const saved = await readFile(path.join(pc.dataDir, 'watch-sync-peer.json'), 'utf8');
  assert.doesNotMatch(saved, /magnet:|fixture\/cache|infoHash|fileIndex/);
  tv = device('tv', offline);
  pc = device('pc');
  assert.equal(result(pc.sync, film).resume.resumeSecs, 1510, 'last exchange remains available before reconnection');

  await delay(15);
  played(pc.library, media('d', 'Fixture.Film.2020.720p.mp4'), 420);
  played(tv.library, tvEpisode, 2400, { ended: true });
  tv.sync.start();
  await tv.sync.listenPromise;
  const updated = once(pc.sync, 'status', networkTimeout());
  pc.sync.start();
  await updated;
  assert.equal(result(tv.sync, film).resume.resumeSecs, 420, 'a newer rewind beats an older, longer position');
  assert.equal(result(pc.sync, series).last.completed, true);
  assert.equal(continueWatching(pc.sync.history()).some((item) => item.kind === 'tv'), false);

  const liveUpdate = once(pc.sync, 'history', { signal: AbortSignal.timeout(10_000) });
  tv.library.progress(tvEpisode.infoHash, 0, { positionSecs: 333, durationSecs: 2400, watchedSecs: 2 });
  await liveUpdate;
  const replay = result(pc.sync, series).last;
  assert.equal(replay.completed, true, 'a rewatch keeps the completion record');
  assert.equal(replay.resumeSecs, 333, 'the next automatic exchange updates the running app');

  await pc.sync.disconnect();
  assert.equal(pc.sync.timer, null);
  assert.equal(pc.sync.status().paired, false);
  assert.equal(result(pc.sync, series).last.resumeSecs, 782, 'disconnect restores the local view of progress');
  await pc.sync.close();
  assert.equal(device('pc').sync.status().paired, false);
});

test('clearing history discards imported checkpoints across restarts and accepts new progress', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'torflix-clear-synced-history-'));
  const devices = [];
  t.after(async () => {
    for (const device of devices) await Promise.all([device.sync.close(), device.library.flush()]);
    await rm(root, { recursive: true, force: true });
  });
  const createDevice = (name) => {
    const dataDir = path.join(root, name);
    const library = new Library(dataDir);
    const sync = new WatchSync({ dataDir, library, networks });
    const device = { dataDir, library, sync };
    devices.push(device);
    return device;
  };
  const tv = createDevice('host');
  let pc = createDevice('client');
  const future = Date.now() + 60 * 60_000;
  const clock = t.mock.method(Date, 'now', () => future);
  try {
    played(tv.library, tvFilm, 210);
  } finally {
    clock.mock.restore();
  }
  played(pc.library, pcEpisode, 70);
  const { invite: { codes: [code] } } = await tv.sync.makeInvite();
  await pc.sync.connect(code);
  assert.equal(result(pc.sync, film).resume.resumeSecs, 210);

  const commands = createCommands({ library: pc.library, watchSync: pc.sync }, {});
  const localWrite = t.mock.method(pc.library, 'clear', async () => { throw new Error('Local save failed.'); });
  await assert.rejects(commands.libraryClear(), /Local save failed/);
  localWrite.mock.restore();
  assert.equal(result(pc.sync, film).resume.resumeSecs, 210, 'a failed local save leaves the imported history intact');
  const peerWrite = t.mock.method(pc.sync.historyStore, 'saveSync', () => { throw new Error('Peer save failed.'); });
  await assert.rejects(commands.libraryClear(), /Local watch history was cleared. Synced progress could not be cleared/);
  peerWrite.mock.restore();
  assert.deepEqual(pc.library.list(), []);
  assert.equal(result(pc.sync, film).resume.resumeSecs, 210);
  await commands.libraryClear();
  assert.deepEqual(await commands.continueHistory(), []);
  const stored = JSON.parse(await readFile(path.join(pc.dataDir, 'watch-sync-peer.json'), 'utf8'));
  assert.deepEqual(stored.rows, []);
  assert.equal(pc.sync.status().paired, true);
  assert.equal(tv.library.list()[0].positionSecs, 210);
  await pc.sync.close();

  pc = createDevice('client');
  assert.deepEqual(pc.sync.history(), []);
  await delay(15);
  played(tv.library, tvEpisode, 330);
  const synced = once(pc.sync, 'history', networkTimeout());
  pc.sync.start();
  await synced;
  assert.equal(result(pc.sync, series).last.resumeSecs, 330);
  assert.equal(result(pc.sync, film).resume, null, 'a clock correction does not bring back the cleared checkpoint');
});

test('only actual playback changes the portable checkpoint', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'torflix-checkpoint-'));
  const library = new Library(dir);
  t.after(async () => {
    await library.flush();
    await rm(dir, { recursive: true, force: true });
  });
  library.opened(pcEpisode);
  library.progress(pcEpisode.infoHash, 0, { positionSecs: 800, durationSecs: 2400, seek: true });
  assert.deepEqual(localWatchSnapshot(library.list()), [], 'an initial resume seek is not a viewing session');
  library.progress(pcEpisode.infoHash, 0, { positionSecs: 810, durationSecs: 2400, watchedSecs: 2 });
  const before = localWatchSnapshot(library.list());
  library.opened(pcEpisode);
  library.progress(pcEpisode.infoHash, 0, { positionSecs: 0, durationSecs: 2400 });
  assert.deepEqual(localWatchSnapshot(library.list()), before);
  library.progress(pcEpisode.infoHash, 0, { positionSecs: 450, durationSecs: 2400, seek: true, seekedDuringPlayback: true });
  assert.equal(localWatchSnapshot(library.list())[0].positionSecs, 450);
  await library.flush();
  assert.equal(localWatchSnapshot(new Library(dir).list())[0].positionSecs, 450);
});

test('a partial rewatch on another copy keeps the episode watched in the portable snapshot', () => {
  const finished = { ...pcEpisode, watchCheckpoint: { at: 1000, positionSecs: 2400, durationSecs: 2400, completed: true } };
  const rewatch = { ...tvEpisode, watchCheckpoint: { at: 2000, positionSecs: 333, durationSecs: 2400, completed: false } };
  const rows = localWatchSnapshot([finished, rewatch]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].at, 2000);
  assert.equal(rows[0].positionSecs, 333);
  assert.equal(rows[0].completed, true);
  assert.equal(rows[0].replaying, true);
  assert.equal(rewatch.watchCheckpoint.completed, false);
});

test('clearing a full peer history twice keeps unchanged episodes cleared', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'torflix-full-history-'));
  const rows = Array.from({ length: MAX_WATCH_RECORDS }, (_, i) => ({
    ...pcEpisode, fileIndex: i, episode: { ...episode, episode: i + 1 },
    watchCheckpoint: { at: 10000 - i, positionSecs: 20, durationSecs: 120 },
  }));
  const library = { revision: 0, list: () => rows };
  const tv = new WatchSync({ dataDir: path.join(root, 'tv'), library, networks });
  const client = () => new WatchSync({ dataDir: path.join(root, 'pc'), library: { list: () => [] }, networks });
  let pc = client();
  t.after(async () => {
    await Promise.all([tv.close(), pc.close()]);
    await rm(root, { recursive: true, force: true });
  });
  const { invite: { codes: [code] } } = await tv.makeInvite();
  await pc.connect(code);
  assert.equal(pc.remote.rows.length, MAX_WATCH_RECORDS);
  for (let i = 1; i <= 2; i++) {
    await pc.clearImportedHistory();
    await pc.close();
    library.revision++;
    rows[1500].watchCheckpoint.positionSecs += 10;
    pc = client();
    const synced = once(pc, 'history', networkTimeout());
    pc.start();
    await synced;
    assert.deepEqual(pc.remote.rows.map((row) => row.release.episode), [1501]);
  }
});

test('disconnect reports failed history removal, revokes the link and retries cleanup on restart', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'torflix-disconnect-'));
  const dataDir = path.join(root, 'pc');
  const tv = new WatchSync({ dataDir: path.join(root, 'tv'), library: new Library(path.join(root, 'tv')), networks });
  const client = () => new WatchSync({ dataDir, library: new Library(dataDir), networks });
  let pc = client();
  t.after(async () => {
    await Promise.all([tv.close(), pc.close(), tv.library.flush()]);
    await rm(root, { recursive: true, force: true });
  });
  played(tv.library, tvFilm, 210);
  const { invite: { codes: [code] } } = await tv.makeInvite();
  await pc.connect(code);
  await pc.historyStore.flush();
  assert.equal(pc.historyStore.loadSync().rows.length, 1);
  t.mock.method(pc.historyStore, 'save', async (_, options) => {
    if (options?.strict) throw new Error('Disk full');
    return false;
  });
  await assert.rejects(pc.disconnect(), /could not remove/i);
  assert.equal(pc.status().paired, false);
  assert.match(pc.status().issue, /could not remove/i);
  assert.deepEqual(pc.history(), []);
  await pc.close();
  pc = client();
  assert.equal(pc.status().paired, false);
  assert.deepEqual(JSON.parse(await readFile(path.join(dataDir, 'watch-sync-peer.json'), 'utf8')), {});
});

test('unpaired cleanup warnings stay visible until a newer clean status arrives', () => {
  const view = new WatchSyncView({});
  const warning = { revision: 2, paired: false, issue: 'Could not remove peer history.' };
  view.setStatus(warning);
  assert.equal(view.statusLine.hidden, false);
  assert.equal(view.statusLine.textContent, warning.issue);
  view.setStatus({ revision: 3, paired: false });
  view.setStatus(warning);
  assert.equal(view.statusLine.hidden, true);
});

test('a delayed sync warning takes over its alert without hiding unrelated errors', async () => {
  const view = new WatchSyncView({});
  const issue = 'Could not remove peer history.';
  await view.run(async () => { throw new Error(issue); });
  assert.equal(view.error.hidden, false);
  view.setStatus({ revision: 1, paired: false, issue });
  assert.equal(view.statusLine.textContent, issue);
  assert.equal(view.error.hidden, true);
  view.setStatus({ revision: 2, paired: false });
  assert.equal(view.statusLine.hidden, true);
  assert.equal(view.error.hidden, true);

  view.setStatus({ revision: 3, paired: false, issue });
  await view.run(async () => { throw new Error(issue); });
  assert.equal(view.error.hidden, true);
  await view.run(async () => { throw new Error('Invalid pairing code.'); });
  view.setStatus({ revision: 4, paired: false, issue });
  assert.equal(view.error.hidden, false);
});

test('sync checks both resume choices against the selected local cut', () => {
  const now = Date.now();
  const local = { ...tvFilm, watchCheckpoint: { at: now - 5000, positionSecs: 900, durationSecs: 6000 } };
  const remote = { release: film, at: now, positionSecs: 7200, durationSecs: 7800 };
  const offline = { ...tvFilm, progress: { state: 'complete' } };
  for (const downloads of [[], [offline]]) {
    for (const positionSecs of [5991, 6000, 7200]) {
      const history = syncedWatchHistory([local], [{ ...remote, positionSecs }], true, downloads);
      assert.equal(progressFor(history, identityOf(film)).resume.resumeSecs, 900);
      assert.equal(history[0].durationSecs, 6000);
      assert.equal(history[0].peerPositionSecs, null);
    }
    const [valid] = syncedWatchHistory([local], [{ ...remote, positionSecs: 5990 }], true, downloads);
    assert.equal(valid.positionSecs, 5990);
    assert.equal(valid.durationSecs, 6000);
    assert.equal(valid.peerPositionSecs, 5990);
  }
  const almostDone = { ...local, watchCheckpoint: { ...local.watchCheckpoint, at: now + 1, positionSecs: 5999 } };
  const [latest] = syncedWatchHistory([almostDone], [remote], true);
  assert.equal(latest.positionSecs, 5999);
  assert.equal(latest.peerPositionSecs, null);
  const [fresh] = syncedWatchHistory([], [remote], true, [{ ...offline, durationSecs: 6000 }]);
  assert.equal(fresh.positionSecs, 0);
  assert.equal(fresh.peerPositionSecs, null);
  const [finished] = syncedWatchHistory([local], [{ ...remote, completed: true }], true);
  assert.equal(finished.completed, true);
  assert.equal(finished.positionSecs, 6000);
  assert.equal(finished.peerPositionSecs, null);
});

test('a peer clock ahead of this device cannot silently replace a local checkpoint', () => {
  const now = Date.now();
  const local = { ...tvFilm, watchCheckpoint: { at: now - 5000, positionSecs: 900, durationSecs: 2400 } };
  const remote = { release: film, at: now + 600_000, positionSecs: 15, durationSecs: 2400 };
  const [skewed] = syncedWatchHistory([local], [remote], true);
  assert.equal(skewed.positionSecs, 900);
  assert.equal(skewed.peerPositionSecs, 15);
  const [rewound] = syncedWatchHistory([local], [{ ...remote, at: now }], true);
  assert.equal(rewound.positionSecs, 15);
  assert.equal(local.watchCheckpoint.positionSecs, 900);
});

test('routed watch sync requires opt-in and pins the authenticated private peer', () => {
  const local = [{ address: '192.168.5.2', netmask: '255.255.255.0' }];
  const peer = '10.1.1.2';
  assert.equal(allowsWatchPeer(peer, local, {}), false);
  assert.equal(allowsWatchPeer(peer, local, { routed: 'true' }), false);
  assert.equal(allowsWatchPeer(peer, local, { routed: true }), true);
  assert.equal(allowsWatchPeer(peer, local, { routed: true, peer }), true);
  assert.equal(allowsWatchPeer('192.168.5.3', local, { routed: true, peer }), false);
  for (const address of ['172.16.0.1', '172.31.255.1', '192.168.1.2']) {
    assert.equal(allowsWatchPeer(address, [], { routed: true }), true);
  }
  for (const address of ['127.0.0.1', '169.254.169.254', '172.32.0.1', '172.15.0.1', '192.169.0.1', '203.0.113.1', '::1', 'localhost']) {
    assert.equal(allowsWatchPeer(address, [], { routed: true }), false);
  }
});

test('sync settings validate the port and restrict routed invitations before pairing', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'torflix-network-'));
  const devices = ['host', 'other'].map((name) => {
    const dataDir = path.join(root, name);
    return new WatchSync({ dataDir, library: new Library(dataDir), networks });
  });
  const [host, other] = devices;
  t.after(async () => {
    await Promise.all(devices.map((sync) => sync.close()));
    await rm(root, { recursive: true, force: true });
  });
  for (const port of [1, 1023, 65536, -1, 5555.5, '5555']) {
    await assert.rejects(host.makeInvite(false, port), /TCP port/);
  }
  await assert.rejects(host.makeInvite(false, 0, '10.1.2.3'), /private IPv4/);
  await assert.rejects(host.makeInvite(true, 0, '203.0.113.2'), /private IPv4/);
  const { port } = await host.makeInvite();
  await assert.rejects(other.makeInvite(false, port), /in use/);
  assert.equal(other.status().invite, null);
  await host.disconnect();
  other.networks = async () => [{ address: '192.168.1.2', netmask: '255.255.255.0' }];
  const status = await other.makeInvite(true, port, '10.1.2.3');
  assert.equal(status.port, port);
  assert.equal(status.peer, '10.1.2.3');
  assert.equal(status.routed, true);
  assert.ok(status.invite.codes[0].startsWith('192.168.1.2:' + port + '/'));
  assert.equal(allowsWatchPeer('10.1.2.4', [], status), false);
  assert.equal(allowsWatchPeer('10.1.2.3', [], status), true);
  await other.disconnect();
  assert.equal(other.status().port, null);
  assert.equal(other.status().peer, null);
});
