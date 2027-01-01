// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The Browse page: what performs best on the swarm right now. A few broad searches of the
// public index ("1080p", this year, "S01", in the film and series categories) are read into
// titles: each torrent's release name is parsed, torrents of the same film or series are
// grouped, and groups are ranked by their seeders. The rows come back at once with the
// torrents; posters and information arrive afterwards (metadata.js: the hero and first rows
// first, several at a time) and are pushed to the window as they do. Nothing here needs a key.

import { EventEmitter } from 'node:events';
import path from 'node:path';
import { JsonStore } from './store.js';
import { parseRelease, seriesKey, titleKey } from '../shared/release.js';
import { pickable } from '../shared/quality.js';
import { META_VERSION } from '../shared/meta/resolve.js';
import { editionMeta, hasSeasonYear } from '../shared/meta/tvmaze.js';
import { describeError } from './search.js';
import { FIRST_RELEASE_YEAR, genreKey, indexCategoryKind, matchesBrowseFilters } from '../shared/browse-filters.js';
import { indexScope, INDEX_PROVIDERS, indexEnabled } from '../shared/index-providers.js';

const ROWS_TTL_MS = 30 * 60 * 1000;
/** Rows built through an error (a search that failed, a source that did not answer) are trusted this long. */
const ROWS_RETRY_MS = 60 * 1000;
/** While Browse is on screen after an error, it asks again after these gaps (the last one repeats). */
const RETRY_DELAYS_MS = [15_000, 30_000, 60_000, 120_000];
const ROW_SIZE = 24;
const TORRENTS_PER_TITLE = 8;
const MOVIES = [2000];
const SERIES = [5000];

/** The index queries behind the rows. */
function queries() {
  const year = new Date().getFullYear();
  return [
    { id: 'films-1080p', q: '1080p', categories: MOVIES, kind: 'movie' },
    { id: 'films-year', q: String(year), categories: MOVIES, kind: 'movie' },
    { id: 'films-4k', q: '2160p', categories: MOVIES, kind: 'movie' },
    { id: 'series-1080p', q: '1080p', categories: SERIES, kind: 'tv' },
    { id: 'series-year', q: String(year), categories: SERIES, kind: 'tv' },
    { id: 'series-s01', q: 'S01', categories: SERIES, kind: 'tv' },
  ];
}

/**
 * A title's information as a Browse card and the hero use it: the poster, the large picture,
 * a short overview and a few facts. A title page asks for the rest (cast, seasons, episodes),
 * so a row of 24 titles does not carry it to the page.
 */
export function cardMeta(info) {
  if (!info) return null;
  const overview = typeof info.overview === 'string' && info.overview.length > 400 ? `${info.overview.slice(0, 399)}…` : info.overview ?? null;
  return {
    v: info.v,
    source: info.source,
    sourceId: info.sourceId,
    kind: info.kind,
    title: info.title,
    year: info.year,
    overview,
    poster: info.poster ?? null,
    image: info.image ?? null,
    backdrop: info.backdrop ?? null,
    backdropWidth: info.backdropWidth ?? null,
    backdropHD: info.backdropHD ?? null,
    imdbId: info.imdbId ?? info.ids?.imdb ?? null,
    rating: info.rating ?? null,
    genres: info.genres ?? [],
    network: info.network ?? null,
    status: info.status ?? null,
    runtimeMins: info.runtimeMins ?? null,
    link: info.link ?? null,
    episode: info.episode ?? null,
  };
}

/** Ranks a title's torrents for its Play button: playable first, then the most seeded. */
export const bestScore = (t) => (pickable(t) ? 1e6 : 0) + (t.seeders ?? 0);

/** Folds group `from` into group `into`. */
function mergeGroup(into, from) {
  into.seeders += from.seeders;
  into.peers += from.peers;
  into.torrents.push(...from.torrents);
  if (from.titleSeeders > into.titleSeeders) {
    into.titleSeeders = from.titleSeeders;
    into.title = from.title;
  }
  into.year ??= from.year;
  if (from.catalogueYear) into.catalogueYear = from.catalogueYear;
  if (from.catalogueGenres) into.catalogueGenres = [...new Set([...(into.catalogueGenres ?? []), ...from.catalogueGenres])];
}

/**
 * Groups search results into titles. Releases of one title are found however they spell it
 * (see `titleKey`); a film's undated releases join its dated group when there is just one.
 * Each title keeps its best torrents (most seeded first) and the sum of their seeders, which
 * is what "top performing" ranks by, and shows the spelling of its most seeded release.
 */
export function groupResults(results, kind, { perTitle = TORRENTS_PER_TITLE, seriesYears } = {}) {
  const groups = new Map();
  for (const r of results) {
    const parsed = parseRelease(r.title);
    if (!parsed) continue;
    if (kind === 'movie' && parsed.kind === 'tv') continue;
    if (kind === 'tv' && parsed.kind === 'movie' && parsed.season === null) continue;
    if (r.quality?.kind === 'notVideo' || r.quality?.kind === 'audio') continue;
    const tkey = titleKey(parsed.title);
    if (!tkey) continue;
    const editions = seriesYears?.get(tkey);
    const year = r.catalogueYear ?? parsed.year ?? (editions?.size === 1 ? editions.values().next().value : null);
    const key = kind === 'tv' ? seriesKey(parsed.title, year) : `movie:${tkey}:${year ?? ''}`;
    let g = groups.get(key);
    if (!g) {
      g = { key, base: `${kind}:${tkey}`, title: parsed.title, titleSeeders: -1, year, kind, seeders: 0, peers: 0, torrents: [], best: null, meta: null };
      groups.set(key, g);
    }
    if ((r.seeders ?? 0) > g.titleSeeders) {
      g.titleSeeders = r.seeders ?? 0;
      g.title = parsed.title;
    }
    g.year ??= parsed.year;
    if (r.catalogueYear) g.catalogueYear = r.catalogueYear;
    if (r.catalogueGenre && !g.catalogueGenres?.includes(r.catalogueGenre)) (g.catalogueGenres ??= []).push(r.catalogueGenre);
    g.seeders += r.seeders ?? 0;
    g.peers += r.peers ?? 0;
    g.torrents.push({
      title: r.title,
      key: r.key,
      link: r.link,
      magnet: r.magnet,
      infoHash: r.infoHash,
      seeders: r.seeders,
      peers: r.peers,
      sizeBytes: r.sizeBytes,
      quality: r.quality,
      reason: r.reason,
      audioLanguages: r.audioLanguages,
      indexers: r.indexers,
      published: r.published,
      year: parsed.year,
      season: parsed.season,
      episode: parsed.episode,
    });
  }
  for (const g of [...groups.values()]) {
    if (g.year !== null || (seriesYears?.get(titleKey(g.title))?.size ?? 0) > 1) continue;
    const dated = [...groups.values()].filter((o) => o !== g && o.base === g.base && o.year !== null);
    if (dated.length !== 1) continue;
    mergeGroup(dated[0], g);
    groups.delete(g.key);
  }
  const out = [...groups.values()];
  for (const g of out) {
    g.best = g.torrents.reduce((best, t) => (best && bestScore(best) >= bestScore(t) ? best : t), null);
    g.torrents.sort((a, b) => (b.seeders ?? 0) - (a.seeders ?? 0));
    if (g.kind === 'tv') setSeasonHint(g);
    g.torrents = g.torrents.slice(0, perTitle);
    delete g.titleSeeders;
    delete g.base;
  }
  out.sort((a, b) => b.seeders - a.seeders);
  return out;
}

function seriesYearsOf(hits) {
  const years = new Map();
  for (const hit of hits) {
    const parsed = parseRelease(hit.title);
    if (parsed?.kind !== 'tv' || !Number.isInteger(parsed.year)) continue;
    const key = titleKey(parsed.title);
    if (!years.has(key)) years.set(key, new Set());
    years.get(key).add(parsed.year);
  }
  return years;
}

function setSeasonHint(title) {
  const copy = title.torrents?.find((copy) => copy.year === title.year && hasSeasonYear(copy));
  if (copy) title.season = copy.season;
}

/** Older cached series put dated remakes on the same card. Split them before exposing the cache offline. */
function updateCachedSeries(rows) {
  const titles = [rows.hero, ...rows.rows.flatMap((r) => r.items)].filter(Boolean);
  const series = titles.filter((t) => t.kind === 'tv');
  for (const title of series) setSeasonHint(title);
  const legacy = series.filter((t) => t.torrents?.some((copy) => copy.year === undefined));
  if (!legacy.length) return;
  const seriesYears = seriesYearsOf(legacy.flatMap((t) => t.torrents));
  const split = new Map();
  for (const t of legacy) {
    if (!seriesYears.has(titleKey(t.title))) continue;
    const hits = [...t.torrents];
    if (t.best && !hits.some((copy) => copy.key === t.best.key)) hits.push(t.best);
    const groups = groupResults(hits, 'tv', { seriesYears });
    if (!groups.length) continue;
    split.set(t, groups.map((g) => ({
      ...g, seeders: groups.length === 1 ? t.seeders : g.seeders, peers: groups.length === 1 ? t.peers : g.peers,
      meta: t.meta?.year === g.year && Number.isInteger(g.year) ? t.meta : null,
    })));
  }
  rows.hero = split.get(rows.hero)?.[0] ?? rows.hero;
  for (const row of rows.rows) row.items = row.items.flatMap((t) => split.get(t) ?? [t]).slice(0, ROW_SIZE);
}

/** Whether any title in the rows has torrents behind it (the rows of an index that answered). */
const hasTorrents = (rows) => rows.rows.some((r) => r.items.some((t) => (t.torrents?.length ?? 0) > 0));

export class Browse extends EventEmitter {
  constructor({ dataDir, search, metadata, settings, retryDelaysMs = RETRY_DELAYS_MS }) {
    super();
    this.search = search;
    this.metadata = metadata;
    this.settings = settings;
    this.retryDelaysMs = retryDelaysMs;
    /** Builds in a row that ended in an error, and the timer for the next try. */
    this.failures = 0;
    this.retryTimer = null;
    this.store = new JsonStore(path.join(dataDir, 'browse-cache.json'), () => null);
    const cached = this.store.loadSync();
    this.cachedRows = cached && typeof cached === 'object' && Array.isArray(cached.rows) ? cached : null;
    if (this.cachedRows) updateCachedSeries(this.cachedRows);
    // Information of an older shape is looked up again, and so is everything a past run gave up on.
    for (const t of this.cachedRows ? [this.cachedRows.hero, ...this.cachedRows.rows.flatMap((r) => r.items)] : []) {
      if (!t) continue;
      if (t.meta && (!editionMeta(t, t.meta) || (t.meta.v !== META_VERSION && !String(t.key).startsWith('tvmaze:')))) t.meta = null;
      delete t.metaTried;
    }
    this.building = null;
    this.controller = null;
    this.catalogueController = null;
    this.catalogueAhead = null;
    this.catalogueTitles = new Map();
    this.catalogueRetry = null;
    this.visible = false;
    settings.on?.('change', (current, previous) => {
      const scopeChanged = indexScope(current?.search) !== indexScope(previous?.search);
      if (current?.browse?.enabled !== previous?.browse?.enabled || current?.browse?.fetchInfo !== previous?.browse?.fetchInfo ||
          scopeChanged) {
        this.cancelCatalogue();
        this.catalogueRetry = null;
        for (const key of this.catalogueTitles.keys()) this.titles.delete(key);
        this.catalogueTitles.clear();
      }
      if (scopeChanged) {
        this.titles.clear();
        this.enriching.clear();
        this.failures = 0;
        if (this.#hasMatchingRows()) this.#index(this.cachedRows);
      }
      if (this.enabled && !scopeChanged) return;
      this.controller?.abort();
      this.building = null;
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
      if (this.enabled && this.visible && this.hasIndexes) this.#refreshInBackground();
    });
    /** Keys whose information is being looked up. */
    this.enriching = new Map();
    /** Titles by key, across rows, so information is fetched once and found again for details. */
    this.titles = new Map();
    if (this.#hasMatchingRows()) this.#index(this.cachedRows);
  }

  setVisible(visible) {
    this.visible = Boolean(visible);
    if (!this.visible) this.cancelCatalogue();
    // Back on screen after an error, with no retry waiting (it came due while the page was away): ask now.
    if (this.visible && this.enabled && this.#hasMatchingRows() && this.cachedRows.error && !this.building && !this.retryTimer) {
      this.#refreshInBackground();
    }
  }

  get enabled() {
    return this.settings.settings.browse.enabled !== false;
  }

  get audioLanguage() {
    return this.settings.settings.search?.audioLanguage ?? '';
  }

  get providerScope() {
    return indexScope(this.settings.settings.search);
  }

  get hasIndexes() {
    return INDEX_PROVIDERS.some(({ key }) => indexEnabled(this.settings.settings.search, key));
  }

  cancelCatalogue(id) {
    if (id !== undefined && id !== this.catalogueId) return;
    this.catalogueController?.abort();
    this.catalogueController = null;
    this.#stopCatalogueAhead();
  }

  #stopCatalogueAhead() {
    this.catalogueAhead?.controller.abort();
    this.catalogueAhead = null;
  }

  /** A requested catalogue page is independent of the featured rows and never opens a torrent. */
  async catalogue({ kind = '', category = 0, year = '', genre = '', page = 0, id, cursor, prefetch = false } = {}) {
    if (!this.enabled) throw new Error('Browse is turned off.');
    const nativeKind = indexCategoryKind(category);
    if ((id !== undefined && (typeof id !== 'string' || id.length > 80)) ||
        !['', 'movie', 'tv'].includes(kind) || (category !== 0 && (!nativeKind || kind !== '')) || typeof genre !== 'string' || genre.length > 80 ||
        !Number.isSafeInteger(page) || page < 0 || page > 10000 || typeof year !== 'string' ||
        (year && (!/^\d{4}$/.test(year) || +year < FIRST_RELEASE_YEAR || +year > new Date().getFullYear() + 1))) {
      throw new Error('Invalid catalogue filter.');
    }
    const filters = { kind, category, genre, year };
    const pageKey = (at, positions) => JSON.stringify([filters, at, positions]);
    const key = pageKey(page, cursor);
    const retry = this.catalogueRetry?.key === key ? this.catalogueRetry : null;
    const ahead = !retry && this.catalogueAhead?.key === key ? this.catalogueAhead : null;
    if (ahead) this.catalogueAhead = null;
    this.cancelCatalogue();
    const controller = ahead?.controller ?? new AbortController();
    const { signal } = controller;
    this.catalogueController = controller;
    this.catalogueId = id;
    try {
      const kinds = nativeKind ? [nativeKind] : kind ? [kind] : ['movie', 'tv'];
      const prepared = ahead ? await ahead.promise : null;
      signal.throwIfAborted();
      const listing = retry ?? prepared ?? await this.#cataloguePage(kinds, { ...filters, page, cursor, signal });
      signal.throwIfAborted();
      const { items, hasMore, partial, next } = listing;
      const nextPageKey = pageKey(page + 1, next);
      if (prefetch === true && genre && hasMore && !partial && page < 10000) {
        // Look up the next page while this page's genre checks run, using each
        // provider's cursor to keep its place in the results.
        const nextController = new AbortController();
        const promise = this.#cataloguePage(kinds, { ...filters, page: page + 1, cursor: next, signal: nextController.signal })
          .catch(() => null);
        this.catalogueAhead = { key: nextPageKey, controller: nextController, promise };
      }
      const publish = (matches) => {
        if (!genre || !id || signal.aborted || !matches.length) return;
        this.#rememberCatalogue(matches);
        this.emit('catalogue-progress', { id, page, items: matches });
      };
      const unchecked = [];
      if (this.settings.settings.browse.fetchInfo) {
        const pending = [];
        for (const item of items) {
          item.meta = cardMeta(editionMeta(item, this.metadata.peek(item)));
          if (!item.meta) pending.push(item);
        }
        if (genre && id) {
          const confirmed = new Set(items.filter((item) =>
            (!year || item.catalogueYear || item.meta) && matchesBrowseFilters(item, filters)));
          publish([...confirmed]);
          // Artwork for already confirmed titles can wait behind genre checks.
          pending.sort((a, b) => Number(confirmed.has(a)) - Number(confirmed.has(b)));
        }
        // Bound work on a TV and stop scheduling lookups as soon as a filter is replaced.
        let metadataUnavailable = false;
        const enrich = async () => {
          while (pending.length && !signal.aborted && !metadataUnavailable) {
            const item = pending.shift();
            try {
              item.meta = cardMeta(editionMeta(item, await this.metadata.title(item, { lane: 'card' })));
              if (genre && id && matchesBrowseFilters(item, filters)) publish([item]);
            }
            catch {
              unchecked.push(item);
              metadataUnavailable = true;
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(4, pending.length) }, enrich));
        unchecked.push(...pending);
      }
      signal.throwIfAborted();
      // Index cursors already account for these releases. Hold the titles whose metadata
      // is needed by the current filter so a retry can finish this page, even at the end.
      const unverified = unchecked.filter((item) => !matchesBrowseFilters(item, filters));
      this.catalogueRetry = unverified.length ? { key: nextPageKey, items: unverified, hasMore, partial, next } : null;
      if (unchecked.length) this.#stopCatalogueAhead();
      const matches = items.filter((item) => matchesBrowseFilters(item, filters));
      this.#rememberCatalogue(matches);
      matches.sort((a, b) => b.seeders - a.seeders);
      return { items: matches, hasMore, partial: partial || unchecked.length > 0, cursor: next };
    } finally {
      if (this.catalogueController === controller) this.catalogueController = null;
    }
  }

  /** Keep the copies known for titles that can already be opened from the catalogue. */
  #rememberCatalogue(items) {
    for (const item of items) {
      const previous = this.titles.get(item.key);
      if (previous && previous !== item) {
        const copies = new Map([...previous.torrents, ...item.torrents].map((t) => [t.key, t]));
        // Keep featured titles in place so metadata lookups and row ownership survive.
        const featured = !this.catalogueTitles.has(item.key);
        const target = featured ? previous : item;
        target.torrents = [...copies.values()].sort((a, b) => bestScore(b) - bestScore(a)).slice(0, TORRENTS_PER_TITLE);
        target.best = target.torrents[0];
        if (featured) continue;
      }
      this.catalogueTitles.delete(item.key);
      this.catalogueTitles.set(item.key, item);
      this.titles.set(item.key, item);
    }
    while (this.catalogueTitles.size > 300) {
      const oldest = this.catalogueTitles.keys().next().value;
      this.titles.delete(oldest);
      this.catalogueTitles.delete(oldest);
    }
  }

  async #cataloguePage(kinds, { category, year, genre, page, cursor, signal }) {
    const pages = await Promise.allSettled(kinds.map((type) => {
      const position = cursor?.[type];
      return this.search.catalogue({
        categories: type === 'anime' ? [5070] : type === 'tv' ? SERIES : MOVIES, category, year, genre: genreKey(genre),
        page: Number.isSafeInteger(position) && position >= 0 && position <= 10000 ? position : page,
        cursor: position && typeof position === 'object' ? position : undefined, signal,
      });
    }));
    signal.throwIfAborted();
    if (pages.every((p) => p.status === 'rejected')) throw pages[0].reason;
    const items = [];
    const next = {};
    let hasMore = false;
    let partial = false;
    for (const [i, response] of pages.entries()) {
      const type = kinds[i];
      if (response.status === 'rejected') {
        partial = true;
        next[type] = cursor?.[type] ?? page;
        continue;
      }
      const { results, hasMore: more, partial: incomplete } = response.value;
      next[type] = response.value.cursor ?? (incomplete ? page : page + 1);
      hasMore ||= more;
      partial ||= incomplete;
      let grouped;
      if (type === 'anime') {
        const films = [], series = [];
        for (const release of results) (parseRelease(release.title)?.kind === 'movie' ? films : series).push(release);
        grouped = [...groupResults(series, 'tv'), ...groupResults(films, 'movie')];
      } else grouped = groupResults(results, type);
      for (const t of grouped) {
        if (category) t.catalogueCategories = [category];
        items.push(t);
      }
    }
    return { items, hasMore, partial, next };
  }

  #hasMatchingRows() {
    return this.cachedRows && this.#rowScope(this.cachedRows) === this.providerScope;
  }

  #rowScope(rows) {
    return rows.indexScope ?? indexScope({ audioLanguage: rows.audioLanguage });
  }

  /**
   * Whether rows can be shown without asking again: good rows for half an hour, rows built through
   * an error for a minute only, so one bad moment (offline at start-up, indexes that did not
   * answer) never leaves the page empty for long, or across a restart.
   */
  #trusted() {
    const rows = this.cachedRows;
    return this.#hasMatchingRows() && Date.now() - (rows.checkedAt ?? rows.fetchedAt) < (rows.error ? ROWS_RETRY_MS : ROWS_TTL_MS);
  }

  /** The build in progress, started when there is none. */
  #start() {
    if (!this.building) {
      const controller = new AbortController();
      this.controller = controller;
      this.building = this.#build(controller.signal).finally(() => {
        if (this.controller === controller) {
          this.building = null;
          this.controller = null;
        }
      });
    }
    return this.building;
  }

  /** What the page would show of rows: the error, the hero, and which titles are in which rows. */
  #signature(rows) {
    return JSON.stringify([rows.error, rows.hero?.key ?? null, rows.rows.map((r) => [r.id, r.items.map((t) => t.key)])]);
  }

  /**
   * Builds the rows and pushes them to the window when done. A retry that failed the same way
   * again stays quiet: a redraw moves the rows and drops the remote's focus, and the page
   * already shows that error.
   */
  #refreshInBackground() {
    const before = this.cachedRows ? this.#signature(this.cachedRows) : null;
    this.#start()
      .then((rows) => {
        if (rows && this.enabled && (!rows.error || this.#signature(rows) !== before)) this.emit('rows', this.#view(rows));
      })
      .catch(() => {});
  }

  /** The rows, from the cache when trusted (building in the background otherwise). */
  async rows({ refresh = false } = {}) {
    if (!this.enabled || !this.hasIndexes) return this.#view(null);
    if (this.#trusted() && !refresh) {
      this.#enrichAll(this.cachedRows);
      return this.#view(this.cachedRows);
    }
    if (this.#hasMatchingRows() && !refresh) {
      // Stale rows now, fresh ones once built.
      const stale = this.#view(this.cachedRows);
      this.#refreshInBackground();
      return stale;
    }
    return this.#view(await this.#start());
  }

  /** After a build that ended in an error, Browse asks again while it is on screen: soon at first, then less often. */
  #watch(built) {
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (!built.error || !this.enabled) {
      this.failures = 0;
      return;
    }
    const delay = this.retryDelaysMs[Math.min(this.failures, this.retryDelaysMs.length - 1)];
    this.failures += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.visible && this.enabled && !this.building) this.#refreshInBackground();
    }, delay);
    this.retryTimer.unref?.();
  }

  #view(rows) {
    const audioLanguage = this.audioLanguage;
    const indexScope = this.providerScope;
    if (!this.enabled || !this.hasIndexes || !rows || this.#rowScope(rows) !== indexScope) {
      return { fetchedAt: 0, error: null, hero: null, rows: [], audioLanguage, indexScope, disabled: !this.enabled, noIndexes: !this.hasIndexes };
    }
    return {
      fetchedAt: rows.fetchedAt,
      error: rows.error,
      audioLanguage,
      indexScope,
      hero: rows.hero ? this.#withMeta(rows.hero) : null,
      rows: rows.rows.map((r) => ({ id: r.id, title: r.title, items: r.items.map((t) => this.#withMeta(t)) })),
    };
  }

  /** A title for the page: with what is known about it, as a card needs it. */
  #withMeta(t) {
    const known = this.titles.get(t.key) ?? t;
    // Found on an earlier run (or for another row): there at once, with the rows.
    if (!known.meta && this.settings.settings.browse.fetchInfo) {
      const cached = editionMeta(t, this.metadata.peek(t));
      if (cached) known.meta = cached;
    }
    return { ...t, meta: cardMeta(editionMeta(t, known.meta) ?? editionMeta(t, t.meta)) };
  }

  /**
   * Indexes the rows' titles by key. Fresh rows replace older titles (their torrents are newer),
   * keeping the information already found; within one build, the first row a title is in wins
   * (the top rows merge every list's torrents).
   */
  #index(rows) {
    const seen = new Set();
    const put = (t) => {
      if (seen.has(t.key)) return;
      seen.add(t.key);
      this.catalogueTitles.delete(t.key);
      const old = this.titles.get(t.key);
      if (old && old !== t) {
        t.meta ??= old.meta ?? null;
        t.metaTried ??= old.metaTried;
      }
      this.titles.set(t.key, t);
    };
    if (rows.hero) put(rows.hero);
    for (const r of rows.rows) for (const t of r.items) put(t);
  }

  async #build(signal) {
    const settings = this.settings.settings;
    const audioLanguage = this.audioLanguage;
    const indexScope = this.providerScope;
    const rows = [];
    let error = null;
    const byId = {};
    const results = await Promise.all(
      queries().map(async (spec) => {
        try {
          const response = await this.search.quick(spec.q, { categories: spec.categories, signal, audioLanguage });
          return { spec, hits: response.results };
        } catch (err) {
          error ??= describeError(err);
          return { spec, hits: [] };
        }
      }),
    );
    if (signal.aborted || !this.enabled || indexScope !== this.providerScope) return null;
    // Undated copies can join one edition only if every shelf agrees on the premiered year.
    const seriesYears = seriesYearsOf(results.filter(({ spec }) => spec.kind === 'tv').flatMap(({ hits }) => hits));
    for (const { spec, hits } of results) byId[spec.id] = groupResults(hits, spec.kind, { seriesYears: spec.kind === 'tv' ? seriesYears : null });
    const merge = (...lists) => {
      const seen = new Map();
      for (const list of lists) {
        for (const g of list) {
          const prev = seen.get(g.key);
          if (!prev) seen.set(g.key, { ...g, torrents: [...g.torrents] });
          else {
            const have = new Set(prev.torrents.map((t) => t.key));
            for (const t of g.torrents) if (!have.has(t.key)) prev.torrents.push(t);
            prev.torrents.sort((a, b) => (b.seeders ?? 0) - (a.seeders ?? 0));
            prev.torrents = prev.torrents.slice(0, TORRENTS_PER_TITLE);
            prev.seeders = Math.max(prev.seeders, g.seeders);
            if ((g.best?.seeders ?? 0) > (prev.best?.seeders ?? 0) && pickable(g.best ?? {}) === pickable(prev.best ?? {})) prev.best = g.best;
          }
        }
      }
      return [...seen.values()].sort((a, b) => b.seeders - a.seeders);
    };
    const films = merge(byId['films-1080p'] ?? [], byId['films-year'] ?? [], byId['films-4k'] ?? []);
    const series = merge(byId['series-1080p'] ?? [], byId['series-year'] ?? [], byId['series-s01'] ?? []);
    const year = new Date().getFullYear();
    const row = (id, title, items) => (items.length > 0 ? rows.push({ id, title, items: items.slice(0, ROW_SIZE) }) : null);
    row('top-films', 'Top films on the swarm', films);
    row('top-series', 'Top series on the swarm', series);
    row('new-films', `New films of ${year}`, (byId['films-year'] ?? []).filter((g) => g.year === year));
    row('new-series', `Series of ${year}`, (byId['series-year'] ?? []).filter((g) => g.year === year || g.torrents.some((t) => /\b(S0?1)\b/i.test(t.title))));
    row('films-4k', 'Films in 4K', byId['films-4k'] ?? []);
    row('complete-seasons', 'Complete seasons', (byId['series-s01'] ?? []).filter((g) => g.torrents.some((t) => t.episode === null)));
    if (this.enabled && settings.browse.fetchInfo) {
      try {
        const [web, tv] = await Promise.all([this.metadata.schedule('web').catch(() => []), this.metadata.schedule('tv').catch(() => [])]);
        const asTitle = (t) => ({ key: `tvmaze:${t.sourceId}`, title: t.title, year: t.year, kind: 'tv', seeders: null, peers: null, torrents: [], best: null, meta: t, scheduled: t.episode });
        const keep = (list) => {
          const seen = new Set();
          return list
            .filter((t) => t.poster && (!t.type || ['Scripted', 'Animation', 'Documentary'].includes(t.type)) && !seen.has(t.sourceId) && seen.add(t.sourceId))
            .sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0) || (b.popularity ?? 0) - (a.popularity ?? 0))
            .slice(0, ROW_SIZE)
            .map(asTitle);
        };
        row('streaming-today', 'Streaming today', keep(web));
        row('tv-tonight', 'On TV tonight', keep(tv));
      } catch (err) {
        error ??= err?.message ?? String(err);
      }
    }
    if (signal.aborted || !this.enabled || indexScope !== this.providerScope) return null;
    const hero = films[0] ?? series[0] ?? null;
    const previous = this.#hasMatchingRows() ? this.cachedRows : null;
    if (films.length + series.length === 0 && error !== null && previous && hasTorrents(previous)) {
      // The index gave nothing this time: the rows already read stay (with the error beside them,
      // and their own read time) instead of being replaced by a page without its torrents.
      previous.error = error;
      previous.checkedAt = Date.now();
      this.#enrichAll(previous);
      this.#watch(previous);
      return previous;
    }
    const built = { fetchedAt: Date.now(), error, hero, rows, audioLanguage, indexScope };
    this.cachedRows = built;
    this.#index(built);
    this.store.save(built);
    this.#enrichAll(built);
    this.#watch(built);
    return built;
  }

  /** Asks for every title's information: the hero and first two rows first, the rest after. */
  #enrichAll(rows) {
    if (!this.enabled || !this.settings.settings.browse.fetchInfo) return;
    const first = [rows.hero, ...(rows.rows[0]?.items ?? []), ...(rows.rows[1]?.items ?? [])].filter(Boolean);
    for (const t of first) this.#enrich(t.key, 'card');
    for (const r of rows.rows.slice(2)) for (const t of r.items) this.#enrich(t.key, 'background');
  }

  #enrich(key, lane) {
    const t = this.titles.get(key);
    if (!t || t.meta || t.metaTried || this.enriching.has(key)) return;
    this.enriching.set(key, t);
    this.metadata
      .title(t, { lane })
      .then((meta) => {
        if (!this.enabled || this.titles.get(key) !== t) return;
        t.metaTried = true;
        if (!editionMeta(t, meta)) return;
        t.meta = meta;
        this.emit('title-meta', { key, meta: cardMeta(meta) });
      })
      // Offline or a busy source: asked again when the rows are next shown.
      .catch(() => {})
      .finally(() => { if (this.enriching.get(key) === t) this.enriching.delete(key); });
  }

  flush() {
    return this.store.flush();
  }
}
