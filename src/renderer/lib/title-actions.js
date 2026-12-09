// SPDX-License-Identifier: MIT OR Apache-2.0
//
// What a title page offers first, from what was watched of it: Resume and Play from start, or
// the next episode, or Play. Pure functions.

import { formatTime } from '../../shared/format.js';
import { airedEpisodes, episodeLabel, sameSeries } from '../../shared/episodes.js';
import { tvmazeIdOf } from '../../shared/meta/tvmaze.js';
import { seriesKey } from '../../shared/release.js';
import { fileKey, mergeLibraryItem } from '../../shared/watch.js';

/**
 * The episode after one, by the series' episode list when it is known: the next in its season,
 * else the first of the next season; null after the last.
 */
export function nextEpisode(episodes, season, episode) {
  if (!Array.isArray(episodes) || episodes.length === 0) return { season, episode: episode + 1 };
  const next = episodes.find((e) => e.season > season || (e.season === season && e.number > episode));
  if (next && !airedEpisodes([next]).length) return null;
  return next ? { season: next.season, episode: next.number } : null;
}

function datedSeriesKey(episode) {
  if (Number.isInteger(episode.year)) return seriesKey(episode.series, episode.year);
  return /^tv:.+:\d{4}$/.test(episode.seriesKey) ? episode.seriesKey : null;
}

function nextOfflineCopy(matches, episode) {
  const id = tvmazeIdOf(episode);
  const identified = id && matches.find((row) => tvmazeIdOf(row.episode) === id);
  if (identified) return identified;
  if (matches.length < 2) return matches[0] ?? null;
  const dated = datedSeriesKey(episode);
  if (!dated) return null;
  const edition = matches.filter((row) => datedSeriesKey(row.episode) === dated);
  // Older records can have several playable copies without a TVmaze ID. A shared
  // premiere year identifies the edition unless the known IDs contradict it.
  const ids = new Set(edition.map((row) => tvmazeIdOf(row.episode)).filter(Boolean));
  return ids.size > 1 ? null : edition[0] ?? null;
}

/** Resolve the next episode's identity. An offline session only consults local data. */
export async function nextInSeries(info, api, page) {
  const current = info.episode;
  if (!current) return null;
  const req = { key: current.seriesKey, title: current.series, kind: 'tv', year: current.year, tvmazeId: current.tvmazeId };
  let guide = page?.req?.key === req.key && (!req.tvmazeId || !page.req.tvmazeId || req.tvmazeId === page.req.tvmazeId) ? page.episodes : null;
  if (!guide?.length && !info.offlineOnly) guide = (await api.titleInfo(req).catch(() => null))?.episodes;
  const next = nextEpisode(guide, current.season, current.episode);
  if (!next) return null;
  const episode = { ...current, ...next };
  const downloads = typeof api.offlineItems === 'function' ? await api.offlineItems().catch(() => []) : [];
  let ready = downloads.filter((row) => row.progress?.state === 'complete');
  if (api.libraryItems && ready.some((row) => !row.episode && row.infoHash)) {
    const history = new Map((await api.libraryItems().catch(() => [])).filter((row) => row.episode && row.infoHash).map((row) => [fileKey(row), row]));
    ready = ready.map((row) => !row.episode && row.infoHash ? mergeLibraryItem(history.get(fileKey(row)), row) : row);
  }
  const matches = ready.filter((row) => row.episode?.season === next.season &&
    row.episode.episode === next.episode && sameSeries(episode, row.episode));
  const offline = nextOfflineCopy(matches, episode);
  if (!offline && (info.offlineOnly || !guide?.length)) return null;
  return { title: `${req.title} · ${episodeLabel(next.season, next.episode)}`, episode, req, offline };
}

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
