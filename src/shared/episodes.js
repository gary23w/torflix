// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Episodes inside season packs: which file of a torrent is S01E03. Pure functions.

import { fileName, isExtra } from './files.js';
import { tvmazeIdOf } from './meta/tvmaze.js';
import { titleKey } from './release.js';

const SXXEYY = /(?:^|[^a-z0-9])s(\d{1,3})[ ._-]?e(\d{1,4})(?![0-9])/i;
const NXNN = /(?:^|[^a-z0-9])(\d{1,2}|1\d{2})x(\d{2,4})(?![0-9])/i;
const SEASON_DIR = /(?:^|[^a-z0-9])(?:season[ ._-]?|s)(\d{1,3})(?![a-z0-9])/gi;
const SEASON_RANGE = /(?:^|[^a-z0-9])(?:season[ ._-]?|s)\d{1,3}\s*[-–]\s*(?:season[ ._-]?|s)?\d{1,3}(?![a-z0-9]|[ ._-]*(?:bits?\b|fps\b|[x×][ ._-]*\d))/i;
const EPISODE_RANGE_END = /^\s*[-–]\s*e\d{1,4}(?![a-z0-9])/i;
const EPISODE_WORD = /(?:^|[^a-z0-9])(?:episode|ep|e)[ ._-]?(\d{1,4})(?![0-9])/i;
const LEADING_NUMBER = /^(\d{1,4})(?![0-9pi]|[ ._-]*[x×][ ._-]*\d)/i;

/**
 * The season and episode a file is, from its name ("Show.S01E03.mkv", "Show 1x03.mkv") or its
 * folder and name ("Season 1/03 - Title.mkv", "S01/Episode 3.mkv"); a double episode counts as
 * its first. Null when the path does not say.
 */
export function episodeOf(path) {
  const full = String(path ?? '');
  const name = fileName(full);
  let m = SXXEYY.exec(name) ?? NXNN.exec(name);
  if (m) return { season: Number(m[1]), episode: Number(m[2]) };
  const folders = full.slice(0, full.length - name.length).split(/[\\/]/).filter(Boolean).reverse();
  const ep = EPISODE_WORD.exec(name) ?? LEADING_NUMBER.exec(name);
  for (const folder of folders) {
    m = SXXEYY.exec(folder) ?? NXNN.exec(folder);
    if (m) {
      const rest = folder.slice(m.index + m[0].length);
      const next = SXXEYY.exec(rest) ?? NXNN.exec(rest);
      const season = Number(m[1]);
      if (next && Number(next[1]) !== season) return null;
      if (ep) return { season, episode: Number(ep[1]) };
      // Only a folder that identifies one episode can supply its number.
      if (next || EPISODE_RANGE_END.test(rest)) return null;
      return { season, episode: Number(m[2]) };
    }
    if (!ep) continue;
    const seasons = new Set([...folder.matchAll(SEASON_DIR)].map((marker) => Number(marker[1])));
    if (seasons.size > 1 || SEASON_RANGE.test(folder)) return null;
    if (seasons.size === 1) return { season: seasons.values().next().value, episode: Number(ep[1]) };
  }
  return null;
}

/** The video file of a torrent that is that episode (the largest, if several), or null. */
export function episodeFile(files, season, episode) {
  const matches = (Array.isArray(files) ? files : []).filter((f) => {
    if (f.kind !== 'video' || isExtra(f.path)) return false;
    const e = episodeOf(f.path);
    return e !== null && e.season === season && e.episode === episode;
  });
  return matches.reduce((best, f) => (best && best.length >= f.length ? best : f), null);
}

/** "S1 E3", as the pages show an episode. */
export const episodeLabel = (season, episode) => `S${season} E${episode}`;

function seriesYear(episode) {
  if (Number.isInteger(episode.year)) return episode.year;
  const datedKey = /^tv:.+:(\d{4})$/.exec(episode.seriesKey);
  return datedKey ? Number(datedKey[1]) : null;
}

export function sameSeries(a, b) {
  const first = tvmazeIdOf(a), second = tvmazeIdOf(b);
  if (first && second) return first === second;
  const firstYear = seriesYear(a), secondYear = seriesYear(b);
  return (a.seriesKey === b.seriesKey || titleKey(a.series) === titleKey(b.series)) &&
    (firstYear === null || secondYear === null || firstYear === secondYear);
}

/** The episode identity accepted from a playback or download request. */
export function episodeDetails(value) {
  if (typeof value?.series !== 'string' || !value.series.trim() ||
    typeof value.seriesKey !== 'string' || !value.seriesKey ||
    !Number.isInteger(value.season) || value.season < 0 || value.season >= 200 ||
    !Number.isInteger(value.episode) || value.episode < 0 || value.episode >= 5000) return null;
  const tvmazeId = tvmazeIdOf({ seriesKey: value.seriesKey, tvmazeId: value.tvmazeId });
  return { series: value.series.trim().slice(0, 300), seriesKey: value.seriesKey.slice(0, 300),
    season: value.season, episode: value.episode,
    ...(Number.isInteger(value.year) && value.year >= 1870 && value.year <= 2100 ? { year: value.year } : {}),
    ...(tvmazeId ? { tvmazeId } : {}) };
}

export function airedEpisodes(episodes, date = new Date()) {
  const today = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
  return episodes.filter((ep) => !ep.airdate || ep.airdate <= today);
}

/** "S01E03", as releases name one (and as the index is searched for one). */
export const episodeTag = (season, episode) => `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`;
