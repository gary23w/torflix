// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyIdentity, sameTitle, otherCopies, sendsNothing, NO_DATA_MS, NO_DATA_BYTES } from '../src/shared/copies.js';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import * as Q from '../src/renderer/lib/queue.js';
import { episodeFile, episodeOf } from '../src/shared/episodes.js';
import { tvCopies } from '../src/android/tv-copies.js';
import { parseRelease } from '../src/shared/release.js';
import { rememberPlayback, recentPlayback, retryChoice } from '../src/renderer/lib/recent-playback.js';
import { parseQuality } from '../src/shared/quality.js';

const same = (a, b) => sameTitle(copyIdentity(a), copyIdentity(b));

test('copies of one film match however the release spells it; other films do not', () => {
  assert.ok(same('Runner.2026.2160p.AMZN.WEB-DL.DDP5.1.H.265-KyoGo.mkv', 'Runner 2026 1080p WEBRip x264-GRP'));
  assert.ok(same('Spider-Man.Brand.New.Day.2026.MULTi.TRUEFRENCH.2160p.4Klight.HDR.DV.WEB-DL.H265-Slay3R.mkv', 'Spider Man Brand New Day (2026) [2160p] [4K] [WEB] [5.1] [YTS.GG - YTS.BZ]'));
  assert.ok(same('Runner.2026.2160p.WEB-DL', 'Runner.1080p.WEB-DL')); // a copy without a year is taken at its word
  assert.ok(!same('Runner.2026.2160p.WEB-DL', 'Runner.2019.1080p.BluRay')); // a remake is another film
  assert.ok(!same('Runner.2026.2160p.WEB-DL', 'The.Runner.2026.1080p.WEB-DL'));
});

test('in a browser, a copy the browser cannot decode is never the next copy', () => {
  const web = (title, seeders) => ({ ...copy(title, seeders), quality: parseQuality(title, 'Movies', 4e9, null, { audioConverts: true, browser: true }) });
  const found = otherCopies('Resident.Evil.2026.1080p.WEBRip.10Bit.DDP5.1.x265-NeoNoir', [
    web('Resident.Evil.2026.2160p.iT.WEB-DL.DV.HDR10+.DDP.5.1.Atmos.H.265-FLUX', 9000),
    web('Resident Evil 2026 2160p WEB-DL', 5000),
    web('Resident.Evil.2026.1080p.BluRay.HEVC.x265.5.1-BONE', 4000),
    web('Resident.Evil.2026.1080p.WEB-DL.Hi10P.x264', 3000),
    web('Resident.Evil.2026.1080p.WEBRip.x264.AAC-YTS', 800),
    web('Resident.Evil.2026.2160p.WEB-DL.AV1.10bit.Opus', 300),
  ]);
  assert.deepEqual(found.map((c) => c.title), ['Resident.Evil.2026.1080p.WEBRip.x264.AAC-YTS', 'Resident.Evil.2026.2160p.WEB-DL.AV1.10bit.Opus']);
  // The desktop player takes them all.
  assert.equal(parseQuality('Resident.Evil.2026.1080p.BluRay.HEVC.x265.5.1-BONE', 'Movies', 4e9).playable, 'unlikely');
});

test('copies of a series match by episode; a season pack matches only packs', () => {
  assert.ok(same('Cyberpunk.Edgerunners.S02E10.1080p.NF.WEB-DL.DDP5.1.H.264-VARYG.mkv', 'Cyberpunk Edgerunners S02E10 720p WEB x265'));
  assert.ok(!same('Cyberpunk.Edgerunners.S02E10.1080p', 'Cyberpunk.Edgerunners.S02E09.1080p'));
  assert.ok(!same('Cyberpunk.Edgerunners.S02E10.1080p', 'Cyberpunk.Edgerunners.S02.1080p.NF.WEB-DL'));
  assert.ok(same('Cyberpunk.Edgerunners.S02.1080p.NF.WEB-DL', 'Cyberpunk Edgerunners S02 2160p'));
  assert.ok(!same('Cyberpunk.Edgerunners.S02E10.1080p', 'Cyberpunk.Edgerunners.2026.1080p')); // a film of that name is not the episode
});

const copy = (title, seeders, extra = {}) => ({
  title,
  link: `magnet:?xt=urn:btih:${title.length.toString(16).padStart(40, '0')}`,
  infoHash: extra.infoHash ?? title.replace(/[^a-z0-9]/gi, '').toLowerCase().padEnd(40, '0').slice(0, 40),
  seeders,
  peers: 0,
  sizeBytes: extra.sizeBytes ?? 4e9,
  quality: parseQuality(title, 'Movies', extra.sizeBytes ?? 4e9, null, { audioConverts: true }),
  ...extra,
});

test('other copies: same film only, untried, seeded and playable, best first', () => {
  const playing = 'Hope.2026.1080p.WEBRip.Korean.10Bit.DDP5.1.x265-NeoNoir.mkv';
  const a = copy('Hope.2026.1080p.WEB-DL.H264.AAC-GRP', 900);
  const b = copy('Hope.2026.2160p.WEB-DL.DDP5.1.HEVC-GRP', 40);
  const tried = copy('Hope.2026.720p.WEB.x264-OLD', 5000);
  const list = [
    b,
    a,
    tried,
    copy('Hope.2026.1080p.HDCAM.x264', 3000), // a camera copy
    copy('Hope.2026.1080p.WEB.x264-DEAD', 0), // no seeders
    copy('Hope.2026.1080p.WEB.x264-NOLINK', 50, { link: null }),
    copy('Hope.2026.1080p.WEB.x264.avi', 800), // needs the full player
    copy('Hopeless.2026.1080p.WEB-DL.H264', 9000), // another film
    { ...copy('Hope (2026) Original Soundtrack FLAC', 7000), quality: parseQuality('Hope (2026) Original Soundtrack FLAC', 'Audio', 3e8) }, // its soundtrack
    { ...a }, // a duplicate
  ];
  const out = otherCopies(playing, list, new Set([tried.infoHash]));
  assert.deepEqual(out.map((c) => c.title), [a.title, b.title]);
  assert.deepEqual(otherCopies('nothing parsable', list), []);
});

test('a copy sends nothing: no frame and almost no bytes after the wait', () => {
  assert.equal(sendsNothing({ elapsedMs: NO_DATA_MS - 1, firstFrame: false, receivedBytes: 0 }), false);
  assert.equal(sendsNothing({ elapsedMs: NO_DATA_MS, firstFrame: false, receivedBytes: 0 }), true);
  assert.equal(sendsNothing({ elapsedMs: NO_DATA_MS * 3, firstFrame: false, receivedBytes: NO_DATA_BYTES - 1 }), true);
  assert.equal(sendsNothing({ elapsedMs: NO_DATA_MS * 3, firstFrame: false, receivedBytes: NO_DATA_BYTES }), false); // slow, but sending
  assert.equal(sendsNothing({ elapsedMs: NO_DATA_MS * 3, firstFrame: true, receivedBytes: 0 }), false); // playing from disk
});


test('automatic pack switches and Undo retain the episode across different file indices', () => {
  const app = readFileSync(new URL('../src/renderer/app.js', import.meta.url), 'utf8');
  const undoHandler = app.slice(app.indexOf('function undoQueue('), app.indexOf('// ----- playback -----'));
  const handler = undoHandler + app.slice(app.indexOf('function switchCopy('), app.indexOf('function seriesNext('));
  const name = 'Fixture.Show.S01.1080p.WEB-DL';
  const first = Q.makeItem({ source: 'first', title: name, torrentName: name, infoHash: 'a'.repeat(40) });
  const other = { title: name, infoHash: 'b'.repeat(40), link: 'other', quality: parseQuality(name), seeders: 3 };
  // A previously queued episode of the replacement pack must not override the selection.
  const wrong = { ...Q.makeItem(Q.torrentSpec(other)), fileIndex: 7 };
  const queue = { items: [first, wrong], current: first.id };
  const state = { queue, torrents: [] };
  const run = { tried: new Set(), switches: 0, start: { pick: { season: 1, episode: 1 }, positionSecs: 24 } };
  const plays = [];
  let undo;
  const switchCopy = runInNewContext(handler + '\nswitchCopy', {
    Q, parseRelease, episodeOf, otherCopies, NO_DATA_MS, MAX_SWITCHES: 3, state, copyRun: run,
    settings: () => ({ playback: { switchDeadCopies: true } }),
    browseView: { knownTorrents: () => [other] }, titleView: { knownTorrents: () => [] }, searchView: { knownResults: () => [] },
    shortName: (name) => name, toast: (_, options) => { if (options?.onAction) undo = options.onAction; },
    saveQueue: (value) => { state.queue = value; }, playItem: (item, _, options) => plays.push({ item, start: options.start }),
  });
  switchCopy(first, 'timeout');
  const switched = state.queue;
  state.queue = { ...switched, items: [...switched.items, Q.makeItem({ source: 'later', title: 'Later' })] };
  undo();
  assert.equal(state.queue.items.at(-1).source, 'later');
  assert.equal(plays.length, 1);
  state.queue = switched;
  undo();
  assert.deepEqual(plays.map((p) => p.item.source), ['other', 'first']);
  for (const { item, start } of plays) {
    assert.equal(item.fileIndex, null);
    assert.equal(start.positionSecs, 24);
    const files = [
      { kind: 'video', path: 'S01E07.mkv', index: 7, length: 4000 },
      { kind: 'video', path: 'S01E01.mkv', index: item === first ? 1 : 3, length: 500 },
    ];
    assert.equal(episodeFile(files, start.pick.season, start.pick.episode).index, item === first ? 1 : 3);
  }

  // A direct Files selection can recover the episode from a season folder.
  first.fileIndex = 0;
  state.torrents = [{ infoHash: first.infoHash, files: [{ index: 0, path: 'Season 1/03 - Example.mkv' }] }];
  Object.assign(run, { start: null, tried: new Set(), keep: false, switches: 0 });
  switchCopy(first, 'timeout');
  assert.equal(plays.at(-1).start.pick.episode, 3);
  state.torrents = [];
  Object.assign(run, { start: null, tried: new Set(), keep: false, switches: 0 });
  switchCopy(first, 'timeout');
  assert.equal(plays.length, 3);
});

test('an exact episode can switch between a pack and a single, never a remake or another episode', () => {
  const pick = { season: 2, episode: 4 };
  const single = copy('Fixture.2018.S02E04.1080p.x264', 40);
  const pack = copy('Fixture.2018.S02.720p.x264', 20);
  const wrong = [copy('Fixture.2018.S02E05.1080p.x264', 90), copy('Fixture.2022.S02.1080p.x264', 80)];
  assert.deepEqual(otherCopies(pack.title, [single, ...wrong], new Set(), 2018, '', pick), [single]);
  assert.deepEqual(otherCopies(single.title, [pack, ...wrong], new Set(), 2018, '', pick), [pack]);
  assert.deepEqual(otherCopies(single.title, [pack], new Set([pack.infoHash]), 2018, '', pick), []);
  assert.deepEqual(otherCopies('Film.2024.1080p', [copy('Film.2024.Extended.1080p', 50)]), []);
});

test('Undo takes the live position from the replacement, including a seek back to zero', async () => {
  const app = readFileSync(new URL('../src/renderer/app.js', import.meta.url), 'utf8');
  const handler = app.slice(app.indexOf('function positionOf('), app.indexOf('function seriesNext('));
  for (const seconds of [35.074, 0, null]) {
    const first = Q.makeItem(Q.torrentSpec(copy('Fixture.S01E03.720p.x264', 30)));
    const alternate = copy('Fixture.S01E03.480p.x264', 20);
    const state = { queue: Q.queueForPlayback({ items: [] }, first), torrents: [], playing: { itemId: first.id, info: {} } };
    const run = { tried: new Set(), switches: 0, start: { fromStart: true } };
    const player = { video: { currentTime: 12.214 }, firstFrameSeen: seconds !== null };
    const plays = [];
    const switchCopy = runInNewContext(handler + '\nswitchCopy', {
      Q, parseRelease, episodeOf, otherCopies, MAX_SWITCHES: 3, state, copyRun: run, player,
      settings: () => ({ playback: { switchDeadCopies: true } }),
      browseView: { knownTorrents: () => [alternate] }, titleView: { knownTorrents: () => [] }, searchView: { knownResults: () => [] },
      shortName: (name) => name, toast() {}, copyNotice() {},
      playItem(item, queue, { start }) {
        plays.push({ item, start });
        state.queue = queue;
        state.playing = { itemId: item.id, info: { infoHash: item.infoHash } };
        return { state: 'opened' };
      },
    });
    await switchCopy(first, 'manual', state.queue, { manual: true, positionSecs: 12.214 });
    player.video.currentTime = seconds ?? 0;
    await run.undo();
    assert.equal(plays[0].start.positionSecs, 12.214);
    assert.equal(plays[1].item.infoHash, first.infoHash);
    assert.equal(plays[1].start.positionSecs, seconds ?? 12.214);
    assert.equal(plays[1].start.fromStart, seconds === 0);
  }
});

test('manual switching keeps the live timestamp and leaves the queue alone on a failed open', async () => {
  const app = readFileSync(new URL('../src/renderer/app.js', import.meta.url), 'utf8');
  const first = { ...Q.makeItem({ ...Q.torrentSpec(copy('Fixture.S02.1080p.x264', 30)), fileIndex: 7 }), playbackOnly: true };
  const alternate = copy('Fixture.S02E04.720p.x264', 20);
  const info = { filePath: 'Season 2/04 - Fourth.mkv', offlineOnly: true };
  const queue = Q.queueForPlayback({ items: [] }, first);
  const state = { playing: { itemId: first.id, info }, queue, torrents: [] };
  const run = { tried: new Set(), switches: 0, keep: true, start: { positionSecs: 10, offlineOnly: true } };
  let request;
  const switchCopy = runInNewContext(app.slice(app.indexOf('function switchCopy('), app.indexOf('function seriesNext(')) + '\nswitchCopy', {
    Q, parseRelease, episodeOf, otherCopies, MAX_SWITCHES: 3, state, copyRun: run,
    settings: () => ({ playback: { switchDeadCopies: false } }), copyNotice() {},
    browseView: { knownTorrents: () => [alternate] }, titleView: { knownTorrents: () => [] }, searchView: { knownResults: () => [] },
    playItem: async (item, _, options) => { request = { item, ...options }; return { state: 'failed' }; },
  });
  assert.equal(switchCopy(first, 'stall'), false);
  await switchCopy(first, 'manual', queue, { manual: true, positionSecs: 986.5 });
  assert.equal(request.start.positionSecs, 986.5);
  assert.equal(request.start.expectedEpisode.episode, 4);
  assert.equal(request.start.offlineOnly, false);
  assert.equal(request.item.playbackOnly, true);
  assert.equal(run.start.offlineOnly, true);
  assert.equal(state.queue, queue);
});

test('a recent failure affects one episode locally and expires without changing the provider list', () => {
  const pack = copy('Fixture.2018.S02.720p.x264', 20);
  const single = copy('Fixture.2018.S02E04.1080p.x264', 40);
  const other = copy('Fixture.2018.S02E05.1080p.x264', 90);
  const candidates = Object.freeze([other, single, pack]);
  const episode = { season: 2, episode: 4, year: 2018 };
  const info = { kind: 'video', infoHash: pack.infoHash, episode };
  const spec = Q.torrentSpec(pack);
  const now = performance.now();
  rememberPlayback(info, 'failed', now);
  assert.equal(retryChoice(spec, { episode }, () => candidates), single);
  assert.equal(retryChoice(spec, { episode, offlineOnly: true }, () => candidates), null);
  assert.equal(retryChoice(spec, { episode: { ...episode, episode: 5 } }, () => candidates), null);
  assert.equal(recentPlayback(pack.infoHash, episode, now + 600_000), null);
  rememberPlayback(info, 'started');
  assert.equal(retryChoice(spec, { episode }, () => candidates), null);
});

test('a failed film choice cannot change edition or replace a manual offline file', () => {
  const film = copy('Fixture.2024.720p.x264', 20);
  const info = { kind: 'video', infoHash: film.infoHash };
  rememberPlayback({ ...info, offlineOnly: true }, 'failed');
  assert.equal(recentPlayback(film.infoHash), null);
  rememberPlayback(info, 'failed');
  const spec = Q.torrentSpec(film);
  const next = copy('Fixture.2024.1080p.x264', 30);
  assert.equal(retryChoice(spec, null, () => [copy('Fixture.2020.1080p.x264', 90), copy('Fixture.1080p.x264', 80)]), null);
  assert.equal(retryChoice(spec, null, () => [next]), next);
});

test('native TV switches stay on the selected episode and only a manual retry searches', async () => {
  const next = copy('Fixture.S01E03.480p.x264', 20);
  let searches = 0;
  const ctx = { settings: { settings: { search: {} } }, search: { async quick(query) {
    searches++;
    assert.equal(query, 'Fixture S01E03');
    return { results: [next] };
  } } };
  const req = { name: 'Fixture.S01E03.720p.x264', tried: [], candidates: [copy('Fixture.S01E04.1080p.x264', 99)] };
  assert.deepEqual(await tvCopies(ctx, req), []);
  assert.equal(searches, 0);
  const [match] = await tvCopies(ctx, { ...req, manual: true });
  assert.equal(match.source, next.link);
  assert.equal(match.pick, null);
  assert.equal(match.replacing, true);
  assert.deepEqual(match.expectedEpisode, { season: 1, episode: 3 });
  const [pack] = await tvCopies(ctx, { ...req, candidates: [copy('Fixture.S01.720p.x264', 20)] });
  assert.deepEqual(pack.pick, match.expectedEpisode);
  assert.equal(searches, 1);
  assert.deepEqual(await tvCopies(ctx, { ...req, tried: [next.infoHash], candidates: [next] }), []);
  assert.deepEqual(await tvCopies(ctx, { ...req, tried: ['a', 'b', 'c', 'd'], candidates: [next] }), []);
});
