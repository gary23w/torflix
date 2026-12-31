// SPDX-License-Identifier: MIT OR Apache-2.0
import { copyIdentity, otherCopies, MAX_SWITCHES } from '../shared/copies.js';
import { episodeOf } from '../shared/episodes.js';
import { parseRelease } from '../shared/release.js';

/** Keep the desktop edition, episode, language and cut checks when the TV changes source. */
export async function tvCopies({ settings, search }, request) {
  const { name, path, episode, tried, candidates, manual } = request;
  if (typeof name !== 'string' || !Array.isArray(tried) || !Array.isArray(candidates)) return [];
  if (!manual && tried.length > MAX_SWITCHES) return [];
  const identity = copyIdentity(name);
  if (!identity) return [];
  const pick = episodeOf(path) ?? episodeOf(name) ?? episode;
  if ((identity.kind === 'tv') !== Boolean(pick)) return [];
  const rank = (rows) => otherCopies(name, rows, new Set(tried), episode?.year, settings.settings.search.audioLanguage, pick);
  let matches = rank(candidates);
  // A resume from Library may have no open results. Only a manual press starts a new search.
  if (manual && !matches.length) {
    const tag = pick ? 'S' + String(pick.season).padStart(2, '0') + 'E' + String(pick.episode).padStart(2, '0') : identity.year;
    const query = [parseRelease(name).title, tag].filter(Boolean).join(' ');
    matches = rank((await search.quick(query)).results);
  }
  // Packs require an explicit file match. A single-episode release may have one untagged video.
  return matches.map(({ link, infoHash, quality, title }) => ({
    source: link, infoHash, quality, episode,
    replacing: true, expectedEpisode: pick, pick: parseRelease(title)?.episode == null ? pick : null,
  }));
}
