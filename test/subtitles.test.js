// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSubtitles, describeSubtitle } from '../src/shared/subtitles.js';
import { playTarget, lectureOrder, fileKind } from '../src/shared/files.js';
import { initialSubtitle, toggledSubtitle, subtitleGroups, subtitleOptions, subtitleStyle } from '../src/renderer/lib/subtitles.js';
import { Player } from '../src/renderer/views/player.js';

test('parses SRT with tags stripped', () => {
  const srt = '1\n00:00:01,000 --> 00:00:03,500\n<i>Hello</i> there\n\n2\n00:00:04,000 --> 00:00:05,000\nBye\n';
  const out = parseSubtitles(srt, 'x.srt');
  assert.equal(out.format, 'srt');
  assert.deepEqual(out.cues, [
    { startMs: 1000, endMs: 3500, text: 'Hello there' },
    { startMs: 4000, endMs: 5000, text: 'Bye' },
  ]);
});

test('parses WebVTT and ASS', () => {
  const vtt = 'WEBVTT\n\n00:01.000 --> 00:02.000\nOne\n\n01:00:03.000 --> 01:00:04.000\nTwo';
  assert.equal(parseSubtitles(vtt).cues.length, 2);
  assert.equal(parseSubtitles(vtt).cues[1].startMs, 3_603_000);
  const ass = '[Script Info]\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.50,0:00:02.00,Default,,0,0,0,,{\\an8}Hi,\\Nthere';
  const out = parseSubtitles(ass, 'x.ass');
  assert.equal(out.format, 'ass');
  assert.deepEqual(out.cues, [{ startMs: 1500, endMs: 2000, text: 'Hi,\nthere' }]);
});

test('describes subtitle files by language and match', () => {
  const d = describeSubtitle({ index: 3, path: 'Film.2010.1080p/Film.2010.1080p.en.forced.srt', length: 1000 }, 'Film.2010.1080p/Film.2010.1080p.mkv');
  assert.equal(d.label, 'English (forced)');
  assert.equal(d.language, 'en');
  assert.equal(d.matched, true);
  const other = describeSubtitle({ index: 4, path: 'Subs/Spanish.srt', length: 10 }, 'Film.mkv', 1);
  assert.equal(other.label, 'Spanish');
  assert.equal(other.matched, true);
});

test('lists distinct desktop subtitle sources and keeps unavailable tracks disabled', () => {
  const sidecar = describeSubtitle({ index: 7, path: 'Film.en.srt', length: 42 }, 'Film.mkv');
  const embedded = [
    { index: 3, label: 'English', language: 'en', text: true, forced: false },
    { index: 5, label: 'German', language: 'de', text: false, forced: false },
  ];
  const local = [{ id: 'local:1', name: 'viewer.vtt' }];
  const options = subtitleOptions({ files: [sidecar] }, local, embedded, true);
  assert.deepEqual(subtitleGroups(options).map((group) => group.title), ['Embedded in video', 'Subtitle files in this torrent', 'From this computer']);
  assert.deepEqual(options.map((option) => [option.id, option.enabled]), [['embedded:3', true], ['embedded:5', false], ['file:7', true], ['local:1', true]]);
  assert.equal(subtitleOptions(null, [], embedded)[0].enabled, false);
  assert.deepEqual(subtitleStyle({ font: 'serif', size: 'invalid', background: 'solid' }), { font: 'serif', size: 'medium', background: 'solid', colour: '#ffffff' });
  assert.equal(subtitleStyle({ colour: '#Fe894d' }).colour, '#fe894d');
  assert.equal(subtitleStyle({ colour: 'rgb(1, 2, 3)' }).colour, '#ffffff');
});

test('a failed subtitle switch preserves the working track', async () => {
  const working = { mode: 'hidden' };
  const errors = [];
  const player = {
    info: { streamId: 1 }, subtitle: 'file:7', subtitleRequest: 0, tracks: new Map([['file:7', working]]),
    options: () => [{ id: 'embedded:3', enabled: true }],
    api: { loadSubtitleTrack: async () => { throw new Error('Caption extraction timed out'); } },
    onError: (error) => errors.push(error.message),
  };
  await Player.prototype.chooseSubtitle.call(player, 'embedded:3');
  assert.equal(player.subtitle, 'file:7');
  assert.equal(working.mode, 'hidden');
  assert.deepEqual(errors, ['Caption extraction timed out']);
});

test('automatic captions consider both sources and respect a manual choice', async (t) => {
  t.mock.getter(Object.getPrototypeOf(navigator), 'languages', () => ['en', 'fr']);
  const track = (id, language) => ({ id, language, label: language, enabled: true, group: language === 'en' ? 'embedded' : 'video' });
  for (const discovered of [['fr', 'en'], ['en', 'fr']]) {
    const options = [];
    const player = {
      settings: () => ({ playback: { subtitlesByDefault: true } }), options: () => options,
      chooseSubtitle(id, remember) { assert.equal(remember, false); this.subtitle = id; },
    };
    for (const lang of discovered) {
      options.push(track(lang, lang));
      await Player.prototype.refreshDefaultSubtitle.call(player);
    }
    assert.equal(player.subtitle, 'en');
    player.manualSubtitle = true;
    player.subtitle = null;
    await Player.prototype.refreshDefaultSubtitle.call(player);
    assert.equal(player.subtitle, null);
  }
});

test('an obsolete embedded subtitle failure cannot turn off a newer selection', async () => {
  const error = new Error('old subtitle failed');
  let failOld;
  const pending = new Promise((_resolve, reject) => { failOld = reject; });
  const loaded = { mode: 'disabled' };
  const player = {
    info: { streamId: 1 }, subtitleRequest: 0, tracks: new Map([['file:7', loaded]]),
    options: () => [{ id: 'embedded:3', enabled: true }, { id: 'file:7', enabled: true }],
    api: { loadSubtitleTrack: () => pending }, renderControls() {}, renderCues() {},
    onError: (err) => assert.fail(err),
  };
  const oldSelection = Player.prototype.chooseSubtitle.call(player, 'embedded:3', false);
  await Player.prototype.chooseSubtitle.call(player, 'file:7', false);
  failOld(error);
  await oldSelection;
  assert.equal(player.subtitle, 'file:7');
  assert.equal(loaded.mode, 'hidden');
});

test('a matched torrent sidecar reaches the native player source list', () => {
  const sidecar = describeSubtitle({ index: 7, path: 'Film.en.srt', length: 42 }, 'Film.mkv');
  const player = { options: Player.prototype.options, locals: [], settings: () => ({ playback: { subtitlesByDefault: false } }) };
  const url = 'http://127.0.0.1:8000/subtitle.srt';
  assert.deepEqual(Player.prototype.nativeSubtitles.call(player, { subtitles: [{ ...sidecar, url }] }), [
    { label: 'English', language: 'en', selected: false, forced: false, url },
  ]);
});

test('TV receives speed, embedded caption preferences and matched forced subtitle flags', () => {
  const requests = [];
  const player = Object.assign(Object.create(Player.prototype), {
    locals: [], renderCenter() {}, native: { play: (json) => requests.push(JSON.parse(json)) },
  });
  const sidecar = describeSubtitle({ index: 7, path: 'Film.en.forced.srt', length: 42 }, 'Film.mkv');
  for (const [defaultSpeed, subtitlesByDefault] of [[1, false], [1.75, true]]) {
    player.settings = () => ({ playback: { defaultSpeed, subtitlesByDefault } });
    player.playNative({ streamId: 3, url: 'http://127.0.0.1/video', subtitles: [] }, 0);
  }
  assert.deepEqual(requests.map((r) => [r.defaultSpeed, r.subtitlesByDefault]), [[1, false], [1.75, true]]);
  assert.deepEqual(requests[1].subtitleLanguages, navigator.languages);
  const url = 'http://127.0.0.1/captions';
  const [matched, unrelated] = player.nativeSubtitles({ subtitles: [
    { ...sidecar, url }, { ...sidecar, matched: false, fileIndex: 8, url },
  ] });
  assert.equal(matched.forced, true);
  assert.equal(unrelated.forced, false);
});

test('picks the main video and orders lectures naturally', () => {
  const files = [
    { index: 0, path: 'Course/Lecture 10.mp4', length: 500, kind: 'video' },
    { index: 1, path: 'Course/Lecture 2.mp4', length: 400, kind: 'video' },
    { index: 2, path: 'Course/Sample.mp4', length: 900, kind: 'video' },
    { index: 3, path: 'Course/notes.pdf', length: 9, kind: 'document' },
  ];
  assert.deepEqual(lectureOrder(files).map((f) => f.index), [1, 0, 2]);
  assert.equal(playTarget(files).index, 0);
  assert.equal(fileKind('a/b.MKV'), 'video');
  assert.equal(fileKind('a/b.m4b'), 'audio');
});

test('default captions and the C shortcut select the matching embedded language', () => {
  const options = subtitleOptions(null, [], ['ja', 'en'].map((language, index) => ({
    index, language, label: language, text: true,
  })), true);
  assert.equal(initialSubtitle(options, null, true, ['en-GB']), 'embedded:1');
  assert.equal(toggledSubtitle(options, null, null, ['en-GB']), 'embedded:1');
});

test('automatic subtitles prefer a usable file in the selected language', () => {
  const sidecar = describeSubtitle({ index: 3, path: 'Film.en.srt', length: 42 }, 'Film.mkv');
  const embedded = [{ index: 2, language: 'en', label: 'English SDH', text: true }];
  const options = subtitleOptions({ files: [sidecar] }, [], embedded, true);
  const remembered = { on: true, language: 'en', label: 'English SDH' };
  assert.equal(initialSubtitle(options, null, true, ['en-GB']), 'file:3');
  assert.equal(initialSubtitle(options, remembered, false, ['fr']), 'file:3');
  assert.equal(toggledSubtitle(options, null, null, ['en-GB']), 'file:3');
  assert.equal(toggledSubtitle(options, null, 'embedded:2', ['en-GB']), 'embedded:2');

  const unrelated = subtitleOptions({ files: [{ ...sidecar, matched: false }] }, [], embedded, true);
  assert.equal(initialSubtitle(unrelated, null, true, ['en-GB']), 'embedded:2');
});
