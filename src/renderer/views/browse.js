// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The Browse page: a hero and rows of posters, the way a streaming service opens. The rows
// are what performs best on the swarm (the most seeded films and series on the public index,
// grouped by title) plus what is streaming and airing today; posters and information fill in
// as they arrive. A card opens the title's own page (title.js).

import { h, icon, ICONS, replace, clear, prefersReducedMotion } from '../lib/dom.js';
import { ChoiceField } from '../lib/choice-menu.js';
import { recentPlayback } from '../lib/recent-playback.js';
import { BannerArt } from '../lib/banner-art.js';
import { posterCard, fillCard, rankCard } from './poster-card.js';
import { parseRelease, seriesKey, titleKey } from '../../shared/release.js';
import { watchedRelease } from '../../shared/copies.js';
import { editionMeta, titleSeriesId, tvmazeIdOf } from '../../shared/meta/tvmaze.js';
import { formatTime } from '../../shared/format.js';
import { fileKey, resumePosition } from '../../shared/watch.js';
import { BROWSE_GENRES, FIRST_RELEASE_YEAR, browseYear, genreKey, indexCategoryKind, matchesBrowseFilters } from '../../shared/browse-filters.js';
import { DEFAULT_INDEX_SCOPE, INDEX_PROVIDERS, indexEnabled, indexScope } from '../../shared/index-providers.js';
import { APP_URL, appLink } from '../../shared/app-link.js';

/** How long Browse is on screen before its hero's best torrent is preloaded. */
const HERO_PRELOAD_DELAY_MS = 3000;
/** Cards of a top row shown with their rank. */
const TOP_RANKS = 10;
/** Titles in the Continue watching row, most recently watched first. */
const CONTINUE_COUNT = 12;
/**
 * What the library says is worth continuing, one card per title: the film, or the series at
 * its last episode, with how far it got.
 */
export function continueWatching(items) {
  const out = [];
  const seen = new Set();
  const watched = items.map((item) => ({ item, release: item.watchRelease ?? watchedRelease(item) }))
    .filter(({ release }) => release && titleKey(release.title));
  const idsByEdition = new Map();
  for (const { release } of watched) {
    const id = tvmazeIdOf(release);
    if (release.kind !== 'tv' || !id || !Number.isInteger(release.year)) continue;
    const edition = seriesKey(release.title, release.year);
    const previous = idsByEdition.get(edition);
    idsByEdition.set(edition, previous === undefined || previous === id ? id : null);
  }
  for (const { item: it, release: p } of watched) {
    if (resumePosition(it) === null) continue;
    const kind = p.kind === 'tv' ? 'tv' : 'movie';
    const key = kind === 'tv' ? p.seriesKey ?? seriesKey(p.title, p.year) : `movie:${titleKey(p.title)}:${p.year ?? ''}`;
    const tvmazeId = kind === 'tv' ? tvmazeIdOf(p) ?? idsByEdition.get(seriesKey(p.title, p.year)) ?? null : null;
    const identity = tvmazeId ? `tvmaze:${tvmazeId}` : key;
    if (seen.has(identity)) continue;
    seen.add(identity);
    const { season, episode } = p;
    const left = it.durationSecs ? it.durationSecs - it.positionSecs : null;
    out.push({
      key,
      kind,
      title: p.title,
      year: p.year,
      season,
      ...(tvmazeId ? { tvmazeId } : {}),
      seeders: null,
      meta: null,
      release: it.torrentName ?? (it.infoHash ? it.title : [p.title, p.year, kind === 'tv' && season !== null && episode !== null ? `S${season}E${episode}` : null].filter(Boolean).join(' ')),
      ...(kind === 'tv' && Number.isInteger(season) && Number.isInteger(episode) && { resumeEpisode: { season, episode } }),
      ...(it.infoHash && Number.isInteger(it.fileIndex) ? { resumeFile: fileKey(it) } : {}),
      progress: it.durationSecs ? Math.min(1, it.positionSecs / it.durationSecs) : null,
      note: kind === 'tv' && season !== null && episode !== null
        ? `S${season} E${episode} · Resume from ${formatTime(it.positionSecs)}`
        : left !== null ? `${formatTime(left)} left` : `at ${formatTime(it.positionSecs)}`,
    });
    if (out.length >= CONTINUE_COUNT) break;
  }
  return out;
}

const SCROLL_STEP = 0.8;
const browseName = (title) => title.meta?.title || title.title;
const DEFAULT_CATEGORIES = [['', 'All titles'], ['movie', 'Films'], ['tv', 'Series']];

function mergeBrowseTitles(first, other) {
  const copies = new Map();
  for (const copy of [...(first.torrents ?? []), ...(other.torrents ?? [])]) {
    const id = copy.infoHash ?? copy.key ?? copy.link;
    if (!copies.has(id)) copies.set(id, copy);
  }
  const meta = first.meta && other.meta ? { ...other.meta, ...first.meta,
    poster: first.meta.poster ?? other.meta.poster, rating: first.meta.rating ?? other.meta.rating,
    genres: [...new Set([...(first.meta.genres ?? []), ...(other.meta.genres ?? [])])],
  } : first.meta ?? other.meta;
  const torrents = [...copies.values()];
  const seeders = Math.max(first.seeders ?? 0, other.seeders ?? 0, torrents.reduce((sum, copy) => sum + (copy.seeders ?? 0), 0));
  return { ...other, ...first, meta, seeders, best: first.best ?? other.best,
    catalogueYear: first.catalogueYear ?? other.catalogueYear,
    catalogueCategories: [...new Set([...(first.catalogueCategories ?? []), ...(other.catalogueCategories ?? [])])],
    catalogueGenres: [...new Set([...(first.catalogueGenres ?? []), ...(other.catalogueGenres ?? [])])],
    torrents,
  };
}

/**
 * Why Browse shows only some titles in a browser tab (src/web/watchable.js: `refused` and
 * `resetsAt`), and where the rest plays.
 */
export function limitedText({ refused = null, resetsAt = null } = {}, now = Date.now()) {
  // More than a day off: the relay's 30-day budget is used up, not the day's allowance.
  const month = refused === 'relayAllowance' && resetsAt && resetsAt - now > 24 * 3600_000 ? new Date(resetsAt).toLocaleDateString([], { day: 'numeric', month: 'long' }) : null;
  const at = resetsAt ? new Date(resetsAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : null;
  const back = at ? ` It starts again at ${at}.` : '';
  const why =
    {
      relayAllowance: month ? `The Torflix relay has used up this month's allowance for all members. It starts again on ${month}.` : `The Torflix relay has used up today's allowance for all members.${back}`,
      memberAllowance: `You have used up your Torflix relay allowance for today.${back}`,
      banned: 'The Torflix relay does not serve this account.',
    }[refused] ?? 'The Torflix relay is not answering right now, and no Torflix bridge is online.';
  return `${why} Until a relay or a bridge can fetch for you, this browser plays only what other viewers are sharing, so Browse shows just that. Torflix on your computer plays all of it now.`;
}

export class BrowseView {
  constructor(root, { api, onPlay, onOpenTitle, onSearch, fetchArtwork, onError, onPlayPost = () => {}, onCommunity = () => {} }) {
    this.onPlayPost = onPlayPost;
    this.onCommunity = onCommunity;
    this.root = root;
    this.api = api;
    this.onPlay = onPlay;
    this.onOpenTitle = onOpenTitle;
    this.onSearch = onSearch;
    this.onError = onError;
    this.heroArt = new BannerArt('hero-back', fetchArtwork);
    this.view = null;
    this.enabled = true;
    this.audioLanguage = '';
    this.providerScope = DEFAULT_INDEX_SCOPE;
    this.hasIndexes = true;
    this.visible = false;
    this.loadRequest = 0;
    this.continueRequest = 0;
    this.continueDeferred = false;
    this.loading = false;
    this.cards = new Map();
    this.matchCards = new Map();
    this.titles = new Map();
    this.catalogue = null;
    this.catalogueSettings = '';
    this.optionsRequest = 0;
    this.explicitCategory = false;
    this.filterFrame = null;
    this.render();
  }

  render() {
    this.hero = h('section.hero');
    this.rowsEl = h('div.rows');
    this.status = h('p.browse-status', { 'aria-live': 'polite' });
    this.limitedEl = h('div.browse-limited-wrap');
    this.continueEl = h('div.rows.continue-rows');
    this.watchingEl = h('div.rows.continue-rows');
    this.continueEl.addEventListener('focusout', (event) => {
      if (this.visible && this.continueDeferred && !this.continueEl.contains(event.relatedTarget)) {
        queueMicrotask(() => this.loadContinue());
      }
    });
    this.fields = {};
    const field = (key, label, options, layout) => {
      const choice = new ChoiceField(label, options, {
        layout, attrs: { dataset: { key: 'browse-' + key } },
        onSelect: key === 'kind' ? () => { this.explicitCategory = true; } : undefined,
        onChange: (value) => {
          if (key === 'genre' && value && !this.explicitCategory && !this.fields.kind.value) this.fields.kind.value = 'movie';
          this.changeFilters();
        },
      });
      this.fields[key] = choice;
      return h('div.browse-field', null, h('span', { 'aria-hidden': 'true' }, label), choice.button);
    };
    this.reset = h('button.btn.small', { type: 'button', hidden: true, onclick: () => {
      this.fields.kind.button.focus();
      this.resetFilters();
    } }, 'Clear filters');
    this.filters = h('div.browse-filters', { role: 'group', 'aria-label': 'Filter and sort Browse titles', hidden: true },
      field('kind', 'Category', DEFAULT_CATEGORIES, 'categories'),
      field('genre', 'Genre', [['', 'All genres']], 'grid'),
      field('year', 'Release year', [['', 'All years']], 'years'),
      field('sort', 'Sort by', [['', 'Most seeded'], ['year', 'Newest first'], ['rating', 'Highest rated'], ['name', 'Title A–Z']]),
      this.reset);
    this.matches = h('ul.browse-grid', { role: 'list', dataset: { row: 'filtered' } });
    this.matchCount = h('p', { role: 'status' });
    this.more = h('button.btn', { type: 'button', hidden: true, dataset: { key: 'browse-more' },
      onclick: () => this.loadCatalogue() }, 'Load more');
    this.filtered = h('section.browse-matches', { hidden: true, 'aria-label': 'Filtered titles' }, this.matchCount, this.matches, this.more);
    replace(this.root, h('div.browse', null, this.hero, this.status, this.limitedEl, this.filters, this.filtered, this.continueEl, this.watchingEl, this.rowsEl));
    this.updateFilters();
  }

  /** The page is on screen: load it (once) and let the main process fill in information. */
  show() {
    this.visible = true;
    this.heroArt.refresh();
    this.api.browseVisible(true).catch(() => {});
    if (!this.view && !this.loading) this.load();
    this.loadIndexOptions();
    this.changeFilters();
    this.loadContinue();
    this.loadWatching();
  }

  /**
   * The "What people are watching" row: what members of the community played today and
   * yesterday, then the newest posts. Members see it; someone with no account is shown where
   * to make one, and nothing is asked of the community's service for them.
   */
  async loadWatching() {
    if (!this.api.social || this.watchingEl.contains(document.activeElement)) return;
    const heading = h('h2', null, 'What people are watching');
    const status = await this.api.social('status').catch(() => null);
    if (!status?.available) return clear(this.watchingEl);
    if (!status.account) {
      if (this.watchingSignature === 'gate') return;
      this.watchingSignature = 'gate';
      return replace(
        this.watchingEl,
        h('section.browse-row', { 'aria-label': 'What people are watching' }, heading, h('p.watching-gate', null, 'Members of Torflix Social see here what other members are playing. ', h('button.btn.secondary.small', { type: 'button', onclick: () => this.onCommunity() }, 'Join'))),
      );
    }
    const listed = (await this.api.social('watching').catch(() => null))?.posts ?? null;
    if (!listed) return;
    // Only what this device can play (in a browser, what WebRTC peers have).
    const posts = listed.filter((p) => p.playable !== false);
    const signature = posts.map((p) => `${p.id}|${p.plays}`).join(',');
    if (signature === this.watchingSignature) return;
    this.watchingSignature = signature;
    if (posts.length === 0) {
      return replace(this.watchingEl, h('section.browse-row', { 'aria-label': 'What people are watching' }, heading, h('p.watching-gate', null, 'Nothing here can be played on this device right now. ', h('button.btn.secondary.small', { type: 'button', onclick: () => this.onCommunity() }, 'Open Social'))));
    }
    const cards = posts.map((post) => {
      const parsed = parseRelease(post.title);
      const t = { key: `post:${post.id}`, kind: parsed?.kind ?? 'movie', title: parsed?.title || post.title, year: parsed?.year ?? null, seeders: null, meta: null };
      const card = posterCard(t, { onOpen: () => this.onPlayPost(post) });
      const fill = (meta) => {
        if (meta) t.meta = meta;
        fillCard(card, t);
        card.querySelector('.card-sub').textContent = `${post.watched ? `${post.plays} ${post.plays === 1 ? 'play' : 'plays'}` : 'new'} · ${post.authorName}`;
      };
      fill(null);
      this.api.lookupRelease(post.title).then((meta) => meta && fill(meta), () => {});
      return card;
    });
    replace(this.watchingEl, h('section.browse-row', { 'aria-label': 'What people are watching' }, heading, h('div.row-scroller', null, h('ul.poster-row', { role: 'list', dataset: { row: 'watching' } }, cards))));
  }

  /** The Continue watching row, from the library: what was stopped partway, newest first. */
  async loadContinue() {
    if (!this.enabled) return;
    const request = ++this.continueRequest;
    const list = continueWatching(await (this.api.continueHistory?.() ?? this.api.libraryItems()).catch(() => []));
    if (!this.enabled || request !== this.continueRequest) return;
    const signature = list.map((t) => `${t.key}|${t.tvmazeId ?? ''}|${t.resumeFile ?? ''}|${t.note}`).join(',');
    // Redrawn only when it changed, and never under the remote's focus.
    this.continueDeferred = signature !== this.continueSignature && this.continueEl.contains(document.activeElement);
    if (signature === this.continueSignature || this.continueDeferred) return;
    this.continueSignature = signature;
    if (list.length === 0) return clear(this.continueEl);
    const cards = list.map((t) => {
      const known = this.titles.get(t.key);
      const card = posterCard(t, { onOpen: () => {
        const current = this.titles.get(t.key);
        const id = titleSeriesId(current);
        this.onOpenTitle(current && (!t.tvmazeId || !id || t.tvmazeId === id)
          ? { ...current, ...t, meta: editionMeta(t, current.meta) ?? t.meta } : t);
      } });
      const progress = t.progress === null ? null : h('span.card-progress', null,
        h('span', { style: { width: `${Math.round(t.progress * 100)}%` } }));
      const fill = (meta) => {
        if (editionMeta(t, meta)) t.meta = meta;
        fillCard(card, t);
        card.querySelector('.card-sub').textContent = t.note;
        const poster = card.querySelector('.poster');
        if (progress && progress.parentElement !== poster) poster.append(progress);
      };
      fill(known?.meta);
      if (!t.meta) this.api.lookupRelease(t.release).then((meta) => meta && fill(meta), () => {});
      return card;
    });
    replace(this.continueEl, h('section.browse-row', { 'aria-label': 'Continue watching' }, h('h2', null, 'Continue watching'), h('div.row-scroller', null, h('ul.poster-row', { role: 'list', dataset: { row: 'continue' } }, cards))));
  }

  hide() {
    this.visible = false;
    if (this.catalogue?.loading) {
      this.catalogue.request++;
      this.catalogue.loading = false;
      this.catalogue.interrupted = true;
    }
    this.api.browseVisible(false).catch(() => {});
  }

  setCatalogueSettings(settings) {
    const scope = indexScope(settings.search);
    const key = JSON.stringify([settings.browse.fetchInfo, scope]);
    if (this.catalogueSettings === key) return;
    const changed = this.providerScope !== scope;
    this.providerScope = scope;
    this.catalogueSettings = key;
    this.hasIndexes = INDEX_PROVIDERS.some(({ key }) => indexEnabled(settings.search, key));
    this.canCheckGenres = settings.browse.fetchInfo || indexEnabled(settings.search, 'theRarBg') || indexEnabled(settings.search, 'kickassTorrents');
    this.fetchInfo = settings.browse.fetchInfo;
    this.indexOptions = null;
    this.optionsRequest++;
    this.clearCatalogue();
    if (changed) {
      this.audioLanguage = settings.search?.audioLanguage ?? '';
      this.loadRequest++;
      this.loading = false;
      clearTimeout(this.heroTimer);
      this.setRows({ hero: null, rows: [], audioLanguage: this.audioLanguage, indexScope: scope, disabled: !this.enabled });
      this.view = null;
      if (this.visible && this.enabled) this.load();
    }
    if (this.visible) this.loadIndexOptions();
    this.changeFilters();
  }

  async loadIndexOptions() {
    if (!this.enabled || !this.api.browseFilters) return;
    const request = ++this.optionsRequest;
    try {
      const options = await this.api.browseFilters();
      if (request !== this.optionsRequest || !this.enabled) return;
      this.indexOptions = options;
      const previous = this.fields.kind.value;
      this.updateFilters();
      if (previous !== this.fields.kind.value) this.changeFilters();
    } catch { /* The built-in choices and cached titles still work offline. */ }
  }

  clearCatalogue() {
    const c = this.catalogue;
    if (c?.id && (c.loading || c.filters.genre)) this.api.browseCatalogue({ cancel: c.id }).catch(() => {});
    this.catalogue = null;
  }

  resetFilters() {
    for (const field of Object.values(this.fields)) field.value = '';
    this.explicitCategory = false;
    this.changeFilters();
  }

  changeFilters() {
    const { kind, genre, year, sort } = this.fields;
    const active = this.enabled && Boolean(kind.value || genre.value || year.value || sort.value);
    const category = Number(kind.value) || 0;
    const filters = { kind: category ? '' : kind.value, category, genre: genre.value, year: year.value };
    const key = JSON.stringify(filters);
    if (!active || this.catalogue?.key !== key) this.clearCatalogue();
    if (active && this.hasIndexes && this.visible && this.api.browseCatalogue) {
      this.catalogue ??= { key, filters, items: new Map(), page: 0, request: 0, hasMore: true };
      if (((!this.catalogue.page && !this.catalogue.error) || this.catalogue.interrupted) && !this.catalogue.loading) {
        this.loadCatalogue();
        return;
      }
    }
    this.filterTitles();
  }

  async loadCatalogue() {
    const c = this.catalogue;
    if (!c || c.loading || !c.hasMore) return;
    const request = ++c.request;
    c.id = crypto.randomUUID();
    const focusMore = document.activeElement === this.more;
    const previousCards = focusMore ? new Set(this.matchCards.keys()) : null;
    c.loading = true;
    c.interrupted = false;
    c.error = false;
    this.filterTitles();
    try {
      const target = this.matchCards.size + 12;
      // A page of releases can collapse to one film, or none in the requested genre.
      // Show each page as it arrives and bound the work done by one user action.
      for (let batch = 0; batch < 3; batch++) {
        const response = await this.api.browseCatalogue({ ...c.filters, page: c.page, id: c.id, cursor: c.cursor,
          prefetch: Boolean(c.filters.genre && this.canCheckGenres !== false) });
        if (c !== this.catalogue || request !== c.request) return;
        this.#mergeCatalogueItems(c, response.items);
        c.cursor = response.cursor;
        if (response.cursor || !response.partial) c.page++;
        c.hasMore = response.hasMore || response.partial;
        c.partial = response.partial;
        c.retry = response.partial && !response.hasMore;
        this.filterTitles();
        if (!response.hasMore || response.partial || this.matchCards.size >= target || (c.filters.genre && this.canCheckGenres === false)) break;
      }
    } catch {
      if (c === this.catalogue && request === c.request) c.error = true;
    } finally {
      if (c === this.catalogue && request === c.request) {
        c.loading = false;
        this.updateFilters();
        if (focusMore && (document.activeElement === this.more || (this.more.hidden && document.activeElement === document.body))) {
          const firstNew = [...this.matchCards].find(([key]) => !previousCards.has(key))?.[1];
          if (firstNew) firstNew.focus();
          else if (this.more.hidden) this.fields.kind.button.focus();
        }
      }
    }
  }

  handleCatalogueProgress({ id, page, items }) {
    const c = this.catalogue;
    if (!this.visible || !c?.loading || c.id !== id || c.page !== page) return;
    this.#mergeCatalogueItems(c, items);
    this.#scheduleFilterUpdate();
  }

  #mergeCatalogueItems(c, items) {
    for (const item of items) {
      const previous = c.items.get(item.key);
      c.items.set(item.key, previous ? mergeBrowseTitles(previous, item) : item);
    }
  }

  setEnabled(enabled) {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    this.loadRequest++;
    this.loading = false;
    clearTimeout(this.heroTimer);
    if (!enabled) {
      this.clearCatalogue();
      this.continueSignature = null;
      clear(this.continueEl);
      this.setRows({ hero: null, rows: [], disabled: true });
    }
    else {
      this.view = null;
      if (this.visible) this.show();
    }
  }

  async load({ refresh = false } = {}) {
    if (!this.enabled) return;
    const request = ++this.loadRequest;
    if (refresh) this.heroArt.retry();
    this.loading = true;
    if (!this.view || refresh) replace(this.status, h('span.pending', null, h('span.pulse'), 'Reading the swarm for the best-seeded films and series…'));
    try {
      const view = await this.api.browseRows({ refresh });
      if (request === this.loadRequest) this.setRows(view);
    } catch (err) {
      if (request !== this.loadRequest) return;
      replace(this.status, h('span.error', null, err.message));
      this.onError(err);
    } finally {
      if (request === this.loadRequest) this.loading = false;
    }
  }

  setRows(view) {
    if (!view.disabled && (!this.enabled || (view.audioLanguage ?? '') !== this.audioLanguage ||
        (view.indexScope ?? DEFAULT_INDEX_SCOPE) !== this.providerScope)) return;
    if (this.filterFrame !== null) {
      cancelAnimationFrame(this.filterFrame);
      this.filterFrame = null;
    }
    this.view = view;
    this.titles.clear();
    for (const row of view.rows) for (const t of row.items) {
      const previous = this.titles.get(t.key);
      if (!previous) this.titles.set(t.key, t);
      else this.titles.set(t.key, mergeBrowseTitles(previous, t));
    }
    if (view.hero && !this.titles.has(view.hero.key)) this.titles.set(view.hero.key, view.hero);
    for (const [key, card] of this.matchCards) {
      const t = this.titles.get(key);
      if (t) fillCard(card, t);
    }
    this.renderAll();
    this.updateFilters();
  }

  updateFilters() {
    const titles = this.filterableTitles();
    this.filters.hidden = !this.enabled;
    const genres = new Map((this.fetchInfo === false ? [] : BROWSE_GENRES).map((g) => [genreKey(g), g]));
    for (const genre of this.indexOptions?.genres ?? []) genres.set(genreKey(genre), genre);
    const categories = new Map(DEFAULT_CATEGORIES);
    const native = [...(this.indexOptions?.categories ?? [])].sort((a, b) => a[1].localeCompare(b[1]));
    for (const [id, label] of native) categories.set(String(id), label);
    const previousCategory = this.fields.kind.value;
    this.fields.kind.setOptions([...categories], !this.indexOptions);
    if (this.indexOptions && !categories.has(previousCategory)) {
      const parent = indexCategoryKind(Number(previousCategory));
      this.fields.kind.value = categories.has(parent) ? parent : '';
    }
    const years = new Set();
    for (let y = new Date().getFullYear(); y >= FIRST_RELEASE_YEAR; y--) years.add(String(y));
    for (const t of titles) {
      for (const genre of t.meta?.genres ?? []) if (!genres.has(genreKey(genre))) genres.set(genreKey(genre), genre);
      if (browseYear(t)) years.add(browseYear(t));
    }
    const genreOptions = [...genres].sort((a, b) => a[1].localeCompare(b[1]));
    this.fields.genre.setOptions([['', 'All genres'], ...genreOptions], true);
    this.fields.year.setOptions([['', 'All years'], ...[...years].sort((a, b) => b - a).map((y) => [y, y])], true);
    this.filterTitles(titles);
  }

  filterTitles(available = this.filterableTitles()) {
    const { kind, genre, year, sort } = this.fields;
    const active = !this.filters.hidden && Boolean(kind.value || genre.value || year.value || sort.value);
    this.hero.hidden = this.status.hidden = this.rowsEl.hidden = this.continueEl.hidden = this.watchingEl.hidden = active;
    this.filtered.hidden = this.reset.hidden = !active;
    if (!active) {
      clear(this.matches);
      this.matchCards.clear();
      return;
    }
    const category = Number(kind.value) || 0;
    const titles = available.filter((t) => (!this.api.browseCatalogue || t.torrents?.length || this.catalogue?.items.has(t.key)) &&
      matchesBrowseFilters(t, { kind: category ? '' : kind.value, category, year: year.value, genre: genre.value }));
    if (!sort.value) titles.sort((a, b) => (b.seeders ?? 0) - (a.seeders ?? 0));
    if (sort.value === 'name') titles.sort((a, b) => browseName(a).localeCompare(browseName(b)));
    if (sort.value === 'year') titles.sort((a, b) => Number(browseYear(b)) - Number(browseYear(a)));
    if (sort.value === 'rating') titles.sort((a, b) => (b.meta?.rating ?? -1) - (a.meta?.rating ?? -1));
    const c = this.catalogue;
    const count = titles.length ? `${titles.length} matching ${titles.length === 1 ? 'title' : 'titles'}` : '';
    const state = !this.hasIndexes ? 'Enable a search index in Settings to browse titles.' :
      c?.loading ? 'Searching the index…' : c?.error ?
        (this.api.platform === 'web' ? 'Browse charts are unavailable. Try Search or retry later.' : 'The index could not be reached.') :
      c?.partial ? 'Some results could not be checked.' :
      genre.value && this.fetchInfo === false && !this.indexOptions?.genres?.some((g) => genreKey(g) === genre.value)
        ? 'Turn on title information in Settings to check this genre.' : '';
    const summary = [count, state].filter(Boolean).join(' · ') || (c?.hasMore ? 'No matches on the pages checked so far.' : 'No titles match these filters.');
    if (this.matchCount.textContent !== summary) this.matchCount.textContent = summary;
    this.more.hidden = !c?.hasMore;
    this.more.setAttribute('aria-disabled', String(Boolean(c?.loading)));
    this.more.textContent = c?.loading ? 'Loading…' : c?.error || c?.retry ? 'Try again' : 'Load more';
    const focused = this.matches.contains(document.activeElement) ? document.activeElement : null;
    const next = new Map();
    titles.forEach((t, i) => {
      const card = this.matchCards.get(t.key) ?? posterCard(t, { onOpen: () => this.onOpenTitle(this.filterableTitles().find((item) => item.key === t.key) ?? t) });
      fillCard(card, t);
      next.set(t.key, card);
      if (this.matches.children[i] !== card) this.matches.insertBefore(card, this.matches.children[i] ?? null);
    });
    for (const card of [...this.matches.children]) if (next.get(card.dataset.key) !== card) card.remove();
    this.matchCards = next;
    if (focused && document.activeElement !== focused) (focused.isConnected ? focused : this.fields.kind.button).focus({ preventScroll: true });
  }

  /** Information arrived for a title: update its cards and the hero. */
  handleMeta({ key, meta }) {
    const t = this.titles.get(key);
    if (!t) return;
    t.meta = meta;
    for (const card of this.cards.get(key) ?? []) fillCard(card, t);
    const match = this.matchCards.get(key);
    if (match) fillCard(match, t);
    if (this.view?.hero?.key === key) this.renderHero(t);
    this.#scheduleFilterUpdate();
  }

  #scheduleFilterUpdate() {
    // Several metadata replies can arrive before the next paint. Recompute the shelf once.
    if (this.filterFrame === null) {
      this.filterFrame = requestAnimationFrame(() => {
        this.filterFrame = null;
        this.updateFilters();
      });
    }
  }

  /** One card per edition, with metadata from both schedule and ranked rows. */
  filterableTitles() {
    const byIdentity = new Map();
    const titles = new Map(this.titles);
    for (const [key, item] of this.catalogue?.items ?? []) {
      titles.set(key, titles.has(key) ? mergeBrowseTitles(titles.get(key), item) : item);
    }
    for (const title of titles.values()) {
      const id = title.kind === 'tv' ? titleSeriesId(title) : null;
      const key = id ? `tvmaze:${id}` : title.key;
      const previous = byIdentity.get(key);
      if (!previous) {
        byIdentity.set(key, title);
        continue;
      }
      const [primary, secondary] = !previous.torrents?.length && title.torrents?.length
        ? [title, previous] : [previous, title];
      const meta = { ...secondary.meta, ...primary.meta,
        year: primary.meta?.year ?? secondary.meta?.year,
        rating: primary.meta?.rating ?? secondary.meta?.rating,
        genres: [...new Set([...(primary.meta?.genres ?? []), ...(secondary.meta?.genres ?? [])])],
      };
      byIdentity.set(key, { ...mergeBrowseTitles(primary, secondary), meta });
    }
    return [...byIdentity.values()];
  }

  /** Every torrent of every title on the page (other copies to switch to). */
  knownTorrents() {
    return this.allTitles().flatMap((t) => t.torrents ?? []);
  }

  /** Every title on the page (a title page's "More like this"). */
  allTitles() {
    return this.catalogue ? this.filterableTitles() : [...this.titles.values()];
  }

  /**
   * The hero's best torrent is fetched before Play is pressed once Browse has been on screen a
   * moment (not on every flick past), as search does for its best pick, and off with the same
   * setting.
   */
  scheduleHeroPreload(t) {
    clearTimeout(this.heroTimer);
    if (t.kind === 'tv') return;
    this.heroTimer = setTimeout(() => {
      const best = (this.titles.get(t.key) ?? t).best;
      if (!this.hero.hidden && this.root.offsetParent !== null && this.view?.hero?.key === t.key && best?.link) {
        this.api.preloadBest({ link: best.link, infoHash: best.infoHash ?? null }).catch(() => {});
      }
    }, HERO_PRELOAD_DELAY_MS);
  }

  /** In a browser tab that can play only some titles: why, and the app that plays the rest. */
  renderLimited(limited) {
    if (!limited) return clear(this.limitedEl);
    replace(
      this.limitedEl,
      h(
        'section.browse-limited',
        { 'aria-label': 'What this browser can play' },
        h('p', null, limitedText(limited)),
        h(
          'div.browse-limited-actions',
          null,
          h('a.btn.primary.small', { href: appLink(), title: 'Opens Torflix on this computer' }, 'Open the Torflix app'),
          h('a.btn.secondary.small', { href: APP_URL, target: '_blank', rel: 'noopener' }, 'Get the app'),
        ),
      ),
    );
  }

  renderAll() {
    const v = this.view;
    clear(this.status);
    this.renderLimited(v.limited ?? null);
    this.cards.clear();
    if (v.disabled) {
      clear(this.hero);
      return replace(this.rowsEl, h('p.empty', { style: { padding: '2rem' } }, 'Browse is off. Turn it on in Settings → Browse.'));
    }
    if (v.rows.length === 0) {
      clear(this.hero);
      if (!this.hasIndexes) return replace(this.rowsEl, h('p.empty', null, 'Enable a search index in Settings to browse titles.'));
      const empty = v.error ? `Nothing to show: ${v.error}` : v.limited
        ? 'Nothing on Browse can play in this browser right now.' : v.audioLanguage && v.fetchedAt
        ? 'No titles have copies labelled with your preferred audio language. Change it in Settings → Search.'
        : 'Nothing to show yet.';
      // A way to ask again (the remote has no other): the main process also retries by itself.
      return replace(
        this.rowsEl,
        h('p.empty', { style: { padding: '2rem 2rem 1rem' } }, empty),
        h('div', { style: { padding: '0 2rem' } }, h('button.btn', { type: 'button', dataset: { key: 'browse-retry' }, onclick: () => this.load({ refresh: true }) }, 'Try again')),
      );
    }
    if (v.hero) {
      this.renderHero(this.titles.get(v.hero.key) ?? v.hero);
      this.scheduleHeroPreload(v.hero);
    } else clear(this.hero);
    replace(
      this.rowsEl,
      v.rows.map((row) => this.renderRow(row)),
      h(
        'p.browse-foot',
        null,
        `Rankings come from seeders on the public index${v.fetchedAt ? `, read ${timeAgo(v.fetchedAt)}` : ''}. Posters and information from Wikipedia, Wikidata and TVmaze. `,
        h('button.linkish', { type: 'button', onclick: () => this.load({ refresh: true }) }, 'Refresh'),
        v.error ? h('span.error', null, ` · ${v.error}`) : null,
      ),
    );
  }

  renderHero(t) {
    const series = t.kind === 'tv';
    const openTitle = () => this.onOpenTitle(this.titles.get(t.key) ?? t);
    const focusedKey = this.hero.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    const primary = series
      ? h('button.btn.primary', { type: 'button', dataset: { key: 'hero-episodes', autofocus: '' }, onclick: openTitle }, 'Choose episode')
      : t.best && h('button.btn.primary', { type: 'button', dataset: { key: 'hero-play', autofocus: '' }, onclick: () => this.onPlay(t.best, t) }, icon(ICONS.play, { size: 16, cls: 'fill' }), 'Play');
    this.heroArt.set(t.meta);
    replace(
      this.hero,
      this.heroArt.element,
      h('div.hero-shade'),
      h(
        'div.hero-body',
        null,
        h('p.eyebrow', null, t.kind === 'tv' ? 'Top series on the swarm' : 'Top film on the swarm'),
        h('h1', null, t.meta?.title ?? t.title),
        h('p.hero-meta', null, metaLine(t)),
        t.meta?.overview ? h('p.hero-overview', null, t.meta.overview) : null,
        h(
          'div.hero-actions',
          null,
          primary,
          !series ? h('button.btn', { type: 'button', dataset: { key: 'hero-info' }, onclick: openTitle }, icon(ICONS.info, { size: 16 }), 'More info') : null,
      h('button.btn.secondary', { type: 'button', dataset: { key: 'hero-search' }, onclick: () => this.onSearch(searchQuery(t), t.kind) }, 'Search'),
        ),
      ),
    );
    if (focusedKey) this.hero.querySelector(`[data-key="${focusedKey}"]`)?.focus({ preventScroll: true });
  }

  renderRow(row) {
    // The two top rows rank their first ten, as a streaming service's "Top 10" does.
    const ranked = row.id === 'top-films' || row.id === 'top-series';
    const list = h(
      'ul.poster-row',
      { role: 'list', dataset: { row: row.id } },
      row.items.map((t, i) => {
        const card = this.renderCard(this.titles.get(t.key) ?? t);
        if (ranked && i < TOP_RANKS) rankCard(card, i + 1);
        return card;
      }),
    );
    const scroll = (dir) => list.scrollBy({ left: dir * list.clientWidth * SCROLL_STEP, behavior: prefersReducedMotion() ? 'instant' : 'smooth' });
    return h(
      'section.browse-row',
      { 'aria-label': row.title },
      h('h2', null, row.title, h('span.count', null, ` ${row.items.length}`)),
      h(
        'div.row-scroller',
        null,
        h('button.scroll-btn.left', { type: 'button', 'aria-label': 'Scroll left', onclick: () => scroll(-1) }, icon(ICONS.chevronLeft, { size: 22 })),
        list,
        h('button.scroll-btn.right', { type: 'button', 'aria-label': 'Scroll right', onclick: () => scroll(1) }, icon(ICONS.chevronRight, { size: 22 })),
      ),
    );
  }

  renderCard(t) {
    const card = posterCard(t, { onOpen: () => this.onOpenTitle(this.titles.get(t.key) ?? t) });
    if (!this.cards.has(t.key)) this.cards.set(t.key, []);
    this.cards.get(t.key).push(card);
    return card;
  }
}

function metaLine(t) {
  const bits = [];
  if (t.year) bits.push(String(t.year));
  bits.push(t.kind === 'tv' ? 'Series' : 'Film');
  if (t.meta?.rating) bits.push(`★ ${t.meta.rating.toFixed(1)}`);
  if (t.meta?.genres?.length) bits.push(t.meta.genres.slice(0, 3).join(', '));
  if (t.seeders !== null && t.seeders !== undefined) bits.push(`${t.seeders} seeders`);
  if (t.best?.quality?.label) {
    const state = t.kind === 'movie' ? recentPlayback(t.best.infoHash) : null;
    bits.push(t.best.quality.label, state === 'started' ? 'Video started on this device' :
      state === 'failed' ? 'Recent playback problem' : 'Format from release name');
  }
  return bits.join(' · ');
}

/** What to search the index for to find a title's copies. */
export function searchQuery(t) {
  return t.kind === 'movie' && t.year ? `${t.title} ${t.year}` : t.title;
}

function timeAgo(ms) {
  const mins = Math.round((Date.now() - ms) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  return `${Math.round(mins / 60)} h ago`;
}
