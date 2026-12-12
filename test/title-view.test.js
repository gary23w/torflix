// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as settle } from 'node:timers/promises';
import { TitleView } from '../src/renderer/views/title.js';
import { Nav } from '../src/renderer/lib/nav.js';
import { nextInSeries, titleActions } from '../src/renderer/lib/title-actions.js';
import { progressFor, identityOf } from '../src/main/titles.js';
import { fileKey, mergeLibraryItem, resumePosition } from '../src/shared/watch.js';
import { Element } from './helpers/renderer-dom.js';

const title = { key: 'tv:fixture:', kind: 'tv', title: 'Fixture' };
const episode = (season, number) => ({ season, number });
const spec = (number) => ({ source: 'fixture:' + number });

function titleFixture(overrides = {}, episodes = [episode(1, 1), episode(1, 2)], onDownload, onBack) {
  const plays = [];
  const lookups = [];
  const warm = [];
  const api = {
    titlePage: async () => ({ progress: null, info: null, seeders: null, torrents: [] }),
    titleInfo: async () => ({ info: null, episodes }),
    titleCopies: async (_req, { season } = {}) => { lookups.push(season); return { torrents: [] }; },
    titleEpisode: async (_req, _season, number) => spec(number),
    warmUpTitle: async (target) => { warm.push(target); return null; },
    coolDownTitle: async () => {},
    ...overrides,
  };
  const view = new TitleView(new Element('section'), { api, onBack, onPlay: (file) => plays.push(file), onDownload, browseTitles: () => [], onError: assert.fail });
  return { view, plays, lookups, warm };
}

test('a synced episode shows its resume time and plays from that point on a local source', async () => {
  let seconds = 782;
  const { view } = titleFixture({
    titlePage: async () => {
      const saved = { season: 1, episode: 2, positionSecs: seconds, resumeSecs: seconds, canReopen: false };
      return { progress: { last: saved, episodes: { S1E2: saved } }, torrents: [] };
    },
  });
  const plays = [];
  view.onPlay = (file, start) => plays.push({ file, start });
  await view.show({ ...title, resumeEpisode: { season: 1, episode: 2 } });
  await settle();
  const { primary, primaryLabel, episodes } = view.page.els;
  const row = episodes.children[1].children[0];
  assert.equal(primaryLabel.textContent, 'Resume S1 E2 from 13:02');
  assert.match(row.getAttribute('aria-label'), /Resume from 13:02/);
  primary.events.click();
  await settle();
  assert.equal(plays[0].file.source, spec(2).source);
  assert.equal(plays[0].start.positionSecs, 782);
  assert.equal(plays[0].start.fromStart, false);

  seconds = 893;
  view.refreshProgress();
  await settle();
  assert.equal(primaryLabel.textContent, 'Resume S1 E2 from 14:53');
  row.events.click();
  await settle();
  assert.equal(plays[1].start.positionSecs, 893);
});

test('revisiting a title retries its failed banner artwork', async () => {
  const { view } = titleFixture({}, []);
  const entry = { key: 'movie:fixture:2020', kind: 'movie', title: 'Fixture', year: 2020 };
  const poster = 'https://upload.wikimedia.org/fixture.jpg';
  await view.show(entry, { meta: { title: entry.title, year: entry.year, imdbId: 'tt1234567', poster } });
  const image = view.art.element.firstChild;
  const backdrop = image.getAttribute('src');
  assert.match(backdrop, /metahub/);
  image.events.error();
  assert.equal(view.art.element.firstChild.getAttribute('src'), poster);
  view.hide();
  await view.show(entry);
  assert.equal(view.art.element.firstChild.getAttribute('src'), backdrop);
});

test('Back is available while a title loads and returns through related titles to the original search', async () => {
  const search = { view: 'search', searchId: 7 };
  const series = { ...title, view: 'title' };
  const movie = { view: 'title', key: 'related', kind: 'movie', qid: 'Q1' };
  const nav = new Nav(search);
  const pending = Promise.withResolvers();
  const { view } = titleFixture({ titleById: () => pending.promise }, [], undefined, () => nav.back());
  const back = () => view.root.querySelector('[data-key="title-back"]');
  nav.go(series);
  await view.show(series);
  nav.go(movie);
  const loading = view.show(movie);
  assert.equal(back().getAttribute('type'), 'button');
  assert.equal(back().children.at(-1).textContent, 'Back');
  back().events.click();
  assert.deepEqual(nav.current, series);
  await view.show(nav.current);
  pending.resolve(null);
  await loading;
  back().events.click();
  assert.deepEqual(nav.current, search);
  assert.equal(nav.canForward, true);
});

test('opening an episode starts no stream, preview or download until the viewer chooses an action', async () => {
  const resolved = [], downloads = [];
  const { view, plays, warm } = titleFixture({
    titleEpisode: async (_req, season, number) => { resolved.push([season, number]); return spec(number); },
  }, [episode(1, 1)], (file) => downloads.push(file));
  await view.show(title);
  await settle();
  assert.deepEqual([resolved, warm, plays, downloads], [[], [], [], []]);
  const [play, download] = view.page.els.episodes.children[0].children;
  play.events.click();
  await settle();
  assert.deepEqual(plays, [spec(1)]);
  assert.deepEqual(downloads, []);
  await download.events.click({ currentTarget: download });
  assert.equal(downloads[0].source, spec(1).source);
  assert.equal(plays.length, 1);
});

test('the series card ID reaches the title service, Play and Download even when an older reply names a remake', async () => {
  const calls = [], played = [], downloads = [];
  const req = { ...title, key: 'tv:fixture:2022', year: 2022 };
  const meta = (sourceId) => ({ kind: 'tv', source: 'tvmaze', sourceId, title: 'Fixture', year: 2022 });
  const { view } = titleFixture({
    titlePage: async (r) => { calls.push(r.tvmazeId); return { progress: null, info: meta(21), torrents: [] }; },
    titleInfo: async (r) => { calls.push(r.tvmazeId); return { info: meta(21), episodes: [episode(1, 1)] }; },
    titleEpisode: async (r) => { calls.push(r.tvmazeId); return spec(1); },
  }, [], (_file, start) => downloads.push(start.episode));
  view.onPlay = (_file, start) => played.push(start.episode);
  await view.show(req, { ...req, meta: meta(22) });
  await settle();
  const row = view.page.els.episodes.children[0];
  row.children[0].events.click();
  await settle();
  await row.children[1].events.click({ currentTarget: row.children[1] });
  assert.equal(view.page.info.sourceId, 22);
  assert.ok(calls.length >= 3 && calls.every((id) => id === 22));
  assert.deepEqual(played, [{ series: 'Fixture', seriesKey: req.key, season: 1, episode: 1, year: 2022, tvmazeId: 22 }]);
  assert.deepEqual(downloads, played);
});

test('a late TVmaze ID rechecks progress and discards a namesake’s resume position', async () => {
  for (const olderReplyLast of [false, true]) {
    const info = Promise.withResolvers();
    const older = Promise.withResolvers();
    const verified = Promise.withResolvers();
    const calls = [];
    const { view, plays } = titleFixture({
      titlePage: (req) => { calls.push(req.tvmazeId); return req.tvmazeId ? verified.promise : older.promise; },
      titleInfo: () => info.promise,
    });
    const provisional = { progress: { last: { source: 'namesake', season: 1, episode: 3, resumeSecs: 80 } }, torrents: [] };
    await view.show(title);
    if (!olderReplyLast) {
      older.resolve(provisional);
      await settle();
      assert.equal(view.page.progress.last.source, 'namesake');
    }
    const action = view.page.els.primary;
    action.focus();
    info.resolve({ info: { kind: 'tv', source: 'tvmaze', sourceId: 2, title: 'Fixture', year: 2020 }, episodes: [episode(1, 1)] });
    await settle();
    assert.deepEqual(calls, [undefined, 2]);
    assert.equal(view.page.progress, null);
    assert.equal(view.page.actions.primary.loading, true);
    assert.equal(document.activeElement, action);
    await action.events.click();
    assert.deepEqual(plays, []);

    verified.resolve({ progress: null, torrents: [] });
    if (olderReplyLast) older.resolve(provisional);
    await settle();
    assert.equal(view.page.actions.primary.label, 'Play S1 E1');
    await action.events.click();
    assert.deepEqual(plays, [spec(1)]);
  }
});

test('leaving a title cancels delayed episode playback and warm-up', async () => {
  const pending = Promise.withResolvers();
  const { view, plays, warm } = titleFixture({ titleEpisode: () => pending.promise });
  view.prebufferTitles = () => true;
  await view.show(title);
  await settle();
  view.page.els.episodes.children[0].children[0].events.click();
  view.hide('browse');
  pending.resolve(spec(1));
  await settle();
  assert.deepEqual(plays, []);
  assert.deepEqual(warm, []);
});

test('the last episode pressed wins even if an older lookup finishes later', async () => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const { view, plays } = titleFixture({ titleEpisode: (_req, _season, number) => number === 1 ? first.promise : second.promise });
  await view.show(title);
  await settle();
  const [row1, row2] = view.page.els.episodes.children;
  row1.children[0].events.click();
  row2.children[0].events.click();
  second.resolve(spec(2));
  await settle();
  first.resolve(spec(1));
  await settle();
  assert.deepEqual(plays, [spec(2)]);
});

test('an episode download deliberately started by the viewer can resolve after leaving the title', async () => {
  const pending = Promise.withResolvers();
  const downloads = [];
  const { view, warm } = titleFixture({ titleEpisode: () => pending.promise }, [episode(1, 1)],
    (file, start) => downloads.push({ file, episode: start.episode }));
  await view.show(title);
  await settle();
  const button = view.page.els.episodes.children[0].children[1];
  const click = button.events.click({ currentTarget: button });
  view.hide('browse');
  pending.resolve(spec(1));
  await click;
  assert.deepEqual(downloads, [{
    file: { ...spec(1), title: 'Episode 1' },
    episode: { series: 'Fixture', seriesKey: title.key, season: 1, episode: 1 },
  }]);
  assert.deepEqual(warm, []);
});

test('selects the first regular season and supports keyboard navigation to other seasons', async () => {
  const { view, lookups } = titleFixture({}, [episode(0, 1), episode(1, 1), episode(2, 1)]);
  await view.show(title);
  await settle();
  const { tabs, episodePanel } = view.page.els;
  assert.equal(view.page.season, 1);
  assert.equal(view.page.els.primaryLabel.textContent, 'Play S1 E1');
  assert.deepEqual(lookups, [undefined, 1]);
  assert.deepEqual(tabs.children.map((tab) => tab.dataset.season), ['all', '0', '1', '2']);
  assert.deepEqual(tabs.children.map((tab) => tab.tabIndex), [-1, -1, 0, -1]);
  tabs.children[2].events.keydown({ key: 'ArrowRight', preventDefault() {} });
  await settle();
  assert.equal(view.page.season, 2);
  assert.equal(document.activeElement, tabs.children[3]);
  assert.equal(episodePanel.getAttribute('aria-labelledby'), 'title-season-2');
  assert.deepEqual(lookups, [undefined, 1, 2]);
});

test('normalizes next episode after an unlisted watched episode', () => {
  const action = titleActions({
    kind: 'tv',
    progress: { last: { season: 1, episode: 9, completed: true } },
    episodes: [episode(2, 1)],
  }).primary;
  assert.deepEqual(action, { label: 'Play S2 E1', play: { kind: 'episode', season: 2, episode: 1 } });
});

test('whole series uses season covers and requests only aired regular episodes, in season order', async () => {
  const requests = [];
  const info = { kind: 'tv', title: 'Fixture', poster: 'series.jpg', seasons: [{ number: 1, poster: 'season-one.jpg' }, { number: 2 }] };
  const episodes = [episode(0, 1), episode(1, 1), episode(2, 1), { ...episode(2, 2), airdate: '2999-01-01' }];
  const { view } = titleFixture({ titleInfo: async () => ({ info, episodes }) }, episodes, (_spec, start) => requests.push(start));
  await view.show(title);
  await settle();
  const { tabs, seasonDownload } = view.page.els;
  const [all, , one, two] = tabs.children;
  assert.equal(one.querySelector('img').getAttribute('src'), 'season-one.jpg');
  assert.equal(two.querySelector('img').getAttribute('src'), 'series.jpg');
  one.querySelector('img').events.error();
  assert.equal(one.querySelector('img').src, 'series.jpg');
  all.events.click();
  assert.equal(seasonDownload.textContent, 'Download all 2 aired episodes');
  await seasonDownload.events.click();
  assert.deepEqual(requests[0].seriesRequests.map((season) => [season.season, season.episodes.map((ep) => ep.number)]), [[1, [1]], [2, [1]]]);
  two.events.click();
  assert.equal(view.page.episodeRows.get('S2E2').disabled, true);
});

test('resume follows the selected episode, ignores empty new copies and shares playback boundaries', () => {
  const episodeInfo = { series: 'Fixture', seriesKey: title.key, season: 1, episode: 1 };
  const paused = { episode: episodeInfo, infoHash: 'a'.repeat(40), fileIndex: 0, positionSecs: 300, durationSecs: 1200, updatedAtSecs: 1 };
  const finished = { ...paused, infoHash: 'b'.repeat(40), episode: { ...episodeInfo, episode: 2 }, completed: true, updatedAtSecs: 2 };
  const want = identityOf(title);
  assert.equal(progressFor([finished, paused], want).last.episode, 2);
  assert.equal(progressFor([finished, paused], want, [], fileKey(paused)).last.resumeSecs, 300);
  const opened = { ...paused, infoHash: 'c'.repeat(40), positionSecs: 0, updatedAtSecs: 9 };
  assert.equal(progressFor([opened, paused], want).last.infoHash, paused.infoHash);
  assert.deepEqual([9, 10, 1190, 1195].map((positionSecs) => resumePosition({ ...paused, positionSecs })), [null, 10, 1190, null]);
  assert.equal(mergeLibraryItem(paused, { episode: null }).episode.episode, 1);
});

test('next episode crosses seasons, respects future dates, and an offline session never searches online', async () => {
  const current = { series: 'Fixture', seriesKey: title.key, season: 1, episode: 2 };
  const next = { ...current, season: 2, episode: 1 };
  const guide = { req: title, episodes: [episode(1, 2), episode(2, 1)] };
  const ready = { id: 'saved', episode: next, progress: { state: 'complete' } };
  const api = { offlineItems: async () => [ready], titleInfo: () => assert.fail('unexpected metadata request') };
  assert.equal((await nextInSeries({ episode: current, offlineOnly: true }, api, guide)).offline.id, 'saved');
  assert.equal(await nextInSeries({ episode: current, offlineOnly: true }, api, null), null);
  guide.episodes[1].airdate = '2999-01-01';
  assert.equal(await nextInSeries({ episode: current }, api, guide), null);
  assert.equal(await nextInSeries({ episode: next }, api, guide), null);
});

test('next episode can use verified offline files with older download records when the guide is unavailable', async () => {
  const current = { series: 'Fixture', seriesKey: title.key, season: 1, episode: 2 };
  const next = { ...current, episode: 3 };
  const saved = { id: 'offline', infoHash: 'a'.repeat(40), fileIndex: 3, progress: { state: 'complete' }, episode: null };
  let online = 0;
  const api = { titleInfo: async () => { online++; throw new Error('guide unavailable'); }, offlineItems: async () => [saved],
    libraryItems: async () => [{ infoHash: saved.infoHash, fileIndex: 3, episode: next }] };
  assert.equal((await nextInSeries({ episode: current, offlineOnly: true }, api)).offline.id, 'offline');
  assert.equal(online, 0);
  assert.equal((await nextInSeries({ episode: current }, api)).offline.id, 'offline');
  assert.equal(online, 1);
  saved.progress.state = 'downloading';
  assert.equal(await nextInSeries({ episode: current, offlineOnly: true }, api), null);
});

test('next episode recognises duplicate offline copies of the same dated edition', async () => {
  const current = { series: 'Fixture', seriesKey: 'tv:fixture:2020', year: 2020, season: 1, episode: 1 };
  const copy = (id, year, tvmazeId) => ({ id, progress: { state: 'complete' },
    episode: { ...current, seriesKey: `tv:fixture:${year}`, year, episode: 2, tvmazeId } });
  const duplicate = [copy('first', 2020), copy('second', 2020), copy('remake', 2025)];
  const api = { offlineItems: async () => duplicate, titleInfo: assert.fail };
  assert.equal((await nextInSeries({ episode: current, offlineOnly: true }, api)).offline.id, 'first');

  const undated = { ...current, seriesKey: 'tv:fixture', year: null };
  assert.equal(await nextInSeries({ episode: undated, offlineOnly: true }, api), null);
  duplicate[0].episode.tvmazeId = 12;
  duplicate[1].episode.tvmazeId = 13;
  assert.equal(await nextInSeries({ episode: current, offlineOnly: true }, api), null);
  assert.equal((await nextInSeries({ episode: { ...current, tvmazeId: 13 }, offlineOnly: true }, api)).offline.id, 'second');
});

test('switching copy scope separates episodes, season packs and multi-season packs without guessing unlabeled releases', async () => {
  const copy = (key, name, season, episode) => ({ key, title: name, season, episode, link: 'fixture:' + key, quality: { kind: 'video' } });
  const releases = [copy('ep', 'Fixture S01E02', 1, 2), copy('season', 'Fixture S02', 2, null),
    copy('range', 'Fixture S01-S03', 1, null), copy('complete', 'Fixture Complete Series', null, null), copy('unknown', 'Fixture', null, null)];
  const { view } = titleFixture({ titleCopies: async () => ({ torrents: releases }) });
  await view.show(title);
  await settle();
  const { copyScopes, copies } = view.page.els;
  const keys = () => copies.children.map((row) => row.dataset.key);
  for (const [index, expected] of [[1, ['ep']], [2, ['season']], [3, ['range', 'complete']], [0, releases.map((t) => t.key)]]) {
    copyScopes.children[index].events.click();
    assert.deepEqual(keys(), expected);
  }
});

test('a completed empty copy lookup clears the film button loading label', async () => {
  const pending = Promise.withResolvers();
  const { view } = titleFixture({ titleCopies: () => pending.promise }, []);
  await view.show({ ...title, kind: 'movie', key: 'movie:fixture:' });
  await settle();
  assert.equal(view.page.els.primaryLabel.textContent, 'Finding copies…');
  pending.resolve({ torrents: [] });
  await settle();
  assert.equal(view.page.els.primaryLabel.textContent, 'Play');
});

test('an empty metadata response preserves the synopsis on the original card', async () => {
  const { view } = titleFixture();
  await view.show(title, { meta: { title: 'Fixture', kind: 'tv', overview: 'Saved synopsis' } });
  await settle();
  assert.equal(view.page.els.overview.textContent, 'Saved synopsis');
});

test('a late season response updates available copies while Whole series is selected', async () => {
  const pending = Promise.withResolvers();
  const { view } = titleFixture({ titleCopies: async (_req, { season } = {}) => season ? pending.promise : { torrents: [] } });
  await view.show(title);
  await settle();
  view.page.els.tabs.children[0].events.click();
  pending.resolve({ torrents: [{ key: 'pack', title: 'Fixture S01', season: 1, episode: null,
    link: 'fixture:pack', quality: { kind: 'video' } }] });
  await settle();
  assert.equal(view.page.els.copies.children.length, 1);
  assert.equal(view.page.els.copiesNote.textContent, '');
});
