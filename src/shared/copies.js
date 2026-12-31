// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Other copies of the same title, for when the one chosen sends nothing. Seeder counts on the
// public index can be stale (a title listed with thousands of seeders whose torrent has no live
// peer), so a copy is judged by what actually arrives once it plays: if nothing has after a
// short wait, the player moves on to the next copy of the same film or episode.

import { parseRelease, seriesYearMatches, titleKey } from './release.js';
import { episodeOf } from './episodes.js';
import { matchesAudioLanguage } from './languages.js';
import { pickable, watchScore } from './quality.js';

/** How long a copy has to start sending before another one is tried. */
export const NO_DATA_MS = 20_000;
/** Less than this received in that time counts as nothing (a 4K stream needs about 2 MB/s). */
export const NO_DATA_BYTES = 2 * 1024 * 1024;
/** Copies tried after the first, per Play. */
export const MAX_SWITCHES = 3;

/**
 * What makes two release names the same title: the title however it is spelled, and the year
 * of a film, or the season and episode of a series (a season pack matches only other packs of
 * that season). Null when the name has no recognisable title.
 */
export function copyIdentity(name) {
  const p = parseRelease(name);
  if (!p) return null;
  const key = titleKey(p.title);
  if (!key) return null;
  if (p.kind === 'tv') return { key, kind: 'tv', season: p.season, episode: p.episode, year: p.year };
  return { key, kind: p.kind, season: null, episode: null, year: p.year };
}

/** Whether two identities name the same film or episode. */
export function sameTitle(a, b, years = new Set()) {
  if (!a || !b || a.key !== b.key) return false;
  if (a.kind === 'tv' || b.kind === 'tv') {
    return a.kind === b.kind && a.season === b.season && a.episode === b.episode && seriesYearMatches(a.year, b.year, years);
  }
  // A year on both sides must agree; a copy without one is taken at its word.
  return a.year === null || b.year === null || a.year === b.year;
}

/** Series identity saved with playback, with the release-name fallback for older watch records. */
export function watchedRelease({ title, torrentName, filePath, episode }) {
  if (episode?.series && Number.isInteger(episode.season) && Number.isInteger(episode.episode)) {
    const keyedYear = /^tv:[^:]+:(\d{4})$/.exec(episode.seriesKey)?.[1];
    return { kind: 'tv', title: episode.series, year: episode.year ?? (keyedYear ? Number(keyedYear) : parseRelease(torrentName)?.year ?? null),
      seriesKey: episode.seriesKey, tvmazeId: episode.tvmazeId,
      season: episode.season, episode: episode.episode };
  }
  const file = parseRelease(title);
  const torrent = parseRelease(torrentName);
  const numbers = episodeOf(filePath ?? title);
  const named = torrent?.kind === 'tv' ? torrent : file?.kind === 'tv' ? file : torrent;
  if (named && (numbers || named.kind === 'tv')) {
    return { ...named, kind: 'tv', year: named.year ?? torrent?.year ?? null,
      season: numbers?.season ?? named.season, episode: numbers?.episode ?? named.episode };
  }
  return file?.kind === 'movie' ? file : torrent ?? file;
}

/**
 * The other copies of a title, best first: same film or episode, a magnet or link to play it,
 * not tried yet, seeded, playable and a video (not, say, its soundtrack), ranked by the same
 * watch score as search and Browse.
 * `candidates` are search results or Browse torrents (`title`, `link`, `infoHash`, `seeders`,
 * `peers`, `quality`); duplicates are dropped.
 */
export function otherCopies(name, candidates, tried = new Set(), seriesYear = null, audioLanguage = '', pick = null) {
  const want = copyIdentity(name);
  if (!want) return [];
  if (want.kind === 'tv' && Number.isInteger(seriesYear)) want.year = seriesYear;
  // Only cross the pack/episode boundary when the file to open is known.
  if (pick && want.kind === 'tv') Object.assign(want, { season: pick.season, episode: pick.episode });
  const seen = new Set();
  const out = [];
  const matches = candidates.map((c) => [c, copyIdentity(c?.title)]).filter(([, id]) =>
    id?.key === want.key && (id.kind === 'tv') === (want.kind === 'tv'));
  const years = new Set([want.year, ...matches.map(([, id]) => id.year)].filter(Number.isInteger));
  for (const [c, id] of matches) {
    const hash = c?.infoHash?.toLowerCase() ?? null;
    if (!c?.link || !hash || tried.has(hash) || seen.has(hash)) continue;
    if (!c.quality || c.quality.kind === 'audio' || !pickable(c)) continue;
    if (!matchesAudioLanguage(c, audioLanguage)) continue;
    if (pick && id.kind === 'tv' && id.episode === null && (id.season === null || id.season === pick.season)) {
      id.season = pick.season;
      id.episode = pick.episode;
    }
    if (!sameTitle(want, id, years)) continue;
    if (want.kind !== 'tv') {
      const cut = (s) => s.toLowerCase().match(/\b(extended|director['’]?s[. _-]cut|theatrical|unrated|redux)\b/)?.[1].replace(/[^a-z]/g, '');
      if (cut(name) !== cut(c.title)) continue;
    }
    seen.add(hash);
    out.push(c);
  }
  return out.sort((a, b) => watchScore(b.seeders, b.peers, b.quality) - watchScore(a.seeders, a.peers, a.quality));
}

/**
 * Whether a copy that is playing has sent nothing: no first frame, and less than
 * `NO_DATA_BYTES` received since it started, after `NO_DATA_MS`.
 */
export function sendsNothing({ elapsedMs, firstFrame, receivedBytes }) {
  return !firstFrame && elapsedMs >= NO_DATA_MS && (receivedBytes ?? 0) < NO_DATA_BYTES;
}
