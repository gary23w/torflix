// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { tvNextEpisode } from '../src/android/tv-next.js';

const episode = { series: 'Test Show', seriesKey: 'tv:testshow:2020', year: 2020, season: 1, episode: 4 };
const copy = { source: 'magnet:?xt=urn:btih:' + 'a'.repeat(40), infoHash: 'a'.repeat(40), fileIndex: 2 };

test('Android follows the guide across seasons and stops at the finale or an unaired episode', async () => {
  const episodes = [{ season: 1, number: 4 }, { season: 2, number: 1, airdate: '2021-01-01' }];
  const api = {
    titleInfo: () => ({ episodes }),
    offlineItems: () => [],
    titleEpisode: (_, season, number) => {
      assert.deepEqual([season, number], [2, 1]);
      return copy;
    },
  };
  const next = await tvNextEpisode({ episode }, api);
  assert.equal(next.source, copy.source);
  assert.equal(next.episode.season, 2);
  assert.equal(next.episode.episode, 1);
  assert.equal(await tvNextEpisode(next, api), null);
  episodes[1].airdate = '2999-01-01';
  assert.equal(await tvNextEpisode({ episode }, api), null);
  assert.equal(await tvNextEpisode({}, api), null);
});

test('offline autoplay stays local and requires a completed matching episode', async () => {
  const info = { episode, offlineOnly: true };
  const row = { ...copy, progress: { state: 'complete' }, episode: { ...episode, episode: 5 } };
  let calls = 0;
  const api = { offlineItems: () => [row], titleInfo: () => calls++, titleEpisode: () => calls++ };
  const next = await tvNextEpisode(info, api);
  assert.equal(next.offlineOnly, true);
  assert.equal(next.fileIndex, 2);
  row.progress.state = 'downloading';
  assert.equal(await tvNextEpisode(info, api), null);
  assert.equal(calls, 0);
});
