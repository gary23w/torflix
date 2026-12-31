// SPDX-License-Identifier: MIT OR Apache-2.0

import { otherCopies } from '../../shared/copies.js';
import { episodeOf } from '../../shared/episodes.js';
import { parseRelease } from '../../shared/release.js';

// Local to this player session. A temporary stall should neither change the
// provider cache nor count against every episode in the same pack.
const recent = new Map();
const RETRY_MS = 10 * 60_000;
const key = (hash, episode) => `${hash.toLowerCase()}:${episode ? `${episode.season}/${episode.episode}` : ''}`;

export function rememberPlayback(info, state, now = performance.now()) {
  if (info?.kind !== 'video' || typeof info.infoHash !== 'string' || !info.infoHash || info.offlineOnly) return;
  const id = key(info.infoHash, info.episode ?? episodeOf(info.filePath ?? ''));
  recent.delete(id);
  if (recent.size >= 64) recent.delete(recent.keys().next().value);
  recent.set(id, { state, until: now + RETRY_MS });
}

export function recentPlayback(hash, episode = null, now = performance.now()) {
  if (typeof hash !== 'string' || !hash) return null;
  const item = recent.get(key(hash, episode));
  return item && now < item.until ? item.state : null;
}

/** Only for an automatic Play choice. Keep a specific cut, language and episode. */
export function retryChoice(spec, start, candidates, language) {
  const episode = start?.episode ?? start?.pick;
  if (start?.offlineOnly || recentPlayback(spec.infoHash, episode) !== 'failed') return null;
  const name = spec.torrentName ?? spec.title;
  const release = parseRelease(name);
  if (!release || (release.kind === 'tv') !== Boolean(episode)) return null;
  const tried = new Set([spec.infoHash.toLowerCase()]);
  const copies = otherCopies(name, candidates(), tried, episode?.year, language, episode);
  return copies.find((copy) => {
    const next = parseRelease(copy.title);
    // Leave cross-pack changes to Switch copy, which verifies the file list.
    if (episode ? next?.episode == null : !release.year || release.year !== next?.year) return false;
    return recentPlayback(copy.infoHash, episode) !== 'failed';
  }) ?? null;
}
