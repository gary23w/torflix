// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Title pages: a film or series with its information, every copy the swarm has of it, what of
// it was watched (to resume, per film or per episode), and, for a series, which copy plays a
// given episode: an episode's own torrent, a season pack (and the file in it), or one found by
// searching the index for "Title S01E03".

import { parseRelease, seriesYearMatches, titleKey } from '../shared/release.js';
import { matchesAudioLanguage } from '../shared/languages.js';
import { watchedRelease } from '../shared/copies.js';
import { pickable, watchScore } from '../shared/quality.js';
import { episodeTag } from '../shared/episodes.js';
import { editionMeta, hasSeasonYear, tvmazeIdOf } from '../shared/meta/tvmaze.js';
import { fileKey, resumePosition } from '../shared/watch.js';
import { groupResults, bestScore } from './browse.js';
import { SearchError, describeError } from './search.js';

const MOVIES = [2000];
const SERIES = [5000];
/** Copies a title page keeps (a series has many episodes and packs). */
const COPIES_PER_TITLE = 60;
const COPIES_TTL_MS = 10 * 60 * 1000;

/** A title page's identity: its kind, the key of its title, and (films) its year. */
export function identityOf(req) {
  const { kind, title, year } = req;
  return { kind: kind === 'tv' ? 'tv' : 'movie', key: titleKey(title), year: Number.isInteger(year) ? year : null,
    tvmazeId: kind === 'tv' ? tvmazeIdOf(req) : null };
}

function activityTime(item) {
  return item.completed || resumePosition(item) !== null || item.watchTimeSecs > 0
    ? item.syncedAt ?? ((item.lastPlayedAtSecs ?? item.updatedAtSecs ?? 0) * 1000) : -1;
}

/**
 * What of a title the library has, most recent first: for a film, the file last opened (with
 * its resume position, if any, and whether it was watched to the end); for a series, the same
 * per episode (`episodes['S1E3']`) and the episode last opened (`last`). Items are matched by
 * their file's name, else their torrent's, however a copy spells the title.
 */
export function progressFor(items, want, knownYears = [], resumeFile = null, resumeEpisode = null) {
  const out = { resume: null, watched: false, episodes: {}, last: null };
  const matches = items.map((it) => [it, it.watchRelease ?? watchedRelease(it)]).filter(([, id]) => id &&
    (titleKey(id.title) === want.key || (want.tvmazeId && want.tvmazeId === tvmazeIdOf(id))));
  const years = new Set([...knownYears, want.year, ...matches.filter(([, id]) => id.kind === 'tv').map(([, id]) => id.year)].filter(Number.isInteger));
  matches.sort(([a], [b]) => activityTime(b) - activityTime(a));
  for (const [it, id] of matches) {
    const entry = {
      source: it.source,
      infoHash: it.infoHash,
      fileIndex: it.fileIndex,
      title: it.title,
      torrentName: it.torrentName,
      sizeBytes: it.sizeBytes ?? null,
      positionSecs: it.positionSecs,
      durationSecs: it.durationSecs,
      completed: it.completed === true,
      resumeSecs: resumePosition(it),
      ...(it.canReopen === false && { canReopen: false }),
      ...(it.offlineOnly === true && { offlineOnly: true }),
    };
    const preferredFile = resumeFile && it.infoHash && entry.resumeSecs && fileKey(it) === resumeFile;
    if (want.kind === 'movie') {
      if (id.kind === 'tv' || (want.year && id.year && Math.abs(want.year - id.year) > 1)) continue;
      if (!out.resume || preferredFile) out.resume = entry;
      out.watched ||= entry.completed;
    } else {
      if (id.kind !== 'tv' || id.season === null || id.episode === null) continue;
      const tvmazeId = tvmazeIdOf(id);
      if (want.tvmazeId && tvmazeId ? want.tvmazeId !== tvmazeId : !seriesYearMatches(want.year, id.year, years)) continue;
      const k = `S${id.season}E${id.episode}`;
      if (!out.episodes[k] || preferredFile) out.episodes[k] = { ...entry, season: id.season, episode: id.episode };
      if (!out.last || preferredFile) out.last = out.episodes[k];
    }
  }
  if (resumeEpisode) {
    const wanted = out.episodes[`S${resumeEpisode.season}E${resumeEpisode.episode}`];
    if (wanted?.resumeSecs) out.last = wanted;
  }
  return out;
}

/** The best of some copies: playable first, then the watch score (seeders, quality). */
const rank = (list) => [...list].sort((a, b) => (pickable(b) ? 1 : 0) - (pickable(a) ? 1 : 0) || watchScore(b.seeders, b.peers, b.quality) - watchScore(a.seeders, a.peers, a.quality));

/**
 * The copy that plays an episode among `torrents`: its own torrent first, else a pack of its
 * season, else a pack of the whole series. Packs say which episode to pick in them.
 */
export function episodeChoice(torrents, season, episode) {
  const own = rank(torrents.filter((t) => t.season === season && t.episode === episode && t.link));
  const pack = rank(torrents.filter((t) => t.season === season && t.episode === null && t.link));
  const all = rank(torrents.filter((t) => t.season === null && t.episode === null && t.link));
  // Keep the preference for a single episode among usable releases. A dead
  // individual listing should not hide an available pack.
  const options = [
    { torrent: own[0], pick: null, via: 'episode' },
    { torrent: pack[0], pick: { season, episode }, via: 'pack' },
    { torrent: all[0], pick: { season, episode }, via: 'completePack' },
  ].filter((choice) => choice.torrent);
  return options.find(({ torrent }) => pickable(torrent)) ?? options[0] ?? null;
}

/** Torrents of several lists, each once (one torrent listed by several indexers is one), best seeded first. */
function mergeTorrents(...lists) {
  const seen = new Map();
  for (const list of lists) {
    for (const t of list ?? []) {
      const id = t?.infoHash?.toLowerCase() ?? t?.key;
      if (id && !seen.has(id)) seen.set(id, t);
    }
  }
  return [...seen.values()].sort((a, b) => (b.seeders ?? 0) - (a.seeders ?? 0)).slice(0, COPIES_PER_TITLE);
}

export class Titles {
  /** @param {object} opts `retryMs`: how long an episode search that failed waits before it is asked again */
  constructor({ browse, metadata, search, library, watchSync, retryMs = 1500 }) {
    this.browse = browse;
    this.metadata = metadata;
    this.search = search;
    this.library = library;
    this.watchSync = watchSync;
    this.retryMs = retryMs;
    /** Copies found by searching, by page key: `{ at, torrents }`. */
    this.copies = new Map();
  }

  #cached(key) {
    const entry = this.copies.get(key);
    if (entry && entry.scope === this.search?.providerScope && Date.now() - entry.at < COPIES_TTL_MS) return entry;
    this.copies.delete(key);
    return null;
  }

  #known(key) {
    return this.#cached(key)?.torrents ?? [];
  }

  #edition(req) {
    if (req.kind !== 'tv' || tvmazeIdOf(req)) return req;
    const seed = this.browse.titles.get(req.key);
    if (!hasSeasonYear(req) && seed?.year === req.year && hasSeasonYear(seed)) req = { ...req, season: seed.season };
    const id = tvmazeIdOf(editionMeta(req, seed)) ?? tvmazeIdOf(editionMeta(req, seed?.meta)) ??
      tvmazeIdOf(editionMeta(req, this.metadata?.peek?.(req)));
    return id ? { ...req, tvmazeId: id } : req;
  }

  #seriesYears(req, copies = []) {
    if (req.kind !== 'tv') return new Set();
    const key = titleKey(req.title);
    const years = new Set(this.#cached(req.key)?.years);
    if (Number.isInteger(req.year)) years.add(req.year);
    for (const t of this.browse.titles.values()) {
      if (t.kind === 'tv' && titleKey(t.title) === key && Number.isInteger(t.year)) years.add(t.year);
    }
    for (const t of copies) {
      const year = copyYear(t);
      if (Number.isInteger(year)) years.add(year);
    }
    return years;
  }

  #torrents(req) {
    const copies = [...(this.browse.titles.get(req.key)?.torrents ?? []), ...this.#known(req.key)];
    const eligible = forEdition(req, copies, this.#seriesYears(req, copies))
      .filter((copy) => matchesAudioLanguage(copy, this.search?.audioLanguage));
    return mergeTorrents(eligible);
  }

  #progress(req, torrents) {
    const progress = progressFor(this.watchSync?.history() ?? this.library.list(), identityOf(req), this.#seriesYears(req), req.resumeFile, req.resumeEpisode);
    const language = this.search?.audioLanguage;
    if (!language) return progress;
    const eligible = new Set((torrents ?? this.#torrents(req)).map((copy) => copy.infoHash?.toLowerCase()).filter(Boolean));
    for (const item of new Set([progress.resume, progress.last, ...Object.values(progress.episodes)])) {
      if (item && !eligible.has(item.infoHash?.toLowerCase()) && !matchesAudioLanguage(item, language) &&
          !matchesAudioLanguage({ title: item.torrentName }, language)) item.canReopen = false;
    }
    return progress;
  }

  #remember(req, fresh) {
    const years = this.#seriesYears(req, fresh);
    const audioLanguage = this.search?.audioLanguage;
    const matches = forEdition(req, fresh, years).filter((copy) => matchesAudioLanguage(copy, audioLanguage));
    const known = forEdition(req, this.#known(req.key), years).filter((copy) => matchesAudioLanguage(copy, audioLanguage));
    const torrents = mergeTorrents(known, matches);
    // Entries are ordered by their last refresh, so only inspect the expired prefix.
    const now = Date.now();
    for (const [key, entry] of this.copies) {
      if (now - entry.at < COPIES_TTL_MS) break;
      this.copies.delete(key);
    }
    this.copies.delete(req.key);
    this.copies.set(req.key, { at: now, scope: this.search?.providerScope, torrents, years });
    return mergeTorrents(matches);
  }

  /** What is known now, with no request: torrents, information if cached, and progress. */
  page(req) {
    req = this.#edition(req);
    const t = this.browse.titles.get(req.key) ?? null;
    const torrents = this.#torrents(req);
    return {
      key: req.key,
      kind: req.kind,
      title: req.title,
      year: req.year,
      seeders: t?.seeders ?? null,
      torrents,
      best: torrents.reduce((best, x) => (best && bestScore(best) >= bestScore(x) ? best : x), null),
      info: editionMeta(req, this.metadata.peek(req)) ?? editionMeta(req, t?.meta),
      progress: this.#progress(req, torrents),
    };
  }

  /** The title's information and, for a series TVmaze knows, its episodes. */
  async info(req) {
    req = this.#edition(req);
    const found = await this.metadata.title(req, { lane: 'page' });
    const info = editionMeta(req, found) ?? editionMeta(req, this.browse.titles.get(req.key)?.meta);
    const tvmaze = req.kind === 'tv' ? tvmazeIdOf(req) ?? tvmazeIdOf(info) : null;
    const episodes = Number.isInteger(tvmaze) ? await this.metadata.episodes(tvmaze).catch(() => []) : [];
    return { info, episodes };
  }

  /**
   * Every copy the index has of the title (a series: of one season, when asked), merged with
   * what Browse knows. Only releases of this very title count: the same name, and for a film
   * the same year (or none).
   */
  async findCopies(req, { season = null } = {}) {
    const tv = req.kind === 'tv';
    const query = tv ? (Number.isInteger(season) ? `${req.title} S${String(season).padStart(2, '0')}` : req.title) : `${req.title}${req.year ? ` ${req.year}` : ''}`;
    const response = await this.search.quick(query, { categories: tv ? SERIES : MOVIES });
    const want = identityOf(req);
    const groups = groupResults(response.results, want.kind, { perTitle: COPIES_PER_TITLE }).filter((g) => {
      if (titleKey(g.title) !== want.key) return false;
      return tv || !want.year || g.year === null || Math.abs(g.year - want.year) <= 1;
    });
    this.#remember(req, groups.flatMap((g) => g.torrents));
    const all = this.#torrents(req);
    return { torrents: all, best: all.reduce((best, x) => (best && bestScore(best) >= bestScore(x) ? best : x), null) };
  }

  /**
   * The index's answer to an episode search, asked again when it failed: an index that did not
   * answer this once must not read as "no copy of this episode".
   *
   * `this.search.quick(query, { categories: SERIES })` resolves to `{ results, indexers }`,
   * where each of `indexers` is `{ name, results, error }` (`error` null when that index
   * answered), and rejects with a SearchError when no index answered at all. Waiting between
   * two asks: `await new Promise((r) => setTimeout(r, this.retryMs))`.
   *
   * @returns {Promise<{response: object|null, failure: Error|null}>} the last answer (null if
   *   none came) and the last thing that went wrong (null if the answer can be trusted)
   */
  async #askForEpisode(query) {
    let response = null;
    let failure = null;
    // Twice at most: the indexes ask clients to go easy, and every viewer's page asks them.
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, this.retryMs));
      try {
        response = await this.search.quick(query, { categories: SERIES });
        failure = null;
      } catch (err) {
        failure = err;
        continue;
      }
      // Something found, or every index answered: that is the answer. Nothing found while
      // an index failed is asked once more (search.js did not keep it), then trusted.
      if (response.results.length > 0 || !response.indexers || response.indexers.every((i) => i.error === null)) break;
    }
    return { response, failure };
  }

  /**
   * The copy that plays one episode, or null when the index has none: the file watched before
   * (its data is on disk), else a known copy, else one found by searching the index for
   * "Title S01E03". Rejects (with a SearchError saying why) when the index could not be asked.
   */
  async episode(req, season, episode) {
    const watched = this.#episodeHistory(req, season, episode);
    if (watched) return watched;
    let choice = episodeChoice(this.#torrents(req), season, episode);
    if (!choice || choice.via === 'completePack') {
      try {
        const fresh = await this.#searchEpisode(req, season, episode);
        // A newly discovered remake can rule out the undated pack we started with.
        choice = episodeChoice([...fresh, ...this.#torrents(req)], season, episode);
      } catch (error) {
        if (!choice) throw error;
      }
    }
    return choice ? this.#episodeSpec(choice.torrent, choice) : null;
  }

  /** Independent copies for a season gap. Known copies come before another index request. */
  async *episodeDownloadCopies(req, season, episode) {
    const watched = this.#episodeHistory(req, season, episode);
    if (watched) yield watched;
    const seen = new Set();
    const matches = (copies) => rank(copies.filter((t) => t.season === season && t.episode === episode && t.link));
    for (const t of matches(this.#torrents(req))) {
      seen.add(t.infoHash ?? t.link);
      yield this.#episodeSpec(t);
    }
    const fresh = await this.#searchEpisode(req, season, episode);
    for (const t of matches(fresh)) {
      if (seen.has(t.infoHash ?? t.link)) continue;
      yield this.#episodeSpec(t);
    }
  }

  #episodeHistory(req, season, episode) {
    const watched = this.#progress(this.#edition(req)).episodes[`S${season}E${episode}`];
    if (!watched?.source || watched.canReopen === false) return null;
    const { source, infoHash, fileIndex, title, torrentName, sizeBytes, offlineOnly } = watched;
    return { source, infoHash, fileIndex, title, torrentName, sizeBytes, pick: null, via: 'library', ...(offlineOnly && { offlineOnly }) };
  }

  #episodeSpec(t, { pick = null, via = 'episode' } = {}) {
    return { source: t.link, infoHash: t.infoHash ?? null, fileIndex: null, title: t.title,
      torrentName: t.title, sizeBytes: t.sizeBytes ?? null, pick, via };
  }

  async #searchEpisode(req, season, episode) {
    const { response, failure } = await this.#askForEpisode(`${req.title} ${episodeTag(season, episode)}`);
    if (failure) throw failure instanceof SearchError ? failure : new SearchError(describeError(failure));
    if (!response) return [];
    const wanted = identityOf(req).key;
    const found = groupResults(response.results, 'tv', { perTitle: COPIES_PER_TITLE }).filter((g) => titleKey(g.title) === wanted);
    if (found.length === 0) return [];
    return this.#remember(req, found.flatMap((g) => g.torrents));
  }
}

// Old cached Browse rows predate the year field on individual torrents.
const copyYear = (t) => t.year === undefined ? parseRelease(t.title)?.year ?? null : t.year;
const forEdition = (req, copies, years) => req.kind === 'tv'
  ? copies.filter((t) => seriesYearMatches(req.year, copyYear(t), years)) : copies;
