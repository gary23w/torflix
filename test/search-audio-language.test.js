// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { SearchView } from '../src/renderer/views/search.js';
import { SearchService } from '../src/main/search.js';
import { defaultSettings, problems } from '../src/main/settings.js';
import { releaseAudioLanguages } from '../src/shared/languages.js';

test('release audio tags ignore subtitle labels and words in film titles', () => {
  const examples = [
    ['Fixture.2026.1080p.Audio.French.Subs.English', ['fr']],
    ['Fixture 2026 [Audio PT-BR Subs English]', ['pt']],
    ['Fixture 2026 [English Subs]', []],
    ['[ONLY POLISH AUDIO] Fixture 2026 1080p', ['pl']],
    ['Fixture.S01E01.1080p.[JPN/ENG Dual Audio]', ['ja', 'en']],
    ['Fixture 2026 1080p [Japanese audio + English subtitles]', ['ja']],
    ['Fixture 2026 1080p [Subs: English / French]', []],
    ['Film.2026.1080p.Subs:[French]', []],
    ['Film.2026.1080p.Subtitles (FR / English)', []],
    ['Film.2026.Audio:[English] Subs:[French]', ['en']],
    ['Film.2026.Subs:[French] Audio:[English]', ['en']],
    ['Film.2026.[English] Subs:[French]', ['en']],
    ['The English Patient 1996 1080p MULTi', []],
    ['Fixture_2026_1080p_PT-BR', ['pt']],
    ['Fixture 2026 1080p [Français]', ['fr']],
  ];
  for (const [name, tags] of examples) assert.deepEqual(releaseAudioLanguages(name), tags, name);
});

test('Search applies the current preferred language to fresh and cached results', async () => {
  const settings = { settings: defaultSettings() };
  const movie = (title, letter, seeders) => ({ title, infohash: letter.repeat(40), seeders, categories: [2000] });
  const listings = [
    [movie('Film 2026 1080p [French]', 'a', 100),
      movie('Film 2026 1080p', 'b', 30), movie('Film 2026 1080p [English Subs]', 'c', 70),
      movie('Film.2026.1080p.Subs:[French]', 'd', 1600)],
    [movie('Film 2026 1080p [English Audio]', 'b', 20)],
  ];
  let calls = 0;
  const sources = listings.map((rows, id) => ({ id, host: String(id), name: String(id), search: async () => {
    calls++;
    return rows;
  } }));
  const service = new SearchService({ settings, sources });
  const search = () => new Promise((resolve) => {
    service.setSink((_id, progress) => { if (progress.done) resolve(progress.response); });
    service.start('Film', { categories: [2000] });
  });

  settings.settings.search.audioLanguage = 'en';
  const english = await search();
  assert.deepEqual(english.results.map(({ key }) => key), ['d', 'c', 'b'].map((letter) => letter.repeat(40)));
  assert.equal(english.excludedAudioLanguage, 1);
  assert.equal(english.results.find(({ key }) => key === 'b'.repeat(40))?.seeders, 30);

  settings.settings.search.audioLanguage = 'fr';
  const french = await search();
  assert.deepEqual(french.results.map(({ key }) => key), ['d', 'a', 'c'].map((letter) => letter.repeat(40)));
  assert.equal(french.excludedAudioLanguage, 1);
  const current = (response) => SearchView.prototype.hasCurrentSettings.call({ settings: () => settings.settings }, { response });
  assert.equal(current(english), false);
  assert.equal(current(french), true, 'the renderer accepts the cached result without a new search');
  assert.equal(calls, 2, 'the cached listings are filtered again using the new setting');

  const all = await service.quick('Film', { categories: [2000] });
  assert.equal(all.results.length, 4, 'background queries keep their existing behaviour');
  settings.settings.search.audioLanguage = '';
  assert.equal((await search()).results.length, 4);
  settings.settings.search.audioLanguage = 'bogus';
  assert.ok(problems(settings.settings).some(({ field }) => field === 'search.audioLanguage'));
});
