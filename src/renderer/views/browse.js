// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The Browse page: a hero and rows of posters, the way a streaming service opens. The rows
// are what performs best on the swarm (the most seeded films and series on the public index,
// grouped by title) plus what is streaming and airing today; posters and information fill in
// as they arrive. A card opens the title's own page (title.js).

import { h, icon, ICONS, replace, clear } from '../lib/dom.js';
import { BannerArt } from '../lib/banner-art.js';
import { posterCard, fillCard, rankCard } from './poster-card.js';
import { parseRelease, seriesKey, titleKey } from '../../shared/release.js';
import { watchedRelease } from '../../shared/copies.js';
import { editionMeta, tvmazeIdOf } from '../../shared/meta/tvmaze.js';
import { formatTime } from '../../shared/format.js';
import { fileKey, resumePosition } from '../../shared/watch.js';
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
    this.loading = false;
    this.cards = new Map();
    this.titles = new Map();
    this.render();
  }

  render() {
    this.hero = h('section.hero');
    this.rowsEl = h('div.rows');
    this.status = h('p.browse-status', { 'aria-live': 'polite' });
    this.limitedEl = h('div.browse-limited-wrap');
    this.continueEl = h('div.rows.continue-rows');
    this.watchingEl = h('div.rows.continue-rows');
    replace(this.root, h('div.browse', null, this.hero, this.status, this.limitedEl, this.continueEl, this.watchingEl, this.rowsEl));
  }

  /** The page is on screen: load it (once) and let the main process fill in information. */
  show() {
    this.heroArt.refresh();
    this.api.browseVisible(true).catch(() => {});
    if (!this.view && !this.loading) this.load();
    this.loadContinue();
    this.loadWatching();
  }

  /**
   * The "What people are watching" row: what members of the community played today and
   * yesterday, then the newest posts. Members see it; someone with no account is shown where
   * to make one, and nothing is asked of the community's service for them.
   */
  async loadWatching() {
    if (this.watchingEl.contains(document.activeElement)) return;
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
    const list = continueWatching(await this.api.libraryItems().catch(() => []));
    const signature = list.map((t) => `${t.key}|${t.note}`).join(',');
    // Redrawn only when it changed, and never under the remote's focus.
    if (signature === this.continueSignature || this.continueEl.contains(document.activeElement)) return;
    this.continueSignature = signature;
    if (list.length === 0) return clear(this.continueEl);
    const cards = list.map((t) => {
      const known = this.titles.get(t.key)?.meta ?? null;
      const card = posterCard(t, { onOpen: () => this.onOpenTitle({ ...this.titles.get(t.key), ...t, meta: t.meta ?? known }) });
      const fill = (meta) => {
        if (meta) t.meta = meta;
        fillCard(card, t);
        card.querySelector('.card-sub').textContent = t.note;
        if (t.progress !== null) card.querySelector('.poster').append(h('span.card-progress', null, h('span', { style: { width: `${Math.round(t.progress * 100)}%` } })));
      };
      fill(known);
      if (!known) this.api.lookupRelease(t.release).then((meta) => meta && fill(meta), () => {});
      return card;
    });
    replace(this.continueEl, h('section.browse-row', { 'aria-label': 'Continue watching' }, h('h2', null, 'Continue watching'), h('div.row-scroller', null, h('ul.poster-row', { role: 'list', dataset: { row: 'continue' } }, cards))));
  }

  hide() {
    this.api.browseVisible(false).catch(() => {});
  }

  async load({ refresh = false } = {}) {
    if (refresh) this.heroArt.retry();
    this.loading = true;
    if (!this.view || refresh) replace(this.status, h('span.pending', null, h('span.pulse'), 'Reading the swarm for the best-seeded films and series…'));
    try {
      const view = await this.api.browseRows({ refresh });
      this.setRows(view);
    } catch (err) {
      replace(this.status, h('span.error', null, err.message));
      this.onError(err);
    } finally {
      this.loading = false;
    }
  }

  setRows(view) {
    this.view = view;
    this.titles.clear();
    for (const row of view.rows) for (const t of row.items) this.titles.set(t.key, t);
    if (view.hero) this.titles.set(view.hero.key, view.hero);
    this.renderAll();
  }

  /** Information arrived for a title: update its cards and the hero. */
  handleMeta({ key, meta }) {
    const t = this.titles.get(key);
    if (!t) return;
    t.meta = meta;
    for (const card of this.cards.get(key) ?? []) fillCard(card, t);
    if (this.view?.hero?.key === key) this.renderHero(t);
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
    this.heroTimer = setTimeout(() => {
      const best = (this.titles.get(t.key) ?? t).best;
      if (this.root.offsetParent !== null && this.view?.hero?.key === t.key && best?.link) {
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
      // A way to ask again (the remote has no other): the main process also retries by itself.
      return replace(
        this.rowsEl,
        h('p.empty', { style: { padding: '2rem 2rem 1rem' } }, v.error ? `Nothing to show: ${v.error}` : v.limited ? 'Nothing on Browse can play in this browser right now.' : 'Nothing to show yet.'),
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
          t.best ? h('button.btn.primary', { type: 'button', dataset: { key: 'hero-play' }, onclick: () => this.onPlay(t.best, t) }, icon(ICONS.play, { size: 16, cls: 'fill' }), 'Play') : null,
          h('button.btn', { type: 'button', dataset: { key: 'hero-info' }, onclick: () => this.onOpenTitle(this.titles.get(t.key) ?? t) }, icon(ICONS.info, { size: 16 }), 'More info'),
          h('button.btn.secondary', { type: 'button', dataset: { key: 'hero-search' }, onclick: () => this.onSearch(searchQuery(t)) }, 'Search'),
        ),
      ),
    );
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
    const scroll = (dir) => list.scrollBy({ left: dir * list.clientWidth * SCROLL_STEP, behavior: 'smooth' });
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
