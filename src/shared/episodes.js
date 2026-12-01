// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Episodes inside season packs: which file of a torrent is S01E03. Pure functions.

import { fileName, isExtra } from './files.js';

const SXXEYY = /(?:^|[^a-z0-9])s(\d{1,3})[ ._-]?e(\d{1,4})(?![0-9])/i;
const NXNN = /(?:^|[^a-z0-9])(\d{1,2}|1\d{2})x(\d{2,4})(?![0-9])/i;
const SEASON_DIR = /(?:^|[^a-z0-9])(?:season[ ._-]?|s)(\d{1,3})(?![a-z0-9])/gi;
const SEASON_RANGE = /(?:season[ ._-]?|s)\d{1,3}\s*[-–]\s*(?:season[ ._-]?|s)?\d/i;
const EPISODE_WORD = /(?:^|[^a-z0-9])(?:episode|ep|e)[ ._-]?(\d{1,4})(?![0-9])/i;
const LEADING_NUMBER = /^(\d{1,4})(?![0-9pi])/i;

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
    if (m) return { season: Number(m[1]), episode: Number(m[2]) };
    if (!ep) continue;
    const markers = [...folder.matchAll(SEASON_DIR)];
    if (markers.length > 1 || SEASON_RANGE.test(folder)) return null;
    if (markers.length === 1) return { season: Number(markers[0][1]), episode: Number(ep[1]) };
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

/** "S01E03", as releases name one (and as the index is searched for one). */
export const episodeTag = (season, episode) => `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`;
