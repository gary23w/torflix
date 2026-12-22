// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesAudioLanguage } from '../src/shared/languages.js';

test('a bracketed subtitle tag neither selects nor excludes an audio track', () => {
  assert.equal(matchesAudioLanguage({ title: 'Film.2026.1080p.Subs:[French]' }, 'en'), true);
  const film = { title: 'Film.2026.1080p.Audio:[English] Subs:[French]' };
  assert.equal(matchesAudioLanguage(film, 'fr'), false);
  assert.equal(matchesAudioLanguage(film, 'en'), true);
});
