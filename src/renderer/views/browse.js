// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The Browse page: a hero and rows of posters, the way a streaming service opens. The rows
// are what performs best on the swarm (the most seeded films and series on the public index,
// grouped by title) plus what is streaming and airing today; posters and information fill in
// as they arrive. A card opens the title's own page (title.js).

import { h, icon, ICONS, replace, clear, prefersReducedMotion } from '../lib/dom.js';
import { posterCard, fillCard, rankCard } from './poster-card.js';
import { seriesKey, titleKey } from '../../shared/release.js';
import { watchedRelease } from '../../shared/copies.js';
import { editionMeta, titleSeriesId, tvmazeIdOf } from '../../shared/meta/tvmaze.js';
import { formatTime } from '../../shared/format.js';

/** How long Browse is on screen before its hero's best torrent is preloaded. */
const HERO_PRELOAD_DELAY_MS = 3000;
/** Cards of a top row shown with their rank. */
const TOP_RANKS = 10;
/** Titles in the Continue watching row, most recently watched first. */
const CONTINUE_COUNT = 12;
/** Watched less than this, or this near the end, a video is not worth continuing (the library's rule). */
const CONTINUE_MARGIN_SECS = 10;

/**
 * What the library says is worth continuing, one card per title: the film, or the series at
 * its last episode, with how far it got.
 */
export function continueWatching(items) {
  const out = [];
  const seen = new Set();
  for (const it of items) {
    if (it.completed || !(it.positionSecs >= CONTINUE_MARGIN_SECS)) continue;
    if (it.durationSecs && it.positionSecs > it.durationSecs - CONTINUE_MARGIN_SECS) continue;
    const p = watchedRelease(it);
    if (!p || !titleKey(p.title)) continue;
    const kind = p.kind === 'tv' ? 'tv' : 'movie';
    const key = kind === 'tv' ? p.seriesKey ?? seriesKey(p.title, p.year) : `movie:${titleKey(p.title)}:${p.year ?? ''}`;
    const tvmazeId = kind === 'tv' ? tvmazeIdOf(p) : null;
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
      ...(tvmazeId ? { tvmazeId } : {}),
      seeders: null,
      meta: null,
      release: it.torrentName ?? it.title,
      progress: it.durationSecs ? Math.min(1, it.positionSecs / it.durationSecs) : null,
      note: [kind === 'tv' && season !== null && episode !== null ? `S${season} E${episode}` : null, left !== null ? `${formatTime(left)} left` : `at ${formatTime(it.positionSecs)}`].filter(Boolean).join(' · '),
    });
    if (out.length >= CONTINUE_COUNT) break;
  }
  return out;
}

const SCROLL_STEP = 0.8;
const browseYear = (title) => String(title.meta?.year || title.year || '');
const browseName = (title) => title.meta?.title || title.title;

function setOptions(select, options) {
  // A refresh may briefly omit a selected year or genre while metadata is loading.
  const value = select.value;
  if (value && !options.some(([key]) => key === value)) {
    const previous = [...select.children].find((option) => option.value === value);
    if (previous) options.push([value, previous.label || value]);
  }
  const signature = JSON.stringify(options);
  if (select.dataset.options === signature) return;
  replace(select, options.map(([key, label]) => h('option', { value: key }, label)));
  select.value = options.some(([key]) => key === value) ? value : options[0][0];
  select.dataset.options = signature;
}


export class BrowseView {
  constructor(root, { api, onPlay, onOpenTitle, onSearch, onError }) {
    this.root = root;
    this.api = api;
    this.onPlay = onPlay;
    this.onOpenTitle = onOpenTitle;
    this.onSearch = onSearch;
    this.onError = onError;
    this.view = null;
    this.enabled = true;
    this.visible = false;
    this.loadRequest = 0;
    this.loading = false;
    this.cards = new Map();
    this.matchCards = new Map();
    this.titles = new Map();
    this.filterFrame = null;
    this.render();
  }

  render() {
    this.hero = h('section.hero');
    this.rowsEl = h('div.rows');
    this.status = h('p.browse-status', { 'aria-live': 'polite' });
    this.continueEl = h('div.rows.continue-rows');
    this.fields = {};
    const field = (key, label, options) => {
      const select = h('select', { dataset: { key: 'browse-' + key }, onchange: () => this.filterTitles() });
      this.fields[key] = select;
      setOptions(select, options);
      return h('label', null, label, select);
    };
    this.reset = h('button.btn.small', { type: 'button', hidden: true, onclick: () => {
      for (const select of Object.values(this.fields)) select.value = '';
      this.fields.kind.focus();
      this.filterTitles();
    } }, 'Clear filters');
    this.filters = h('div.browse-filters', { role: 'group', 'aria-label': 'Filter and sort Browse titles', hidden: true },
      field('kind', 'Type', [['', 'All titles'], ['movie', 'Films'], ['tv', 'Series']]),
      field('genre', 'Genre', [['', 'All genres']]),
      field('year', 'Release year', [['', 'All years']]),
      field('sort', 'Sort by', [['', 'Featured'], ['year', 'Newest first'], ['rating', 'Highest rated'], ['name', 'Title A–Z']]),
      this.reset);
    this.matches = h('ul.browse-grid', { role: 'list', dataset: { row: 'filtered' } });
    this.matchCount = h('p', { role: 'status' });
    this.filtered = h('section.browse-matches', { hidden: true, 'aria-label': 'Filtered titles' }, this.matchCount, this.matches);
    replace(this.root, h('div.browse', null, this.hero, this.status, this.filters, this.filtered, this.continueEl, this.rowsEl));
  }

  /** The page is on screen: load it (once) and let the main process fill in information. */
  show() {
    this.visible = true;
    this.api.browseVisible(true).catch(() => {});
    if (!this.view && !this.loading) this.load();
    this.loadContinue();
  }

  /** The Continue watching row, from the library: what was stopped partway, newest first. */
  async loadContinue() {
    if (!this.enabled) return;
    const list = continueWatching(await this.api.libraryItems().catch(() => []));
    if (!this.enabled) return;
    const signature = list.map((t) => `${t.key}|${t.tvmazeId ?? ''}|${t.note}`).join(',');
    // Redrawn only when it changed, and never under the remote's focus.
    if (signature === this.continueSignature || this.continueEl.contains(document.activeElement)) return;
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
    this.api.browseVisible(false).catch(() => {});
  }

  setEnabled(enabled) {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    this.loadRequest++;
    this.loading = false;
    clearTimeout(this.heroTimer);
    if (!enabled) {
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
    if (!this.enabled && !view.disabled) return;
    if (this.filterFrame !== null) {
      cancelAnimationFrame(this.filterFrame);
      this.filterFrame = null;
    }
    this.view = view;
    this.titles.clear();
    for (const row of view.rows) for (const t of row.items) {
      const previous = this.titles.get(t.key);
      if (!previous) this.titles.set(t.key, t);
      else {
        const torrents = [...(previous.torrents ?? [])];
        const keys = new Set(torrents.map((copy) => copy.infoHash ?? copy.link));
        for (const copy of t.torrents ?? []) {
          const key = copy.infoHash ?? copy.link;
          if (!keys.has(key)) { keys.add(key); torrents.push(copy); }
        }
        this.titles.set(t.key, { ...t, ...previous, meta: previous.meta ?? t.meta, torrents });
      }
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
    const titles = this.allTitles();
    this.filters.hidden = !titles.length || this.view.disabled;
    const genres = new Map();
    const years = new Set();
    for (const t of titles) {
      for (const genre of t.meta?.genres ?? []) genres.set(genre.toLowerCase(), genre);
      if (browseYear(t)) years.add(browseYear(t));
    }
    const genreOptions = [...genres].sort((a, b) => a[1].localeCompare(b[1]));
    setOptions(this.fields.genre, [['', 'All genres'], ...genreOptions]);
    setOptions(this.fields.year, [['', 'All years'], ...[...years].sort((a, b) => b - a).map((y) => [y, y])]);
    this.filterTitles();
  }

  filterTitles() {
    const { kind, genre, year, sort } = this.fields;
    const active = !this.filters.hidden && Boolean(kind.value || genre.value || year.value || sort.value);
    this.hero.hidden = this.rowsEl.hidden = this.continueEl.hidden = active;
    this.filtered.hidden = this.reset.hidden = !active;
    if (!active) {
      clear(this.matches);
      this.matchCards.clear();
      return;
    }
    const byIdentity = new Map();
    for (const t of this.titles.values()) {
      const id = t.kind === 'tv' ? titleSeriesId(t) : null;
      const key = id ? `tvmaze:${id}` : t.key;
      const previous = byIdentity.get(key);
      if (!previous || (!previous.torrents?.length && t.torrents?.length)) byIdentity.set(key, t);
    }
    const titles = [...byIdentity.values()].filter((t) =>
      (!kind.value || t.kind === kind.value) && (!year.value || browseYear(t) === year.value) &&
      (!genre.value || t.meta?.genres?.some((g) => g.toLowerCase() === genre.value)));
    if (sort.value === 'name') titles.sort((a, b) => browseName(a).localeCompare(browseName(b)));
    if (sort.value === 'year') titles.sort((a, b) => Number(browseYear(b)) - Number(browseYear(a)));
    if (sort.value === 'rating') titles.sort((a, b) => (b.meta?.rating ?? -1) - (a.meta?.rating ?? -1));
    const summary = titles.length ? `${titles.length} matching ${titles.length === 1 ? 'title' : 'titles'}` : 'No titles match these filters.';
    if (this.matchCount.textContent !== summary) this.matchCount.textContent = summary;
    const focused = this.matches.contains(document.activeElement) ? document.activeElement : null;
    const next = new Map();
    titles.forEach((t, i) => {
      const card = this.matchCards.get(t.key) ?? posterCard(t, { onOpen: () => this.onOpenTitle(this.titles.get(t.key) ?? t) });
      next.set(t.key, card);
      if (this.matches.children[i] !== card) this.matches.insertBefore(card, this.matches.children[i] ?? null);
    });
    for (const card of [...this.matches.children]) if (next.get(card.dataset.key) !== card) card.remove();
    this.matchCards = next;
    if (focused && document.activeElement !== focused) (focused.isConnected ? focused : this.fields.kind).focus({ preventScroll: true });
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
    // Several metadata replies can arrive before the next paint. Recompute the shelf once.
    if (this.filterFrame === null) {
      this.filterFrame = requestAnimationFrame(() => {
        this.filterFrame = null;
        this.updateFilters();
      });
    }
  }

  /** Every torrent of every title on the page (other copies to switch to). */
  knownTorrents() {
    return [...this.titles.values()].flatMap((t) => t.torrents ?? []);
  }

  /** Every title on the page (a title page's "More like this"). */
  allTitles() {
    return [...this.titles.values()];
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

  renderAll() {
    const v = this.view;
    clear(this.status);
    this.cards.clear();
    if (v.disabled) {
      clear(this.hero);
      return replace(this.rowsEl, h('p.empty', { style: { padding: '2rem' } }, 'Browse is off. Turn it on in Settings → Browse.'));
    }
    if (v.rows.length === 0) {
      clear(this.hero);
      // A way to ask again (the remote has no other): the main process also retries by itself.
      return replace(
        this.rowsEl,
        h('p.empty', { style: { padding: '2rem 2rem 1rem' } }, v.error ? `Nothing to show: ${v.error}` : 'Nothing to show yet.'),
        h('div', { style: { padding: '0 2rem' } }, h('button.btn', { type: 'button', dataset: { key: 'browse-retry', autofocus: '' }, onclick: () => this.load({ refresh: true }) }, 'Try again')),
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
    const image = t.meta?.backdrop ?? t.meta?.image ?? t.meta?.poster ?? null;
    const focusedKey = this.hero.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    const primary = series
      ? h('button.btn.primary', { type: 'button', dataset: { key: 'hero-episodes', autofocus: '' }, onclick: openTitle }, 'Choose episode')
      : t.best && h('button.btn.primary', { type: 'button', dataset: { key: 'hero-play', autofocus: '' }, onclick: () => this.onPlay(t.best, t) }, icon(ICONS.play, { size: 16, cls: 'fill' }), 'Play');
    const back = h('div.hero-back');
    if (image) back.style.backgroundImage = `url("${image.replace(/["\\]/g, '')}")`;
    replace(
      this.hero,
      back,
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
          h('button.btn.secondary', { type: 'button', dataset: { key: 'hero-search' }, onclick: () => this.onSearch(searchQuery(t)) }, 'Search'),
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
  if (t.best?.quality?.label) bits.push(t.best.quality.label);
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
