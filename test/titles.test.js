// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Title pages: episodes inside packs, what was watched of a title, which copy plays an
// episode, the page's main buttons, and its place in the history.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { episodeOf, episodeFile, episodeTag } from '../src/shared/episodes.js';
import { Titles, progressFor, episodeChoice, identityOf } from '../src/main/titles.js';
import { cardMeta, groupResults } from '../src/main/browse.js';
import { otherCopies } from '../src/shared/copies.js';
import { Library, emptyQueue } from '../src/main/library.js';
import { fromKnaben } from '../src/main/indexers.js';
import { SearchError, SearchService } from '../src/main/search.js';
import { makeItem, torrentSpec } from '../src/renderer/lib/queue.js';
import { Streams } from '../src/main/streams.js';
import { createCommands } from '../src/main/commands.js';
import { OfflineDownloads } from '../src/main/offline-downloads.js';
import { titleActions, nextEpisode } from '../src/renderer/lib/title-actions.js';
import { same } from '../src/renderer/lib/nav.js';
import { continueWatching } from '../src/renderer/views/browse.js';

const video = (index, path, length = 1e9) => ({ index, path, length, kind: 'video' });

test('a multi-season root uses the nearest explicit season and never infers season one from a range', () => {
  const files = [video(0, 'Show S01-S03/Season 1/01 - One.mkv', 10),
    video(1, 'Show S01-S03/Season 2/Disk 1/01 - Two.mkv', 20)];
  assert.equal(episodeFile(files, 1, 1).index, 0);
  assert.equal(episodeFile(files, 2, 1).index, 1);
  assert.equal(episodeOf('Show S01-S03/01 - Ambiguous.mkv'), null);
  assert.equal(episodeOf('Show Season 1-3/01.mkv'), null);
  for (const quality of ['1080p', '2020', '4K', '10-bit', '24 fps', '720 x 480']) {
    assert.deepEqual(episodeOf('Show/Season 2 - ' + quality + '/03 - Third.mkv'), { season: 2, episode: 3 });
  }
  assert.deepEqual(episodeOf('Show S01E01-S01E07/04 - Fourth.mkv'), { season: 1, episode: 4 });
  assert.deepEqual(episodeOf('Show S01E01-E07/04 - Fourth.mkv'), { season: 1, episode: 4 });
  assert.equal(episodeOf('Show S01E01-S02E07/04 - Ambiguous.mkv'), null);
  assert.equal(episodeOf('Show S01E01-E07/Video.mkv'), null);
  assert.deepEqual(episodeOf('Show/Season 1 [S01]/04 - Fourth.mkv'), { season: 1, episode: 4 });
  assert.equal(episodeOf('Show/Season 1/1920x1080.mkv'), null);
  assert.equal(episodeOf('Show/Season 1/1920 x 1080.mkv'), null);
  assert.deepEqual(episodeOf('Show/Season 1/1001 - Finale.mkv'), { season: 1, episode: 1001 });
  assert.deepEqual(episodeOf('Show S01-S03/Season 2/Show S03E04.mkv'), { season: 3, episode: 4 });
});

test('season and episode download commands select the correct numbered files inside a multi-season root', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'torflix-pack-folders-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hash = 'c'.repeat(40), source = 'magnet:?xt=urn:btih:' + hash;
  const files = [video(0, 'Fixture S01-S03/Season 1/01 - One.mkv', 100),
    video(1, 'Fixture S01-S03/Season 2/01 - Two.mkv', 300), video(2, 'Fixture S01-S03/Season 2/02 - Three.mkv', 200)];
  const pack = { infoHash: hash, torrent: { name: 'Fixture S01-S03' } };
  const engine = { add: async () => pack, byInfoHash: () => null, files: () => files, magnetOf: () => source };
  const offline = new OfflineDownloads({ dataDir: dir, downloadDir: dir, engine, preloader: { claim() {} }, freeBytes: () => 1e9 });
  const series = { key: 'tv:fixture:2022', title: 'Fixture', kind: 'tv', year: 2022, tvmazeId: 22 };
  const commands = createCommands({ settings: { settings: { storage: { offlineRetention: 'permanent' } } }, offline,
    titles: { findCopies: async () => ({ torrents: [{ link: source, infoHash: hash, season: null, episode: null }] }) } }, {});
  for (const season of [1, 2]) {
    assert.deepEqual(await commands.downloadOffline({ seasonRequest: { series, season, episodes: [{ number: 1 }] } }), { added: 1, missing: [] });
  }
  const pick = { season: 2, episode: 2 };
  await commands.downloadOffline({ source, infoHash: hash, pick, episode: { ...pick, series: series.title, seriesKey: series.key, year: 2022, tvmazeId: 22 } });
  assert.deepEqual(offline.items.map((it) => [it.episode.season, it.episode.episode, it.fileIndex]), [[1, 1, 0], [2, 1, 1], [2, 2, 2]]);
  assert.deepEqual(offline.items.map((it) => [it.episode.year, it.episode.tvmazeId]), [[2022, 22], [2022, 22], [2022, 22]]);
  const reloaded = new OfflineDownloads({ dataDir: dir, downloadDir: dir, engine });
  assert.ok(reloaded.items.every((row) => row.episode.tvmazeId === 22 && row.episode.year === 2022));
  assert.deepEqual(await commands.downloadOffline({ seasonRequest: { series: { ...series, key: 'tvmaze:22' }, season: 1, episodes: [{ number: 1 }] } }),
    { added: 0, missing: [] }, 'the same episode is already saved under its ranked card key');
});

test('an episode search can disqualify an undated complete pack by revealing a remake', async () => {
  const req = { kind: 'tv', key: 'tv:fixtureshow:2022', title: 'Fixture Show', year: 2022 };
  const pack = { title: 'Fixture.Show.Complete', key: 'pack', season: null, episode: null, year: null,
    link: 'fixture:pack', seeders: 10, peers: 1, quality: { kind: 'video', playable: 'plays' } };
  const old = { seeders: 10, peers: 1, quality: pack.quality,
    title: 'Fixture.Show.1998.S01E01.1080p.WEB', key: 'old', link: 'fixture:old', infoHash: 'a'.repeat(40) };
  const titles = new Titles({
    browse: { titles: new Map([[req.key, { ...req, torrents: [pack] }]]) },
    library: { list: () => [] }, metadata: { peek: () => null }, search: { quick: async () => ({ results: [old] }) },
  });
  assert.equal(episodeChoice(titles.page(req).torrents, 1, 1).via, 'completePack');
  assert.equal(await titles.episode(req, 1, 1), null);
});

test('dated TV remakes keep their own copies, watch records and fallback candidates', async () => {
  const make = (edition, digit, seeders) => ({
    title: `Fixture.Show.${edition ? edition + '.' : ''}S01E01.1080p.WEB`, key: digit, infoHash: digit.repeat(40),
    link: 'fixture:' + digit, seeders, peers: 1, quality: { kind: 'video', playable: 'plays' },
  });
  const old = make(1998, 'a', 500), recent = make(2022, 'b', 10), undated = make(null, 'c', 1200);
  const hits = [old, undated, recent];
  assert.deepEqual(new Set(groupResults(hits, 'tv').map((g) => g.key)), new Set(['tv:fixtureshow:1998', 'tv:fixtureshow:2022', 'tv:fixtureshow']));
  const history = [old, undated].map((r) => ({ ...r, source: r.link, torrentName: r.title, fileIndex: 0, positionSecs: 90, durationSecs: 500 }));
  const req = { key: 'tvmaze:123', kind: 'tv', title: 'Fixture Show', year: 2022 };
  const editionMeta = { source: 'tvmaze', sourceId: 123, kind: 'tv', year: 2022 };
  const episodesFor = [];
  const titles = new Titles({ library: { list: () => history }, browse: { titles: new Map([[req.key, { ...req, meta: editionMeta }]]) },
    search: { quick: async () => ({ results: hits }) }, metadata: { peek: () => null,
      title: async () => ({ kind: 'tv', ids: { tvmaze: 222 } }), episodes: async (id) => { episodesFor.push(id); return []; } } });
  assert.deepEqual((await titles.findCopies(req)).torrents.map((r) => r.infoHash), [recent.infoHash]);
  assert.equal(titles.page(req).progress.last, null);
  assert.equal((await titles.episode(req, 1, 1)).source, recent.link);
  assert.deepEqual(otherCopies(recent.title, hits).map((r) => r.infoHash), [recent.infoHash]);
  assert.deepEqual(otherCopies(undated.title, [old], new Set(), 2022), []);
  assert.equal((await titles.info(req)).info.sourceId, 123);
  assert.deepEqual(episodesFor, [123]);
  assert.equal(groupResults([recent, undated], 'tv').length, 1, 'undated copies still join an unambiguous version');
});

test('the title bridge, ranked cards and Continue watching keep the identified series ahead of a stale namesake', async () => {
  const req = { key: 'tv:fixture:2022', kind: 'tv', title: 'Fixture', year: 2022 };
  const meta = (id) => ({ kind: 'tv', source: 'tvmaze', sourceId: id, year: 2022, title: 'Fixture' });
  const episode = (id, n, seriesKey) => ({ title: 'Fixture', source: 'copy-' + id, positionSecs: 88, durationSecs: 300,
    episode: { series: id === 22 ? 'Fixture (aka)' : 'Fixture', seriesKey, season: 1, episode: n, tvmazeId: id, year: 2022 } });
  const history = [episode(21, 1, req.key), episode(22, 1, req.key), episode(22, 2, 'tvmaze:22')];
  const seen = [];
  const browse = { titles: new Map([[req.key, { ...req, meta: meta(22) }]]) };
  const titles = new Titles({ browse, library: { list: () => history }, metadata: { peek: () => meta(21),
    title: async (want) => { seen.push(want.tvmazeId); return meta(21); }, episodes: async (id) => { seen.push(id); return []; } } });
  const cmd = createCommands({ titles }, {});
  assert.equal((await cmd.titlePage(req)).info.sourceId, 22);
  assert.equal((await cmd.titleInfo(req)).info.sourceId, 22);
  assert.equal((await cmd.titleEpisode(req, 1, 1)).source, 'copy-22');
  browse.titles.clear(); // Back from the library or player, after an earlier Browse build has gone.
  const known = { ...req, tvmazeId: 22 };
  const page = await cmd.titlePage(known);
  assert.equal(page.info, null);
  assert.equal(page.progress.last.source, 'copy-22');
  assert.equal((await cmd.titleInfo(known)).info, null);
  assert.deepEqual(seen, [22, 22, 22, 22]);
  assert.deepEqual(continueWatching(history).map((card) => card.tvmazeId), [21, 22]);
});

test('Continue watching joins dated legacy records to a known edition without using episode filenames as series names', () => {
  const legacy = { title: 'Pilot.S01E01.mkv', torrentName: 'Fixture.Show.2020.S01.1080p', positionSecs: 30, durationSecs: 120 };
  const identified = { ...legacy, episode: { series: 'Fixture Show', year: 2020, season: 1, episode: 2, tvmazeId: 42 } };
  assert.deepEqual(continueWatching([legacy, identified]).map(({ title, tvmazeId }) => [title, tvmazeId]), [['Fixture Show', 42]]);
  const remake = { ...identified, episode: { ...identified.episode, tvmazeId: 43 } };
  assert.deepEqual(continueWatching([legacy, identified, remake]).map((card) => card.tvmazeId), [undefined, 42, 43]);
});

test('a season-folder episode resumes on its series page and Continue watching after a restart', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'torflix-watch-episode-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hash = 'a'.repeat(40);
  const library = new Library(dir);
  const file = { ...video(3, 'Fixture.Show S01-S03/Season 2/03 - Arrival.mkv', 1024), offset: 0, select() {} };
  const entry = { infoHash: hash, name: 'Fixture.Show S01-S03', ready: true, id: 1, torrent: { pieceLength: 64, ready: true } };
  const streams = new Streams({ library, engine: { add: async () => entry, files: () => [file], file: () => file, magnetOf: () => 'fixture:pack' },
    server: { register() {}, url: () => '', status: () => ({ requests: 0 }) }, settings: { settings: { playback: { resumePosition: true } } } });
  const info = await streams.start({ source: 'fixture:pack', infoHash: hash, pick: { season: 2, episode: 3 } });
  streams.report(info.streamId, { positionSecs: 90, durationSecs: 900 });
  await library.flush();
  const restored = new Library(dir);
  const req = { key: 'tv:fixtureshow', kind: 'tv', title: 'Fixture Show', year: null };
  const titles = new Titles({ library: restored, browse: { titles: new Map() }, metadata: { peek: () => null } });
  assert.equal(titles.page(req).progress.episodes.S2E3.resumeSecs, 90);
  assert.equal((await titles.episode(req, 2, 3)).fileIndex, 3);
  assert.deepEqual(continueWatching(restored.list()).map((card) => [card.key, card.note]), [[req.key, 'S2 E3 · Resume from 1:30']]);
});

test('a long magnet accepted by Search keeps its trackers when the queue reopens', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'torflix-queue-link-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hash = 'b'.repeat(40);
  const magnet = 'magnet:?xt=urn:btih:' + hash + Array.from({ length: 45 }, (_, i) => '&tr=' +
    encodeURIComponent(`https://tracker${i}.fixture.invalid/public/announce`)).join('');
  const result = fromKnaben({ title: 'Fixture Film 2026 1080p', hash, magnetUrl: magnet, categoryId: [3000000], seeders: 100 });
  const search = new SearchService({ sources: [{ id: 'fixture', host: 'fixture', name: 'Fixture', search: async () => [result] }] });
  const item = makeItem(torrentSpec((await search.quick('Fixture Film')).results[0]));
  const library = new Library(dir);
  assert.ok(magnet.length > 2048);
  library.saveQueue({ ...emptyQueue(), items: [item] });
  assert.equal(new Library(dir).loadQueue().items[0].source, magnet);
  const options = {
    dataDir: dir, downloadDir: dir, preloader: { claim() {} }, freeBytes: () => 2e9,
    engine: {
      add: async () => ({ infoHash: hash, torrent: { name: 'Fixture Film' } }),
      byInfoHash: () => null, files: () => [video(0, 'Fixture Film.mp4', 40)], magnetOf: () => magnet,
    },
  };
  await new OfflineDownloads(options).add(item);
  assert.equal(new OfflineDownloads(options).items[0].source, magnet);
});

test('an episode is found in a pack however its files are named', () => {
  assert.deepEqual(episodeOf('Show.S01E03.1080p.mkv'), { season: 1, episode: 3 });
  assert.deepEqual(episodeOf('Show 1x03 Title.mkv'), { season: 1, episode: 3 });
  assert.deepEqual(episodeOf('Show/Season 2/03 - The Name.mkv'), { season: 2, episode: 3 });
  assert.deepEqual(episodeOf('Show/S02/Episode 4.mkv'), { season: 2, episode: 4 });
  assert.deepEqual(episodeOf('Show.S01E01E02.mkv'), { season: 1, episode: 1 }, 'a double episode is its first');
  assert.equal(episodeOf('Show.2024.1080p.mkv'), null);
  const files = [video(0, 'Pack/Show.S01E01.mkv'), video(1, 'Pack/Show.S01E02.mkv'), video(2, 'Pack/Sample/Show.S01E02.sample.mkv', 1e7), { index: 3, path: 'Pack/Show.S01E02.srt', length: 1e4, kind: 'subtitle' }];
  assert.equal(episodeFile(files, 1, 2).index, 1, 'not the sample, not the subtitles');
  assert.equal(episodeFile(files, 1, 9), null);
  assert.equal(episodeTag(1, 3), 'S01E03');
});

test('what was watched of a title: a film, or each episode of a series', () => {
  const items = [
    { infoHash: 'a', fileIndex: 4, source: 'magnet:a', title: 'Show.S02E06.1080p.mkv', torrentName: 'Show.S02.1080p.WEB', positionSecs: 600, durationSecs: 3000, completed: false },
    { infoHash: 'b', fileIndex: 0, source: 'magnet:b', title: 'Show.S02E05.1080p.mkv', torrentName: 'Show.S02E05.1080p.WEB', positionSecs: 3000, durationSecs: 3000, completed: true },
    { infoHash: 'c', fileIndex: 0, source: 'magnet:c', title: 'Film.2024.1080p.mkv', torrentName: 'Film.2024.1080p.WEB', positionSecs: 5, durationSecs: 6000, completed: false },
    { infoHash: 'd', fileIndex: 0, source: 'magnet:d', title: 'Film.1990.1080p.mkv', torrentName: 'Film.1990.1080p', positionSecs: 900, durationSecs: 6000, completed: false },
  ];
  const show = progressFor(items, identityOf({ kind: 'tv', title: 'Show', year: null }));
  assert.equal(show.last.episode, 6, 'the most recent first');
  assert.equal(show.episodes.S2E6.resumeSecs, 600);
  assert.equal(show.episodes.S2E5.completed, true);
  const film = progressFor(items, identityOf({ kind: 'movie', title: 'Film', year: 2024 }));
  assert.equal(film.resume.infoHash, 'c', 'the 1990 film of the same name is another film');
  assert.equal(film.resume.resumeSecs, null, 'five seconds in is not worth resuming');
});

test('an episode plays from its own copy, else a season pack, else a complete pack', () => {
  const t = (key, season, episode, seeders = 10) => ({ key, link: `magnet:${key}`, title: key, season, episode, seeders, peers: 1, sizeBytes: 2e9, quality: { kind: 'video', playable: 'yes' } });
  assert.equal(episodeChoice([t('pack', 1, null, 999), t('e3', 1, 3)], 1, 3).torrent.key, 'e3');
  const pack = episodeChoice([t('pack', 1, null), t('s2', 2, null)], 1, 3);
  assert.deepEqual([pack.torrent.key, pack.via, pack.pick], ['pack', 'pack', { season: 1, episode: 3 }]);
  assert.equal(episodeChoice([t('all', null, null)], 1, 3).via, 'completePack');
  assert.equal(episodeChoice([t('s2', 2, null)], 1, 3), null);
});

test('changing the preferred audio language keeps the checkpoint and selects a matching film or episode copy', async () => {
  for (const kind of ['movie', 'tv']) {
    const req = { kind, key: kind + ':fixture:2020', title: 'Fixture', year: 2020 };
    const release = kind === 'tv' ? 'Fixture.2020.S01E01.1080p' : 'Fixture.2020.1080p';
    const saved = { infoHash: 'a'.repeat(40), fileIndex: 0, source: 'saved-copy', title: release + '.English.mkv',
      torrentName: release + '.English', positionSecs: 120, durationSecs: 600 };
    const other = { key: 'other', title: release + '.French', infoHash: 'b'.repeat(40), link: 'matching-copy',
      season: kind === 'tv' ? 1 : null, episode: kind === 'tv' ? 1 : null, year: 2020, quality: { kind: 'video' } };
    const search = { audioLanguage: 'fr' };
    const titles = new Titles({ browse: { titles: new Map([[req.key, { ...req, torrents: [other] }]]) },
      metadata: { peek: () => null }, library: { list: () => [saved] }, search });
    const action = () => titleActions({ ...titles.page(req), episodes: [{ season: 1, number: 1 }] }).primary.play;
    assert.equal(action().positionSecs, 120);
    if (kind === 'movie') assert.equal(action().torrent.link, other.link);
    else {
      assert.equal(action().item, null);
      assert.equal((await titles.episode(req, 1, 1)).source, other.link);
    }
    search.audioLanguage = 'en';
    assert.equal(action().item.source, saved.source);
  }
});

test("a title page's main buttons follow what was watched", () => {
  const best = { link: 'magnet:x' };
  assert.deepEqual(titleActions({ kind: 'movie', progress: null, best, episodes: [] }).primary, { label: 'Play', play: { kind: 'torrent', torrent: best } });
  const watching = { resume: { resumeSecs: 3725, completed: false }, episodes: {}, last: null };
  const film = titleActions({ kind: 'movie', progress: watching, best, episodes: [] });
  assert.equal(film.primary.label, 'Resume from 1:02:05');
  assert.equal(film.secondary.label, 'Play from start');
  assert.equal(film.secondary.play.fromStart, true);
  const episodes = [{ season: 1, number: 1 }, { season: 1, number: 2 }, { season: 2, number: 1 }];
  assert.equal(titleActions({ kind: 'tv', progress: null, best, episodes }).primary.label, 'Play S1 E1');
  const finished = { last: { season: 1, episode: 2, completed: true, resumeSecs: null }, episodes: {} };
  assert.equal(titleActions({ kind: 'tv', progress: finished, best, episodes }).primary.label, 'Play S2 E1', 'on to the next season');
  const started = { last: { season: 1, episode: 2, completed: false, resumeSecs: null, positionSecs: 3 } };
  const replay = titleActions({ kind: 'tv', progress: started, best, episodes }).primary;
  assert.equal(replay.play.item, started.last);
  assert.equal(replay.play.fromStart, true);
  assert.equal(replay.play.episode, 2);
  const midway = { last: { season: 1, episode: 2, completed: false, resumeSecs: 90 }, episodes: {} };
  const tv = titleActions({ kind: 'tv', progress: midway, best, episodes });
  assert.deepEqual([tv.primary.label, tv.secondary.label], ['Resume S1 E2 from 1:30', 'S1 E2 from the start']);
  assert.equal(nextEpisode(episodes, 2, 1), null, 'nothing after the last');
});

test('the series action waits before offering either a release or an episode', () => {
  const best = { link: 'magnet:synthetic' };
  const episodes = [{ season: 1, number: 1 }];
  for (const available of [[], episodes]) {
    const { primary } = titleActions({ kind: 'tv', progress: null, best, episodes: available, loading: true });
    assert.equal(primary.loading, true);
    assert.equal(primary.play, null);
  }
  assert.equal(titleActions({ kind: 'tv', progress: null, best, episodes }).primary.label, 'Play S1 E1');
  assert.deepEqual(titleActions({ kind: 'tv', progress: null, best, episodes: [] }).primary,
    { label: 'Choose a file to play', play: { kind: 'chooseFile', torrent: best } });
});

test('each title is its own place in the history', () => {
  assert.equal(same({ view: 'title', key: 'movie:dune:2021' }, { view: 'title', key: 'movie:dune:2021' }), true);
  assert.equal(same({ view: 'title', key: 'movie:dune:2021' }, { view: 'title', key: 'movie:dune:1984' }), false);
  assert.equal(same({ view: 'browse' }, { view: 'browse' }), true);
});

test('Continue watching: one card per title, the series at its last episode, only what is worth continuing', () => {
  const list = continueWatching([
    { title: 'Show.S02E06.1080p.mkv', torrentName: 'Show.S02.1080p.WEB', positionSecs: 600, durationSecs: 3000, completed: false },
    { title: 'Show.S02E05.1080p.mkv', torrentName: 'Show.S02.1080p.WEB', positionSecs: 900, durationSecs: 3000, completed: false },
    { title: 'Film.2024.1080p.mkv', torrentName: 'Film.2024.1080p.WEB', positionSecs: 5, durationSecs: 6000, completed: false },
    { title: 'Done.2020.mkv', torrentName: 'Done.2020.1080p', positionSecs: 6000, durationSecs: 6000, completed: true },
  ]);
  assert.deepEqual(list.map((t) => [t.key, t.note]), [['tv:show', 'S2 E6 · Resume from 10:00']]);
});

test('Browse cards carry a short version of the information', () => {
  const card = cardMeta({ v: 1, kind: 'tv', title: 'Show', overview: 'x'.repeat(2000), poster: 'p', genres: ['a', 'b', 'c', 'd', 'e'], cast: [{ name: 'n' }], seasons: [{ number: 1 }] });
  assert.equal(card.overview.length, 400);
  assert.deepEqual(card.genres, ['a', 'b', 'c', 'd', 'e'], 'every genre is available to the Browse filter');
  assert.equal('cast' in card || 'seasons' in card, false, 'a title page asks for the rest');
  assert.equal(cardMeta(null), null);
});

test('season gaps try known individual copies and then look up alternatives even behind the title copy limit', async () => {
  const req = { key: 'tv:show', kind: 'tv', title: 'Show', year: null };
  const copy = (id, season, episode, seeders) => ({
    key: id, link: 'magnet:' + id, season, episode, seeders, quality: { kind: 'video', playable: 'yes' },
  });
  const known = [
    copy('known', 1, 3, 1000),
    ...Array.from({ length: 60 }, (_, number) => copy('other-' + number, 2, number, 100)),
  ];
  const fresh = { ...copy('fresh', 1, 3, 1), title: 'Show.S01E03.720p.WEBRip.x264-Fixture' };
  const searched = [];
  const titles = new Titles({
    browse: { titles: new Map([[req.key, { torrents: known }]]) },
    library: { list: () => [] },
    search: { quick: async (query) => {
      searched.push(query);
      return { results: [fresh] };
    } },
  });
  const choices = titles.episodeDownloadCopies(req, 1, 3);
  assert.equal((await choices.next()).value.source, 'magnet:known');
  assert.deepEqual(searched, []);
  assert.equal((await choices.next()).value.source, 'magnet:fresh');
  assert.deepEqual(searched, ['Show S01E03']);
  assert.equal((await choices.next()).done, true);
});

// ----- finding an episode's copy by searching the index -----

const SHOW = { key: 'some show', kind: 'tv', title: 'Some Show', year: 2004 };
const hit = (title, n = 1) => ({ title, key: `k${n}`, link: `magnet:?xt=urn:btih:${String(n).padStart(40, '0')}`, infoHash: String(n).padStart(40, '0'), seeders: 20, peers: 2, sizeBytes: 1e9, quality: { kind: 'video', playable: 'yes' } });
const answered = (results) => ({ results, indexers: [{ name: 'Knaben', results: results.length, error: null }, { name: 'The Pirate Bay', results: 0, error: null }] });

/** Title pages over a search whose answers are `asks`, one per ask (an Error rejects); the last repeats. */
function titlesOver(asks) {
  const calls = [];
  const search = {
    quick: async (query) => {
      calls.push(query);
      const a = asks[Math.min(calls.length, asks.length) - 1];
      if (a instanceof Error) throw a;
      return a;
    },
  };
  const titles = new Titles({ browse: { titles: new Map() }, metadata: {}, search, library: { list: () => [] }, retryMs: 1 });
  return { titles, calls };
}

test('an episode search that failed is asked again, and finds the episode', async () => {
  const { titles, calls } = titlesOver([new SearchError('The torrent indexes did not answer in time.'), answered([hit('Some Show S08E03 1080p WEB-DL x264')])]);
  const found = await titles.episode(SHOW, 8, 3);
  assert.equal(found.via, 'episode');
  assert.equal(found.title, 'Some Show S08E03 1080p WEB-DL x264');
  assert.deepEqual(calls, ['Some Show S08E03', 'Some Show S08E03']);
});

test('an index that does not answer is said as such, never as "no copy"', async () => {
  const { titles, calls } = titlesOver([new SearchError('The torrent indexes did not answer in time.')]);
  await assert.rejects(titles.episode(SHOW, 8, 4), (e) => e instanceof SearchError && e.message === 'The torrent indexes did not answer in time.');
  assert.ok(calls.length >= 2, 'asked more than once before giving up');
  assert.ok(calls.length <= 4, 'but not without end: the indexes are asked gently');
});

test('an answer every index gave is trusted: nothing there is "no copy", asked once', async () => {
  const { titles, calls } = titlesOver([answered([hit('Other Show S08E04 1080p')])]);
  assert.equal(await titles.episode(SHOW, 8, 4), null);
  assert.equal(calls.length, 1);
});

test('a usable season wins over a dead or incompatible single episode', () => {
  const pack = { season: 2, episode: null, link: 'pack', quality: { kind: 'video' }, seeders: 12 };
  const single = { ...pack, episode: 4, link: 'single', seeders: 0 };
  assert.deepEqual(episodeChoice([single, pack], 2, 4), { torrent: pack, pick: { season: 2, episode: 4 }, via: 'pack' });
  single.seeders = 30;
  single.quality = { kind: 'video', playable: 'needsFullPlayer' };
  assert.equal(episodeChoice([single, pack], 2, 4).torrent, pack);
  assert.equal(episodeChoice([single], 2, 4).torrent, single);
});
