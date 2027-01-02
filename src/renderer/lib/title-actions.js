// SPDX-License-Identifier: MIT OR Apache-2.0
//
// What a title page offers first, from what was watched of it: Resume and Play from start, or
// the next episode, or Play. Pure functions.

import { formatTime } from '../../shared/format.js';
import { airedEpisodes, episodeLabel } from '../../shared/episodes.js';
import { nextEpisode } from '../../shared/next-in-series.js';
export { nextEpisode, nextInSeries } from '../../shared/next-in-series.js';

/**
 * The page's main button and the one beside it (or null), each `{ label, play }`. `play` is
 * what pressing it plays:
 *   { kind: 'torrent', torrent }                      a copy (a film's best)
 *   { kind: 'item', item, positionSecs | fromStart }  a file watched before
 *   { kind: 'episode', season, episode, item?, positionSecs?, fromStart? }
 */
export function titleActions({ kind, progress, best, episodes, loading = false }) {
  if (kind === 'tv') {
    if (loading) return { primary: { label: 'Loading episodes…', play: null, loading: true }, secondary: null };
    const last = progress?.last ?? null;
    const item = last?.canReopen === false ? null : last;
    if (last?.resumeSecs) {
      const name = episodeLabel(last.season, last.episode);
      return {
        primary: { label: `Resume ${name} from ${formatTime(last.resumeSecs)}`, play: { kind: 'episode', season: last.season, episode: last.episode, item, positionSecs: last.resumeSecs } },
        secondary: { label: `${name} from the start`, play: { kind: 'episode', season: last.season, episode: last.episode, item, fromStart: true } },
      };
    }
    if (last && !last.completed) {
      return { primary: { label: `Play ${episodeLabel(last.season, last.episode)} from start`, play: {
        kind: 'episode', season: last.season, episode: last.episode, item, fromStart: true,
      } }, secondary: null };
    }
    if (last) {
      const next = nextEpisode(episodes, last.season, last.episode);
      if (next) return { primary: { label: `Play ${episodeLabel(next.season, next.episode)}`, play: { kind: 'episode', ...next } }, secondary: null };
    }
    const aired = airedEpisodes(episodes ?? []);
    if (episodes?.length && !aired.length) return { primary: { label: 'Not yet aired', play: null }, secondary: null };
    const first = aired.find((episode) => episode.season > 0) ?? aired[0];
    if (first) return { primary: { label: `Play ${episodeLabel(first.season, first.number)}`, play: { kind: 'episode', season: first.season, episode: first.number } }, secondary: null };
    return { primary: { label: best ? 'Choose a file to play' : 'Play', play: best ? { kind: 'chooseFile', torrent: best } : null }, secondary: null };
  }
  const watched = progress?.resume ?? null;
  const replay = watched?.canReopen === false ? (best ? { kind: 'torrent', torrent: best } : null) : { kind: 'item', item: watched };
  if (watched?.resumeSecs) {
    return {
      primary: { label: `Resume from ${formatTime(watched.resumeSecs)}`, play: replay && { ...replay, positionSecs: watched.resumeSecs } },
      secondary: replay ? { label: 'Play from start', play: { ...replay, fromStart: true } } : null,
    };
  }
  if (watched?.completed) return { primary: { label: 'Play again', play: replay && { ...replay, fromStart: true } }, secondary: null };
  return { primary: { label: 'Play', play: best ? { kind: 'torrent', torrent: best } : null }, secondary: null };
}
