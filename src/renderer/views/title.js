// SPDX-License-Identifier: MIT OR Apache-2.0
//
// A title's own page: a film or a series, opened from a Browse card, a search result or another
// title. It shows what is known at once and fills in as more arrives (the information, every
// copy the swarm has, for a series its seasons and episodes), offers Resume and Play from start
// when it was watched before, and gets its first choice ready to play as it opens, so Play
// starts at once. Below: the films before and after it, and more like it on the swarm.
//
// It is drawn once per title and then filled in place: on a TV, a control redrawn under the
// remote's focus would leave it on nothing (see lib/tv.js).

import { h, icon, ICONS, replace } from '../lib/dom.js';
import { toast } from '../lib/toast.js';
import { parseRelease, titleKey } from '../../shared/release.js';
import { formatTime, plural } from '../../shared/format.js';
import { pickable } from '../../shared/quality.js';
import { airedEpisodes, episodeLabel } from '../../shared/episodes.js';
import { editionMeta, titleSeriesId, tvmazeIdOf } from '../../shared/meta/tvmaze.js';
import { posterCard, fillCard, torrentLine, hueOf } from './poster-card.js';
import { torrentSpec } from '../lib/queue.js';
import { titleActions } from '../lib/title-actions.js';
import { searchQuery } from './browse.js';

const LIKE_COUNT = 12;
const SUMMARY_CHARS = 160;
const seasonLabel = (season) => season === 'all' ? 'Whole series' : season === 0 ? 'Specials' : `Season ${season}`;

function releaseScope(torrent) {
  if (Number.isInteger(torrent.episode)) return { scope: 'episode', label: episodeLabel(torrent.season, torrent.episode) };
  const name = (torrent.title ?? '').replace(/[._]/g, ' ');
  if (/\b(?:complete|entire|full) series\b|\b(?:series complete|all seasons)\b/i.test(name)) return { scope: 'series', label: 'Complete series' };
  if (/\b(?:s|seasons?\s*)\d+\s*[-–]\s*(?:s(?:eason)?\s*)?\d+\b/i.test(name)) return { scope: 'series', label: 'Multi-season pack' };
  if (Number.isInteger(torrent.season)) return { scope: 'season', label: `${seasonLabel(torrent.season)} pack` };
  return { scope: 'unknown', label: 'Check file list' };
}

function seasonArtwork(number, poster, fallback) {
  const frame = h('span.season-art', { 'aria-hidden': 'true' }, h('span', null, number === 'all' ? 'TV' : String(number)));
  if (!poster && !fallback) return frame;
  let usingFallback = !poster || poster === fallback;
  const img = h('img', { src: poster || fallback, alt: '', loading: 'lazy', decoding: 'async',
    onerror: () => {
      if (!usingFallback && fallback) { usingFallback = true; img.src = fallback; }
      else img.remove();
    } });
  frame.append(img);
  return frame;
}

/** Genres compared across sources ("Science-Fiction", "Science fiction"). */
const genreKey = (g) => String(g ?? '').toLowerCase().replace(/[^a-z]/g, '');

function setPageInfo(page, info) {
  const accepted = editionMeta(page.req, info);
  if (!accepted) return false;
  page.info = accepted;
  const id = tvmazeIdOf(accepted);
  if (page.req?.kind !== 'tv' || !id || tvmazeIdOf(page.req)) return false;
  page.req.tvmazeId = id;
  return true;
}

function seriesEpisode(req, season, episode) {
  const tvmazeId = tvmazeIdOf(req);
  return { series: req.title, seriesKey: req.key, season, episode,
    ...(Number.isInteger(req.year) ? { year: req.year } : {}), ...(tvmazeId ? { tvmazeId } : {}) };
}

export class TitleView {
  constructor(root, { api, onBack, onPlay, onChooseFile, onDownload, onSearch, onOpenTitle, browseTitles, prebufferTitles = () => false, onError, onDiscussion = () => {} }) {
    this.onDiscussion = onDiscussion;
    this.root = root;
    this.api = api;
    this.onBack = onBack;
    this.onPlay = onPlay;
    this.onChooseFile = onChooseFile;
    this.onDownload = onDownload;
    this.onSearch = onSearch;
    this.onOpenTitle = onOpenTitle;
    this.browseTitles = browseTitles;
    this.prebufferTitles = prebufferTitles;
    this.onError = onError;
    /** The title on the page, with what is known of it (see `show`). */
    this.page = null;
    this.gen = 0;
    this.visit = 0;
    this.playRequest = 0;
  }

  /**
   * Shows a title. `entry` is its place in the history (`{ key, kind, title, year, qid? }`);
   * `seed` is what the page that opened it knew (a Browse title, a search result as a title).
   */
  async show(entry, seed = null) {
    this.visit += 1;
    const tvmazeId = entry.kind === 'tv' ? tvmazeIdOf(entry) ?? titleSeriesId(seed) : null;
    const previous = this.page?.req;
    if (this.page?.entryKey === entry.key && previous && previous.resumeFile === entry.resumeFile &&
        previous.resumeEpisode?.season === entry.resumeEpisode?.season && previous.resumeEpisode?.episode === entry.resumeEpisode?.episode &&
        (!tvmazeId || tvmazeId === tvmazeIdOf(previous))) {
      this.page.visible = true;
      this.#refresh();
      return;
    }
    const gen = ++this.gen;
    let req = entry.qid ? null : { key: entry.key, kind: entry.kind === 'tv' ? 'tv' : 'movie', title: entry.title,
      year: entry.year ?? null, season: entry.season ?? null, resumeFile: entry.resumeFile,
      resumeEpisode: entry.resumeEpisode,
      ...(tvmazeId ? { tvmazeId } : {}) };
    const p = {
      entryKey: entry.key,
      visible: true,
      req,
      seed,
      info: editionMeta(req, seed?.meta),
      episodes: [],
      torrents: [...(seed?.torrents ?? [])],
      best: seed?.best ?? null,
      seeders: seed?.seeders ?? null,
      progress: null,
      season: null,
      seasonsAsked: new Set(),
      episodeRows: new Map(),
      copyRows: new Map(),
      copySort: 'seeds',
      copyScope: 'all',
      seriesPanel: 'episodes',
      progressDone: false,
      progressRequest: 0,
      infoDone: false,
      resolved: new Map(),
      actions: null,
      warmed: null,
      copiesLoading: null,
      copiesFailed: false,
      seasonDownloadPending: null,
      els: null,
    };
    this.page = p;
    this.#skeleton(p, entry);
    if (!req) {
      // A related film, known by its Wikidata item: its title and year come first.
      const info = await this.api.titleById(entry.qid).catch(() => null);
      if (gen !== this.gen) return;
      if (!info) {
        p.els.overview.textContent = 'No information found for this title.';
        return;
      }
      req = { key: `movie:${titleKey(info.title)}:${info.year ?? ''}`, kind: 'movie', title: info.title, year: info.year };
      p.req = req;
      p.info = info;
    }
    this.#fillHead();
    this.#fillActions();
    this.#fillEpisodes();
    const progressRequest = ++p.progressRequest;
    this.api
      .titlePage(req)
      .then((page) => {
        if (gen !== this.gen) return;
        if (p.progressRequest === progressRequest) p.progress = page.progress;
        if (!p.info) setPageInfo(p, page.info);
        p.seeders ??= page.seeders;
        this.#mergeTorrents(page.torrents);
        this.#fillHead();
        this.#fillActions();
        this.#fillCopies();
      })
      .catch((err) => {
        if (gen === this.gen && p.visible && p.progressRequest === progressRequest) this.onError(err);
      })
      .finally(() => {
        if (gen !== this.gen || p.progressRequest !== progressRequest) return;
        p.progressDone = true;
        this.#fillActions();
        this.#fillEpisodes();
      });
    this.api
      .titleInfo(req)
      .then(({ info, episodes }) => {
        if (gen !== this.gen) return;
        const learnedEdition = setPageInfo(p, info);
        p.episodes = Array.isArray(episodes) ? episodes : [];
        p.infoDone = true;
        if (learnedEdition) this.#checkEditionProgress();
        this.#fillHead();
        this.#fillActions();
        this.#fillEpisodes();
        this.#fillRelated();
        this.#fillLike();
        if (!p.info) p.els.overview.textContent = 'No information found for this title.';
      })
      .catch(() => {
        if (gen !== this.gen) return;
        p.infoDone = true;
        this.#fillActions();
        this.#fillEpisodes();
        if (!p.info) p.els.overview.textContent = 'Information could not be fetched just now.';
      });
    p.copiesLoading = this.api
      .titleCopies(req)
      .then(({ torrents }) => {
        if (gen !== this.gen) return;
        this.#mergeTorrents(torrents);
        this.#fillActions();
        this.#fillCopies();
        this.#fillEpisodes();
      })
      .catch(() => { p.copiesFailed = true; })
      .finally(() => {
        if (gen !== this.gen) return;
        p.copiesLoading = null;
        this.#fillActions();
        this.#fillCopies();
      });
    this.#fillLike();
  }

  invalidate() {
    const key = this.page?.req?.key;
    if (key) this.api.coolDownTitle(key).catch(() => {});
    this.gen++;
    this.visit++;
    this.page = null;
  }

  /** Leaving the page: its warm-up stops, unless the viewer is going to play it. */
  hide(dest) {
    const p = this.page;
    this.visit += 1;
    if (!p) return;
    p.visible = false;
    if (!p.req || dest === 'player') return;
    p.warmed = null;
    this.api.coolDownTitle(p.req.key).catch(() => {});
  }

  /** Information Browse found for a title: the page shows it if it had none. */
  handleMeta({ key, meta }) {
    const p = this.page;
    if (!p?.req || p.req.key !== key || p.info) return;
    const learnedEdition = setPageInfo(p, meta);
    this.#fillHead();
    if (learnedEdition) {
      this.#checkEditionProgress();
      this.#fillActions();
      this.#fillEpisodes();
    }
  }

  /** Every copy on the page (other copies to switch to when one sends nothing). */
  knownTorrents() {
    return this.page?.torrents ?? [];
  }

  /** How getting the first choice ready goes (the preloader's status). */
  setPreload(status) {
    const p = this.page;
    if (!p?.visible) return;
    if (!status || status.owner !== p.req?.key) {
      p.els.warm.textContent = '';
      return;
    }
    const peers = status.peers ? ` · ${plural(status.peers, 'peer')}` : '';
    p.els.warm.textContent =
      status.phase === 'ready' ? 'Ready to play.' : status.phase === 'buffering' ? `Getting ready to play… ${Math.round(status.progress * 100)}%${peers}` : status.phase === 'resolving' ? 'Getting ready to play…' : '';
  }

  // ----- drawing -----

  #skeleton(p, entry) {
    const e = {};
    p.els = e;
    e.backdrop = h('div.title-backdrop');
    e.poster = h('div.title-poster');
    e.eyebrow = h('p.eyebrow');
    e.name = h('h1.title-name', null, entry.title ?? '');
    e.chips = h('p.chips');
    e.genres = h('p.chips.genres');
    e.overview = h('p.title-overview', null, 'Looking it up…');
    e.people = h('p.title-people.muted');
    e.reviews = h('p.title-reviews.muted');
    e.primaryLabel = h('span.label', null, entry.kind === 'tv' ? 'Loading episodes…' : 'Play');
    e.primary = h('button.btn.primary', { type: 'button', dataset: { key: 'title-play', autofocus: '' }, onclick: () => this.#press('primary') }, icon(ICONS.play, { size: 16, cls: 'fill' }), e.primaryLabel);
    e.secondaryLabel = h('span.label');
    e.secondary = h('button.btn', { type: 'button', hidden: true, dataset: { key: 'title-play-2' }, onclick: () => this.#press('secondary') }, e.secondaryLabel);
    e.download = this.onDownload ? h('button.btn', { type: 'button', hidden: true, dataset: { key: 'title-download' }, onclick: () => this.#press('primary', true) }, 'Download for offline') : null;
    e.search = h('button.btn.secondary', { type: 'button', dataset: { key: 'title-search' }, onclick: () => this.onSearch(searchQuery(p.req ?? entry), (p.req ?? entry).kind) }, 'Search the index');
    e.linkLabel = h('span.label');
    e.link = h('button.btn.secondary', { type: 'button', hidden: true, dataset: { key: 'title-link' }, onclick: () => p.info?.link && this.api.openLink(p.info.link).catch(this.onError) }, e.linkLabel, ' ', icon(ICONS.external, { size: 12 }));
    e.warm = h('p.warm.muted', { 'aria-live': 'polite' });
    e.credits = h('p.credits.muted');
    e.tabs = h('div.season-tabs', { role: 'tablist', 'aria-label': 'Seasons' });
    e.seasonDownload = this.onDownload ? h('button.btn', { type: 'button', hidden: true,
      dataset: { key: 'download-season' }, onclick: () => this.#downloadSeason(p) }, 'Download season') : null;
    e.episodes = h('ul.episode-list');
    e.seasonSummary = h('p.muted', { hidden: true });
    e.episodePanel = h('div#title-season-episodes', { role: 'tabpanel', hidden: true }, e.seasonSummary, e.seasonDownload, e.episodes);
    e.episodeNote = h('p.muted.copies-note', null, 'Loading episodes…');
    e.seasons = h('section.title-section.title-episodes', { hidden: entry.kind !== 'tv', 'aria-label': 'Episodes' }, e.episodeNote, e.tabs, e.episodePanel);
    e.seriesControls = h('div.title-section.series-panels', { role: 'group', 'aria-label': 'Series details', hidden: entry.kind !== 'tv' },
      [['episodes', 'Episodes'], ['copies', 'Available copies']].map(([id, label]) =>
        h('button.btn', { type: 'button', dataset: { key: 'series-' + id, panel: id }, 'aria-pressed': String(p.seriesPanel === id), onclick: () => {
          p.seriesPanel = id;
          this.#showSeriesPanel();
        } }, label)),
    );
    e.copiesNote = h('p.muted.copies-note');
    e.copyScopes = h('div.copy-scopes', { role: 'group', 'aria-label': 'Release type', hidden: entry.kind !== 'tv' },
      [['all', 'All releases'], ['episode', 'Single episodes'], ['season', 'Season packs'], ['series', 'Series packs']].map(([scope, label]) =>
        h('button.chip', { type: 'button', dataset: { scope }, 'aria-pressed': String(scope === 'all'), onclick: () => {
          p.copyScope = scope;
          this.#fillCopies();
        } }, label)));
    e.copies = h('ul.copy-list');
    e.copyCount = h('span.copy-count', { hidden: true });
    const copyLabel = h('div.copy-label', null, h('h2#title-copy-heading', null, 'Available copies'), e.copyCount);
    e.copySort = h('div.copy-sort', { role: 'group', 'aria-label': 'Sort copies', hidden: true },
      [['seeds', 'Most seeds'], ['size', 'Smallest first']].map(([sort, label]) =>
        h('button.btn.small', { type: 'button', dataset: { sort }, 'aria-pressed': String(p.copySort === sort), onclick: () => {
          p.copySort = sort;
          for (const button of e.copySort.children) button.setAttribute('aria-pressed', String(button.dataset.sort === sort));
          this.#fillCopies();
        } }, label)),
    );
    e.copiesSection = h('section.title-section.title-copies', {
      hidden: entry.kind === 'tv', 'aria-labelledby': 'title-copy-heading',
    }, h('div.copy-heading', null, copyLabel, e.copySort), e.copyScopes, e.copiesNote, e.copies);
    e.socialBody = h('div.discussion');
    e.social = h('section.title-section.title-social', null, h('h2', null, 'Members’ reviews'), e.socialBody);
    e.relatedRow = h('ul.poster-row', { role: 'list', dataset: { row: 'title-related' } });
    e.related = h('section.title-section', { hidden: true }, h('h2', null, 'Before and after'), e.relatedRow);
    e.likeRow = h('ul.poster-row', { role: 'list', dataset: { row: 'title-like' } });
    e.like = h('section.title-section', { hidden: true }, h('h2', null, 'More like this on the swarm'), e.likeRow);
    replace(
      this.root,
      h(
        'div.title-page',
        null,
        e.backdrop,
        h('div.title-scrim'),
        h(
          'div.title-main',
          null,
          h('button.btn.title-back', { type: 'button', dataset: { key: 'title-back' }, onclick: this.onBack }, icon(ICONS.back, { size: 16 }), 'Back'),
          e.poster,
          h('div.title-head', null, e.eyebrow, e.name, e.chips, e.genres, e.overview, e.people, e.reviews, h('div.title-actions', null, e.primary, e.secondary, e.download, e.search, e.link), e.warm, e.credits),
        ),
        e.seriesControls,
        e.seasons,
        e.copiesSection,
        e.social,
        e.related,
        e.like,
      ),
    );
    this.root.scrollTop = 0;
  }

  #fillHead() {
    const p = this.page;
    const e = p.els;
    const info = p.info;
    const req = p.req;
    const kind = info?.kind ?? req?.kind ?? 'movie';
    const backdrop = info?.backdrop ?? info?.image ?? info?.poster ?? null;
    e.backdrop.style.backgroundImage = backdrop ? `url("${backdrop.replace(/["\\]/g, '')}")` : '';
    e.backdrop.classList.toggle('poster-only', !info?.backdrop);
    const title = info?.title ?? req?.title ?? '';
    if (title && e.socialFor !== title) {
      e.socialFor = title;
      this.onDiscussion(e.socialBody, title);
    }
    if (info?.poster) {
      if (e.poster.querySelector('img')?.getAttribute('src') !== info.poster) replace(e.poster, h('img', { src: info.poster, alt: '' }));
      e.poster.classList.remove('typo');
    } else if (!e.poster.classList.contains('typo') || e.poster.dataset.for !== title) {
      // No poster: the title set in type, in a colour of its own.
      e.poster.classList.add('typo');
      e.poster.dataset.for = title;
      e.poster.style.setProperty('--hue', String(hueOf(req?.key ?? title)));
      replace(e.poster, h('span.typo-title', null, title), h('span.typo-year', null, [req?.year ?? info?.year, kind === 'tv' ? 'Series' : 'Film'].filter(Boolean).join(' · ')));
    }
    e.eyebrow.textContent = [kind === 'tv' ? 'Series' : 'Film', info?.network, info?.status].filter(Boolean).join(' · ');
    e.name.textContent = title;
    const chips = [];
    const year = info?.year ?? req?.year;
    if (year) chips.push(String(year));
    if (info?.runtimeMins) chips.push(`${info.runtimeMins} min`);
    if (info?.rating) chips.push(`★ ${Number(info.rating).toFixed(1)}`);
    if (info?.seasons?.length) chips.push(plural(info.seasons.length, 'season'));
    if (p.seeders) chips.push(`${p.seeders} seeders`);
    replace(e.chips, chips.map((c) => h('span.chip.static', null, c)));
    replace(e.genres, (info?.genres ?? []).slice(0, 5).map((g) => h('span.chip.static.soft', null, g)));
    if (info) e.overview.textContent = info.overview ?? info.description ?? 'No summary found for this title.';
    const people = [];
    if (info?.directors?.length) people.push(`Directed by ${info.directors.join(', ')}`);
    if (info?.cast?.length) people.push(`With ${info.cast.slice(0, 6).map((c) => (c.character ? `${c.name} (${c.character})` : c.name)).join(', ')}`);
    e.people.textContent = people.join(' · ');
    e.reviews.textContent = (info?.reviews ?? []).map((r) => `${r.source} ${r.text}`).join(' · ');
    e.link.hidden = !info?.link;
    e.linkLabel.textContent = info?.source === 'tvmaze' ? 'TVmaze' : 'Wikipedia';
    e.credits.textContent = (info?.credits ?? []).length > 0 ? `Information: ${info.credits.map((c) => `${c.name} (${c.license})`).join(', ')}.` : '';
  }

  #fillActions() {
    const p = this.page;
    if (!p.req) return;
    const kind = p.info?.kind ?? p.req.kind;
    p.actions = titleActions({ kind, progress: p.progress, best: p.best, episodes: p.episodes, loading: !p.infoDone || !p.progressDone });
    const e = p.els;
    e.primary.setAttribute('aria-disabled', String(p.actions.primary.loading === true));
    e.primaryLabel.textContent = p.actions.primary.loading || p.actions.primary.play || !p.copiesLoading ? p.actions.primary.label : 'Finding copies…';
    const second = p.actions.secondary;
    if (!second && document.activeElement === e.secondary) e.primary.focus({ preventScroll: true });
    e.secondary.hidden = !second;
    e.secondaryLabel.textContent = second?.label ?? '';
    if (e.download) {
      if (!p.actions.primary.play && document.activeElement === e.download) e.primary.focus({ preventScroll: true });
      e.download.hidden = !p.actions.primary.play || (p.info?.kind ?? p.req?.kind) === 'tv';
    }
    if (this.prebufferTitles()) this.#warm();
  }

  /** Torrents found later join the page's, each once, best seeded first. */
  #mergeTorrents(list) {
    const p = this.page;
    // One torrent listed by several indexers is one copy.
    const id = (t) => t?.infoHash?.toLowerCase() ?? t?.key;
    const seen = new Set(p.torrents.map(id));
    for (const t of list ?? []) if (id(t) && !seen.has(id(t))) (seen.add(id(t)), p.torrents.push(t));
    p.torrents.sort((a, b) => (b.seeders ?? 0) - (a.seeders ?? 0));
    // As Browse picks a title's Play: playable first, then the most seeded.
    const videos = p.torrents.filter((t) => t.link && t.quality && t.quality.kind !== 'audio');
    p.best = videos.find((t) => pickable(t)) ?? videos[0] ?? p.best;
  }

  #fillCopies() {
    const p = this.page;
    const e = p.els;
    const copies = p.copyScope === 'all' ? p.torrents : p.torrents.filter((tor) => releaseScope(tor).scope === p.copyScope);
    for (const button of e.copyScopes.children) button.setAttribute('aria-pressed', String(button.dataset.scope === p.copyScope));
    const knownSize = (torrent) => torrent.sizeBytes > 0 ? torrent.sizeBytes : Number.MAX_VALUE;
    const shown = p.copySort === 'size' ? [...copies].sort((a, b) => knownSize(a) - knownSize(b)) : copies;
    e.copyCount.textContent = plural(shown.length, 'release');
    e.copyCount.hidden = shown.length === 0;
    e.copySort.hidden = shown.length < 2;
    e.copiesNote.textContent = shown.length ? '' : p.copiesLoading ? 'Asking the index…'
      : p.copiesFailed ? 'Could not check the index. Try Search the index.' : p.copyScope !== 'all' ? 'No releases of this type found.' : 'None found on the public index right now.';
    const focusInside = e.copies.contains(document.activeElement);
    const keys = new Set(shown.map((t) => t.key));
    // Rows only appear or go while the remote is elsewhere; meanwhile new ones are added at the end.
    if (!focusInside) {
      for (const [k, li] of p.copyRows) if (!keys.has(k)) (li.remove(), p.copyRows.delete(k));
    }
    for (const tor of shown) {
      if (p.copyRows.has(tor.key)) continue;
      const isSeries = (p.info?.kind ?? p.req?.kind) === 'tv';
      const episode = isSeries && Number.isInteger(tor.season) && Number.isInteger(tor.episode)
        ? { series: p.req.title, seriesKey: p.req.key, season: tor.season, episode: tor.episode }
        : null;
      const li = torrentLine(tor, {
        scopeLabel: isSeries ? releaseScope(tor).label : null,
        playLabel: isSeries && !episode ? 'Choose file' : 'Play',
        onPlay: (t) => this.#play({ kind: isSeries && !episode ? 'chooseFile' : 'torrent', torrent: t, ...episode }),
        onDownload: this.onDownload && (!isSeries || episode)
          ? (t) => {
              const file = torrentSpec(t);
              const episodeName = episode && p.episodes.find((entry) => entry.season === episode.season && entry.number === episode.episode)?.name;
              if (episodeName) file.title = episodeName;
              return this.onDownload(file, episode ? { episode: seriesEpisode(p.req, episode.season, episode.episode) } : null);
            } : null,
      });
      p.copyRows.set(tor.key, li);
      e.copies.append(li);
    }
    if (!focusInside) for (const tor of shown) e.copies.append(p.copyRows.get(tor.key));
  }

  #showSeriesPanel() {
    const p = this.page;
    const e = p.els;
    const series = (p.info?.kind ?? p.req?.kind) === 'tv';
    e.seriesControls.hidden = !series;
    e.seasons.hidden = !series || p.seriesPanel !== 'episodes';
    e.copiesSection.hidden = series && p.seriesPanel !== 'copies';
    for (const button of e.seriesControls.children) button.setAttribute('aria-pressed', String(button.dataset.panel === p.seriesPanel));
  }

  /** Seasons (buttons) and the chosen season's episodes, with what is on the swarm of each. */
  #fillEpisodes() {
    const p = this.page;
    const e = p.els;
    this.#showSeriesPanel();
    const details = new Map((p.info?.seasons ?? []).map((s) => [s.number, s]));
    const seasons = [...new Set([...p.episodes.map((ep) => ep.season), ...details.keys()])].sort((a, b) => a - b);
    const loading = !p.infoDone || (!p.progressDone && p.season === null);
    e.episodeNote.textContent = loading ? 'Loading episodes…' : seasons.length ? '' : 'No episode guide available. Try Available copies.';
    e.tabs.hidden = loading || !seasons.length;
    e.episodePanel.hidden = e.tabs.hidden;
    if (e.tabs.hidden) return;
    const lastSeason = p.progress?.last?.season;
    const scopes = ['all', ...seasons];
    if (!scopes.includes(p.season)) {
      p.season = seasons.includes(lastSeason) ? lastSeason : seasons.find((season) => season > 0) ?? seasons[0];
      this.#askSeason(p, p.season);
    }
    const fallback = p.info?.poster ?? p.info?.image ?? null;
    const tabKey = JSON.stringify([fallback, ...seasons.map((n) => [n, details.get(n)?.poster])]);
    const tabsChanged = e.tabs.dataset.seasons !== tabKey;
    const restoreTabFocus = tabsChanged && e.tabs.contains(document.activeElement);
    if (tabsChanged) {
      e.tabs.dataset.seasons = tabKey;
      replace(
        e.tabs,
        scopes.map((n, index) => h('button.season-tab', {
          type: 'button', role: 'tab', id: `title-season-${n}`, 'aria-controls': 'title-season-episodes',
          'aria-label': seasonLabel(n),
          dataset: { key: `season-${n}`, season: String(n) }, onclick: () => this.#selectSeason(n),
          onkeydown: (event) => {
            const next = { ArrowLeft: (index + scopes.length - 1) % scopes.length,
              ArrowRight: (index + 1) % scopes.length, Home: 0, End: scopes.length - 1 }[event.key];
            if (next === undefined || event.altKey || event.ctrlKey || event.metaKey) return;
            event.preventDefault();
            this.#selectSeason(scopes[next]);
            e.tabs.children[next].focus();
          },
        }, seasonArtwork(n, details.get(n)?.poster, fallback), h('span.season-name', null, seasonLabel(n)))),
      );
    }
    for (const b of e.tabs.children) {
      const on = b.dataset.season === String(p.season);
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      b.tabIndex = on ? 0 : -1;
      if (on && tabsChanged) {
        if (restoreTabFocus) b.focus({ preventScroll: true });
        if (e.tabs.clientWidth > 0) {
          const left = b.offsetLeft;
          e.tabs.scrollLeft = Math.max(left + b.offsetWidth - e.tabs.clientWidth, Math.min(left, e.tabs.scrollLeft));
        }
      }
    }
    e.episodePanel.setAttribute('aria-labelledby', `title-season-${p.season}`);
    const all = p.season === 'all';
    const list = p.episodes.filter((ep) => all ? ep.season > 0 : ep.season === p.season);
    const available = airedEpisodes(list);
    e.seasonSummary.hidden = !all && list.length > 0;
    e.seasonSummary.textContent = all ? `${plural(seasons.filter((n) => n > 0).length, 'season')} · ${plural(available.length, 'aired episode')}` : 'No episode guide available for this season.';
    e.episodes.hidden = all;
    if (e.seasonDownload) {
      e.seasonDownload.hidden = !available.length;
      const pending = p.seasonDownloadPending;
      e.seasonDownload.textContent = pending === null
        ? all ? `Download all ${plural(available.length, 'aired episode')}` : `Download ${seasonLabel(p.season).toLowerCase()} (${plural(available.length, 'episode', 'episodes')})`
        : `Preparing ${seasonLabel(pending).toLowerCase()}…`;
      e.seasonDownload.setAttribute('aria-disabled', String(pending !== null));
      e.seasonDownload.setAttribute('aria-busy', String(pending !== null));
    }
    this.#fillCopies();
    if (all) return;
    if (e.episodes.dataset.season !== String(p.season)) {
      e.episodes.dataset.season = String(p.season);
      p.episodeRows.clear();
      replace(e.episodes, list.map((ep) => this.#episodeRow(ep)));
    }
    for (const ep of list) this.#fillEpisodeRow(ep);
  }

  #episodeRow(ep) {
    const p = this.page;
    const name = ep.name ?? `Episode ${ep.number}`;
    const row = h(
      'button.episode-row',
      {
        type: 'button',
        dataset: { key: `ep-${ep.season}-${ep.number}` },
        'aria-label': `${episodeLabel(ep.season, ep.number)}: ${name}`,
        onclick: () => this.#playEpisode(ep.season, ep.number),
      },
      h('span.ep-still', null, ep.still ? h('img', { src: ep.still, alt: '', loading: 'lazy', decoding: 'async' }) : h('span', null, String(ep.number))),
      h(
        'span.ep-text',
        null,
        h('span.ep-title', null, `${ep.number}. ${name}`),
        h('span.ep-meta.muted'),
        ep.summary ? h('span.ep-summary.muted', null, ep.summary.length > SUMMARY_CHARS ? `${ep.summary.slice(0, SUMMARY_CHARS - 1)}…` : ep.summary) : null,
      ),
      h('span.ep-bar', null, h('span')),
    );
    p.episodeRows.set(`S${ep.season}E${ep.number}`, row);
    const aired = airedEpisodes([ep]).length > 0;
    row.disabled = !aired;
    const download = this.onDownload && aired ? h('button.btn.small', {
      type: 'button', dataset: { key: `download-${ep.season}-${ep.number}` },
      'aria-label': `Download ${episodeLabel(ep.season, ep.number)} ${name}`, onclick: async (event) => {
        const button = event.currentTarget;
        if (button.getAttribute('aria-busy') === 'true') return;
        button.setAttribute('aria-busy', 'true');
        button.setAttribute('aria-disabled', 'true');
        button.textContent = 'Preparing download…';
        try {
          await this.#play({ kind: 'episode', season: ep.season, episode: ep.number }, (found, start) =>
            this.onDownload({ ...found, title: name }, start));
        } finally {
          button.setAttribute('aria-busy', 'false');
          button.setAttribute('aria-disabled', 'false');
          button.textContent = 'Download episode';
        }
      },
    }, 'Download episode') : null;
    return h('li.episode-entry', null, row, download);
  }

  async #downloadSeason(p) {
    if (!p.visible || p.seasonDownloadPending !== null || !p.req) return;
    const season = p.season;
    const episodes = airedEpisodes(p.episodes.filter((ep) => season === 'all' ? ep.season > 0 : ep.season === season));
    if (!episodes.length) return;
    p.seasonDownloadPending = season;
    this.#fillEpisodes();
    try {
      const requests = new Map();
      for (const ep of episodes) {
        if (!requests.has(ep.season)) requests.set(ep.season, { series: p.req, season: ep.season, episodes: [] });
        requests.get(ep.season).episodes.push({ number: ep.number, name: ep.name });
      }
      if (season === 'all') await this.onDownload(null, { seriesRequests: [...requests.values()] });
      else await this.onDownload(null, { seasonRequest: requests.get(season) });
    } finally {
      p.seasonDownloadPending = null;
      if (this.page === p) this.#fillEpisodes();
    }
  }

  #fillEpisodeRow(ep) {
    const p = this.page;
    const row = p.episodeRows.get(`S${ep.season}E${ep.number}`);
    if (!row) return;
    const own = p.torrents.filter((t) => t.season === ep.season && t.episode === ep.number).length;
    const inPack = p.torrents.some((t) => t.season === ep.season && t.episode === null);
    const watched = p.progress?.episodes?.[`S${ep.season}E${ep.number}`] ?? null;
    const bits = [];
    if (ep.airdate) bits.push(ep.airdate);
    if (ep.runtimeMins) bits.push(`${ep.runtimeMins} min`);
    const resume = watched?.resumeSecs ? `Resume from ${formatTime(watched.resumeSecs)}` : null;
    if (resume) bits.push(resume);
    if (watched?.completed) bits.push('Watched');
    row.setAttribute('aria-label', [episodeLabel(ep.season, ep.number), ep.name ?? `Episode ${ep.number}`, resume].filter(Boolean).join(' · '));
    if (own > 0) bits.push(`${plural(own, 'copy', 'copies')} on the swarm`);
    else if (inPack) bits.push(`In a season ${ep.season} pack`);
    row.querySelector('.ep-meta').textContent = bits.join(' · ');
    const fraction = watched?.completed && !resume ? 1 : watched?.durationSecs ? Math.min(1, (watched.positionSecs ?? 0) / watched.durationSecs) : 0;
    row.querySelector('.ep-bar span').style.width = `${Math.round(fraction * 100)}%`;
    row.classList.toggle('watched', Boolean(watched?.completed));
  }

  #selectSeason(n) {
    const p = this.page;
    if (p.season !== n) {
      p.season = n;
      this.#fillEpisodes();
    }
    if (n !== 'all') this.#askSeason(p, n);
  }

  #askSeason(p, n) {
    // Retry a failed lookup when the viewer next selects the season.
    if (!p.visible) return;
    if (p.seasonsAsked.has(n) || !p.req) return;
    p.seasonsAsked.add(n);
    const gen = this.gen;
    this.api
      .titleCopies(p.req, { season: n })
      .then(({ torrents }) => {
        if (gen !== this.gen) return;
        this.#mergeTorrents(torrents);
        this.#fillEpisodes();
      })
      .catch(() => { p.seasonsAsked.delete(n); });
  }

  /** The films before and after this one, as cards that open their own pages. */
  #fillRelated() {
    const p = this.page;
    const related = p.info?.related ?? [];
    p.els.related.hidden = related.length === 0;
    if (related.length === 0 || p.els.relatedRow.childElementCount > 0) return;
    const gen = this.gen;
    for (const r of related) {
      const t = { key: `wd:${r.qid}`, qid: r.qid, kind: 'movie', title: r.title, year: null, seeders: null, meta: null };
      const card = posterCard(t, { onOpen: () => this.onOpenTitle(t) });
      card.querySelector('.card-sub').textContent = r.relation === 'before' ? 'Before this' : 'After this';
      p.els.relatedRow.append(card);
      // Its poster and year, when known.
      this.api
        .titleById(r.qid)
        .then((info) => {
          if (gen !== this.gen || !info) return;
          t.meta = info;
          t.year = info.year;
          fillCard(card, t);
          card.querySelector('.card-sub').textContent = [r.relation === 'before' ? 'Before this' : 'After this', info.year].filter(Boolean).join(' · ');
        })
        .catch(() => {});
    }
  }

  /** Titles on Browse of the same kind sharing its genres: instant, and every one can play. */
  #fillLike() {
    const p = this.page;
    if (!p.req || p.els.likeRow.contains(document.activeElement)) return;
    const kind = p.info?.kind ?? p.req.kind;
    const mine = new Set((p.info?.genres ?? []).map(genreKey));
    const scored = this.browseTitles()
      .filter((t) => t.key !== p.req.key && t.torrents?.length > 0)
      .map((t) => {
        const shared = (t.meta?.genres ?? []).filter((g) => mine.has(genreKey(g))).length;
        return { t, score: shared * 10 + (t.kind === kind ? 5 : 0) + Math.log10(1 + (t.seeders ?? 0)) };
      })
      .filter((x) => mine.size === 0 || x.score >= 10)
      .sort((a, b) => b.score - a.score)
      .slice(0, LIKE_COUNT);
    p.els.like.hidden = scored.length === 0;
    const signature = scored.map((x) => x.t.key).join('|');
    if (p.els.likeRow.dataset.signature === signature) return;
    p.els.likeRow.dataset.signature = signature;
    replace(p.els.likeRow, scored.map(({ t }) => posterCard(t, { onOpen: () => this.onOpenTitle(t) })));
  }

  // ----- playing -----

  /** What the main buttons play, once it is known (an episode is looked for when pressed). */
  async #press(which, download = false) {
    const p = this.page;
    if (!p?.visible || !p.req) return;
    let action = p.actions?.[which];
    if (action?.loading) return;
    const visit = this.visit;
    const intent = download ? null : ++this.playRequest;
    if (which === 'primary' && !action?.play && p.copiesLoading) {
      p.els.primaryLabel.textContent = 'Finding copies…';
      await p.copiesLoading;
      action = p.actions?.[which];
    }
    if (!this.#current(p, visit, intent)) return;
    if (!action?.play) {
      toast('No copy of this title is on the swarm right now.', { action: 'Search the index', onAction: () => this.onSearch(searchQuery(p.req), p.req.kind) });
      return;
    }
    return this.#play(action.play, download ? this.onDownload : this.onPlay, intent);
  }

  async #playEpisode(season, episode) {
    const watched = this.page.progress?.episodes?.[`S${season}E${episode}`] ?? null;
    return this.#play({ kind: 'episode', season, episode, item: watched?.canReopen === false ? null : watched,
      positionSecs: watched?.resumeSecs, fromStart: Boolean(watched && !watched.resumeSecs) });
  }

  /**
   * Which copy plays an episode (its own torrent, a season pack, or one found by searching), as
   * `{ found, error }`: `found` null when there is none, `error` what went wrong when the index
   * could not be asked. Only a copy found is kept: after nothing, or a failure, the next press
   * asks again.
   */
  #resolveEpisode(p, season, episode) {
    const k = `S${season}E${episode}`;
    if (!p.resolved.has(k)) {
      const asked = this.api.titleEpisode(p.req, season, episode).then(
        (found) => ({ found: found ?? null, error: null }),
        (err) => ({ found: null, error: err?.message || 'The torrent indexes did not answer.' }),
      );
      p.resolved.set(k, asked);
      asked.then(({ found }) => {
        if (!found && p.resolved.get(k) === asked) p.resolved.delete(k);
      });
    }
    return p.resolved.get(k);
  }

  #current(p, visit, intent = null) {
    return this.page === p && p.visible && this.visit === visit && (intent === null || intent === this.playRequest);
  }

  async #play(play, playWith = this.onPlay, intent = playWith === this.onPlay ? ++this.playRequest : null) {
    const p = this.page;
    if (!p?.visible) return undefined;
    const visit = this.visit;
    const start = { positionSecs: play.positionSecs ?? null, fromStart: play.fromStart === true, pick: null };
    if (Number.isInteger(play.season) && Number.isInteger(play.episode)) {
      start.episode = seriesEpisode(p.req, play.season, play.episode);
    }
    if (play.kind === 'chooseFile') return this.onChooseFile(play.torrent);
    if (play.kind === 'torrent') return playWith(torrentSpec(play.torrent), start);
    if (play.item) {
      // Its index identifies the original file. Keep the episode for an alternative season pack.
      const pack = play.kind === 'episode' && parseRelease(play.item.torrentName ?? '')?.episode === null;
      return playWith(itemSpec(play.item), { ...start, ...(play.item.offlineOnly && { offlineOnly: true }),
        pick: pack ? { season: play.season, episode: play.episode } : null });
    }
    if (play.kind === 'episode') {
      const label = episodeLabel(play.season, play.episode);
      const row = p.episodeRows.get(`S${play.season}E${play.episode}`);
      row?.classList.add('busy');
      const { found, error } = await this.#resolveEpisode(p, play.season, play.episode);
      row?.classList.remove('busy');
      if (intent !== null && !this.#current(p, visit, intent)) return undefined;
      if (error) {
        // The index was not heard out: that is not "no copy", and asking again may find one.
        const retry = this.#current(p, visit) ? { action: 'Try again', onAction: () => this.#current(p, visit) && this.#play(play, playWith) } : undefined;
        toast(`${label} could not be looked for. ${error}`, retry);
        return undefined;
      }
      if (!found) {
        toast(`No copy of ${label} is on the swarm right now.`, { action: 'Search the index', onAction: () => this.onSearch(`${p.req.title} S${String(play.season).padStart(2, '0')}E${String(play.episode).padStart(2, '0')}`, 'tv') });
        return undefined;
      }
      return playWith(found, { ...start, pick: found.pick ?? null, ...(found.offlineOnly && { offlineOnly: true }) });
    }
    return undefined;
  }

  /** Gets the first choice ready to play: its start and end are fetched while the page is read. */
  async #warm() {
    const p = this.page;
    const play = p.actions?.primary.play;
    if (!play || !p.visible || !p.req || play.item?.offlineOnly) return;
    const visit = this.visit;
    // A series' first choice depends on its episode list: nothing is fetched before it is known.
    if ((p.info?.kind ?? p.req.kind) === 'tv' && !p.infoDone) return;
    let target = null;
    // Resuming: where it was left is fetched too.
    if (play.item) target = { link: play.item.source, infoHash: play.item.infoHash, fileIndex: play.item.fileIndex, pick: null, positionSecs: play.positionSecs ?? null, durationSecs: play.item.durationSecs ?? null };
    else if (play.kind === 'torrent') target = { link: play.torrent.link, infoHash: play.torrent.infoHash ?? null, fileIndex: null, pick: null };
    else if (play.kind === 'episode') {
      const { found } = await this.#resolveEpisode(p, play.season, play.episode);
      if (!found || found.offlineOnly || !this.#current(p, visit) || p.actions?.primary.play !== play) return;
      target = { link: found.source, infoHash: found.infoHash, fileIndex: found.fileIndex, pick: found.pick ?? null };
    }
    if (!target?.link) return;
    const sig = `${target.infoHash ?? target.link}|${target.fileIndex}|${target.pick ? `${target.pick.season}x${target.pick.episode}` : ''}|${target.positionSecs ?? ''}`;
    if (p.warmed === sig) return;
    p.warmed = sig;
    this.api.warmUpTitle({ title: p.req, ...target }).then((status) => {
      if (this.#current(p, visit) && p.warmed === sig) this.setPreload(status);
    }, () => {
      if (this.#current(p, visit) && p.warmed === sig) p.warmed = null;
    });
  }

  /** Back on the page: what was watched may have changed. */
  #refresh() {
    if (this.page) this.page.warmed = null;
    this.refreshProgress();
    this.#fillLike();
  }

  /** Progress and resolved episode choices gathered before the series ID may name a remake. */
  #checkEditionProgress() {
    const p = this.page;
    p.progress = null;
    p.progressDone = false;
    p.resolved.clear();
    this.playRequest++;
    if (p.warmed) {
      p.warmed = null;
      p.els.warm.textContent = '';
      this.api.coolDownTitle(p.req.key).catch(() => {});
    }
    this.refreshProgress();
  }

  refreshProgress() {
    const p = this.page;
    if (!p?.req) return;
    const visit = this.visit;
    const request = ++p.progressRequest;
    this.api
      .titlePage(p.req)
      .then((page) => {
        if (!this.#current(p, visit) || p.progressRequest !== request) return;
        p.progress = page.progress;
        p.resolved.clear();
      })
      .catch(() => {})
      .finally(() => {
        if (!this.#current(p, visit) || p.progressRequest !== request) return;
        p.progressDone = true;
        this.#fillActions();
        this.#fillEpisodes();
        if (p.season !== null) this.#askSeason(p, p.season);
      });
  }
}

/** A file watched before as what plays. */
function itemSpec(it) {
  return { source: it.source, infoHash: it.infoHash, fileIndex: it.fileIndex, title: it.title, torrentName: it.torrentName, sizeBytes: it.sizeBytes ?? null };
}

