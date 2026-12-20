// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The app shell: the navigation rail, the views, and the one video playing. Views are
// reached from the rail or with Back/Forward (Alt+←/→, the mouse's side buttons). The search
// page keeps its results. Leaving the player keeps the stream open; coming back resumes it.

import { h, replace, icon, ICONS, setIfChanged } from './lib/dom.js';
import { closeChoiceMenu } from './lib/choice-menu.js';
import { rememberPlayback, retryChoice } from './lib/recent-playback.js';
import { Nav, VIEWS } from './lib/nav.js';
import { toast } from './lib/toast.js';
import { formatRate } from '../shared/format.js';
import { indexScope } from '../shared/index-providers.js';
import { fileName, isTorrentFile, playTarget, isPlayable } from '../shared/files.js';
import * as Q from './lib/queue.js';
import { episodeOf } from '../shared/episodes.js';
import { fileKey, resumePosition } from '../shared/watch.js';
import { nextInSeries } from './lib/title-actions.js';
import { otherCopies, MAX_SWITCHES, NO_DATA_MS } from '../shared/copies.js';
import { Rail } from './views/rail.js';
import { BrowseView } from './views/browse.js';
import { TitleView } from './views/title.js';
import { parseRelease, seriesKey, titleKey } from '../shared/release.js';
import { titleSeriesId } from '../shared/meta/tvmaze.js';
import { SearchView } from './views/search.js';
import { OpenView } from './views/open.js';
import { LibraryView } from './views/library.js';
import { DownloadsView } from './views/downloads.js';
import { FilesView } from './views/files.js';
import { SettingsView } from './views/settings.js';
import { CommunityView } from './views/community.js';
import { Discussion, titleNamed, titleOf } from './views/discussion.js';
import { Player } from './views/player.js';
import { UpdateNotice } from './views/updates.js';
import { BridgePrompt } from './views/bridge-prompt.js';
import { PrototypeNotice } from './views/prototype-notice.js';
import { APP_URL, appLink } from '../shared/app-link.js';
import { isAndroid, startTv } from './lib/tv.js';

const api = window.tp;
const updates = api.platform !== 'web' && api.checkForUpdates ? new UpdateNotice(api) : null;
// In a browser tab, somebody who has not joined is told what joining gets them, when they play.
const bridgePrompt = api.platform === 'web' ? new BridgePrompt(api, { onJoin: () => navigate('community') }) : null;
// In a browser tab, Torflix says it is an experimental prototype: a notice and a tag in the rail.
const prototypeNotice = api.platform === 'web' ? new PrototypeNotice(api) : null;
/** On Android TV, the TV's own player plays the video (see player.js). */
const android = isAndroid(api);
const native = android ? (window.tpNative ?? null) : null;
const tvLayout = android && native?.usesTvLayout?.() !== false;
if (android) document.documentElement.classList.add('android');
const offlineEnabled = typeof api.downloadOffline === 'function';
const DOWNLOADS_POLL_MS = 2000;
const READINESS_POLL_MS = 4000;

const state = {
  settings: null,
  queue: { version: 2, items: [], current: null, order: 'inOrder' },
  torrents: [],
  playing: null,
  busy: new Set(),
};

const nav = new Nav({ view: 'browse' });
const viewsRoot = document.getElementById('views');
const views = {};
for (const name of VIEWS) {
  views[name] = h('section.view', { dataset: { view: name }, class: name === 'player' ? 'player-view' : '' });
  viewsRoot.append(views[name]);
}
const stage = h('div.stage.idle');
views.player.append(stage);
const bottomBar = android ? null : h('div.bottom-bar', null,
  h('span.rates', { title: 'Total download and upload speed of all torrents' }), h('span', { hidden: true }));
if (bottomBar) document.getElementById('app').append(bottomBar);
let readingRates = false;

const settings = () => state.settings?.settings ?? defaults();
function defaults() {
  return {
    playback: { defaultSpeed: 1, autoplayNext: true, resumePosition: true, optimizeQueue: false, keepCourseOrder: true, subtitlesByDefault: false },
    search: { hideAdult: true, preloadTopResult: false, resultsPerSearch: 100 },
    browse: { enabled: true, fetchInfo: true, region: 'US', metaService: 'https://torflix-meta.vercel.app' },
    community: { service: 'https://torflix-social.vercel.app' },
    advanced: { debugOverlay: true },
  };
}
const onError = (err) => {
  console.error(err);
  toast(err?.message ?? String(err), { kind: 'error', ms: 7000 });
};

// ----- views -----

const rail = new Rail(document.getElementById('rail'), {
  onNavigate: (view) => navigate(view),
  onBack: () => nav.back(),
  onForward: () => nav.forward(),
  onPrototype: prototypeNotice ? () => prototypeNotice.show() : null,
  offline: offlineEnabled,
});

const searchFor = (query, kind = 'all') => {
  nav.go({ view: 'search', searchId: null });
  searchView.search(query, { kind, replaceEntry: true });
};
/** Plays a member's post, and tells the community it was played (once a day counts). */
function playPost(post) {
  openLink(post.magnet, { infoHash: post.infoHash, play: true });
  api.social('play', { id: post.id }).catch(() => {});
}

const communityView = new CommunityView(views.community, {
  api,
  onPlay: playPost,
  onError,
  onNotice: (message) => toast(message),
});

/** What every discussion (a title page's, the player's) needs of the app. */
const discussionOpts = {
  api,
  onError,
  onNotice: (message) => toast(message),
  onJoin: () => navigate('community'),
  onMember: (address) => {
    navigate('community');
    communityView.openProfile(address);
  },
};

// Beside the player: what members say about the video that is playing.
const discussionBody = h('div.discussion');
const discussionPanel = h(
  'aside.discussion-panel',
  { 'aria-label': 'Discussion', hidden: true },
  h('div.queue-head', null, h('h2', null, 'Discussion'), h('button.btn.icon-btn', { type: 'button', title: 'Hide the discussion', 'aria-label': 'Hide the discussion', onclick: () => toggleDiscussion(false) }, icon(ICONS.close, { size: 16 }))),
  discussionBody,
);
views.player.append(discussionPanel);
const playerDiscussion = new Discussion(discussionBody, discussionOpts);

function showPlayerDiscussion() {
  const info = state.playing?.info;
  if (!info || discussionPanel.hidden) return;
  const source = state.queue.items.find((i) => i.id === state.playing.itemId)?.source;
  const name = info.torrentName || info.fileName;
  playerDiscussion.show({
    title: titleOf(name),
    copy: /^[0-9a-f]{40}$/i.test(info.infoHash ?? '') ? { infoHash: info.infoHash.toLowerCase(), magnet: typeof source === 'string' && source.startsWith('magnet:') ? source : null, name } : null,
  });
}

function toggleDiscussion(on = discussionPanel.hidden) {
  discussionPanel.hidden = !on;
  views.player.classList.toggle('with-discussion', on);
  if (on) showPlayerDiscussion();
}

const browseView = new BrowseView(views.browse, {
  api,
  fetchArtwork: () => settings().browse.fetchInfo !== false,
  onPlayPost: playPost,
  onCommunity: () => navigate('community'),
  onPlay: (tor) => playRecommended(Q.torrentSpec(tor)),
  onOpenTitle: (t) => openTitle(t, 'browse'),
  onSearch: searchFor,
  onError,
});

const titleView = new TitleView(views.title, {
  api,
  onBack: () => {
    if (nav.canBack) nav.back();
    else nav.replace(settings().browse.enabled ? { view: 'browse' } : { view: 'search', searchId: null });
  },
  prebufferTitles: () => settings().playback.prebufferTitles === true,
  fetchArtwork: () => settings().browse.fetchInfo !== false,
  onPlay: playRecommended,
  onChooseFile: (t) => openLink(t.link, { infoHash: t.infoHash, choosePlay: true }),
  onDownload: offlineEnabled ? downloadOffline : null,
  onSearch: searchFor,
  onOpenTitle: (t) => openTitle(t, 'title'),
  browseTitles: () => browseView.allTitles(),
  onError,
  onDiscussion: (el, name) => {
    // Without Social the "Members' reviews" section goes too: the stylesheet hides it with
    // :has(), which TV WebViews older than 105 lack.
    const section = el.closest('.title-social');
    if (section) section.hidden = !settings().community?.service;
    if (!settings().community?.service) return;
    const title = titleNamed(name);
    if (title) new Discussion(el, discussionOpts).show({ title, headings: false });
  },
});

/** What the page that opened a title knew of it (a Browse title, a search result), by key. */
const titleSeeds = new Map();

/**
 * Opens a title's page. `t` is a Browse title, a search result read as a title, or a related
 * film (`qid`); `from` is the page it was opened from, which the rail keeps lit.
 */
function openTitle(t, from) {
  titleSeeds.set(t.key, t);
  const origin = from === 'title' ? (nav.current.from ?? 'browse') : from;
  nav.go({ view: 'title', key: t.key, kind: t.kind === 'tv' ? 'tv' : 'movie', title: t.title,
    year: t.year ?? null, season: t.season ?? null, resumeFile: t.resumeFile ?? null, resumeEpisode: t.resumeEpisode ?? null,
    tvmazeId: t.kind === 'tv' ? titleSeriesId(t) : null, qid: t.qid ?? null, from: origin });
}

/** A search result read as a title, to open its page. */
function titleOfResult(r) {
  const parsed = parseRelease(r.title);
  if (!parsed || !titleKey(parsed.title)) return null;
  const kind = parsed.kind === 'tv' || /tv|series|episode/i.test(String(r.category ?? '')) ? 'tv' : 'movie';
  const key = kind === 'tv' ? seriesKey(parsed.title, parsed.year) : `movie:${titleKey(parsed.title)}:${parsed.year ?? ''}`;
  const torrent = { ...r, season: parsed.season, episode: parsed.episode };
  return { key, kind, title: parsed.title, year: parsed.year, season: parsed.season, seeders: null, torrents: [torrent], best: torrent, meta: null };
}

const searchView = new SearchView(views.search, {
  api,
  settings,
  onPlay: (r) => playSource(Q.torrentSpec(r)),
  onDownload: offlineEnabled ? (r) => openLink(r.link, { infoHash: r.infoHash, download: true }) : null,
  onAdd: (r) => openLink(r.link, { infoHash: r.infoHash }),
  onLink: (link) => openLink(link),
  queuedState: (r) => Q.entryState(state.queue, { infoHash: r.infoHash, source: r.link, fileIndex: null }),
  onSearchStarted: (id, replaceEntry) => {
    const entry = { view: 'search', searchId: id };
    if (replaceEntry) nav.replace(entry);
    else nav.go(entry);
  },
  getVisit: () => navigationVisit,
  onOpenTitle: (r) => {
    const t = titleOfResult(r);
    if (t) openTitle(t, 'search');
    else toast('This result does not name a film or series.');
  },
  isBusy: (link, infoHash) => state.busy.has(link) || (infoHash !== null && state.busy.has(infoHash)),
  onError,
});
searchView.onForget = (ids) => nav.forgetSearches(ids);

const openView = new OpenView(views.open, {
  onLink: (link) => openLink(link),
  onFile: openFile,
  onShow: (t) => nav.go({ view: 'files', torrentId: t.id }),
});

const libraryView = new LibraryView(views.library, {
  api,
  onPlay: playHistory,
  onQueuePlay: (item) => playItem(item),
  onQueueSkip: (id, skipped) => saveQueue(Q.patchItem(state.queue, id, { skipped })),
  onQueueRemove: (id) => saveQueue(Q.removeItems(state.queue, [id])),
  onError,
});

const downloadsView = offlineEnabled ? new DownloadsView(views.downloads, {
  api, onSearch: searchFor,
  onViewLibrary: (item) => nav.go({ view: 'library', file: fileKey(item) }),
  onError,
}) : null;

async function downloadOffline(spec, start = null) {
  if (start?.seriesRequests) {
    let added = 0;
    let missing = 0;
    let seasonsChecked = 0;
    try {
      for (const seasonRequest of start.seriesRequests) {
        toast(`Checking season ${seasonRequest.season} for offline playback…`);
        const result = await api.downloadOffline({ seasonRequest });
        added += result.added;
        missing += result.missing?.length ?? 0;
        seasonsChecked++;
      }
      toast(`${added} new episodes queued.${missing ? ` No copy found for ${missing}.` : added ? '' : ' Available episodes are already in Downloads.'}`,
        { action: 'View downloads', onAction: () => nav.go({ view: 'downloads' }), ms: 8500 });
    } catch (err) {
      onError(new Error(`${added} new episodes queued from ${seasonsChecked} seasons. ${err.message}`));
    }
    return;
  }
  toast(start?.seasonRequest ? 'Finding episodes and checking available space…' : 'Checking the file and available space…');
  const visit = navigationVisit;
  try {
    const { added, missing } = await api.downloadOffline({ ...spec, pick: start?.pick, episode: start?.episode, seasonRequest: start?.seasonRequest });
    const keepPage = start?.episode || start?.seasonRequest || start?.chooseDownload;
    const message = missing?.length
      ? `${added} added. No downloadable copy found for episode${missing.length === 1 ? '' : 's'} ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? '…' : '.'}`
      : added ? (start?.seasonRequest ? `${added} episode${added === 1 ? '' : 's'} added to Downloads.` : 'Added to Downloads.') : 'Already in Downloads.';
    const navigateToDownloads = !keepPage && navigationVisit === visit && (start?.canNavigate?.() ?? true);
    toast(message, navigateToDownloads ? undefined : { action: 'View downloads', onAction: () => nav.go({ view: 'downloads' }), ms: 8500 });
    if (navigateToDownloads) nav.go({ view: 'downloads' });
  } catch (err) {
    onError(err);
  }
}

const filesView = new FilesView(views.files, {
  api,
  onViewDownloads: () => nav.go({ view: 'downloads' }),
  onSelectTorrent: (torrentId) => nav.go({ view: 'files', torrentId }),
  onDownload: offlineEnabled ? ({ torrent, file, chooseDownload }) => downloadOffline(itemFor(torrent, file), { chooseDownload }) : null,
  onPlay: ({ torrent, file }) => {
    const target = file ?? playTarget(torrent.files);
    if (!target) return toast('This torrent has nothing to play.', { kind: 'error' });
    playSource(itemFor(torrent, target));
  },
  onError,
});

const settingsView = new SettingsView(views.settings, {
  api,
  onCheckUpdates: updates ? () => updates.check(true) : null,
  onChanged: applySettings,
  onViewDownloads: downloadsView ? () => nav.go({ view: 'downloads' }) : null,
  onError,
});

function applySettings(view, message) {
  if (view.revision < state.settings?.revision) return;
  const indexesChanged = indexScope(view.settings.search) !== indexScope(state.settings?.settings?.search);
  state.settings = view;
  settingsView.setView(view);
  updateRail();
  browseView.setEnabled(view.settings.browse.enabled);
  browseView.setCatalogueSettings(view.settings);
  if (indexesChanged) {
    titleSeeds.clear();
    titleView.invalidate();
    if (nav.current.view === 'search') searchView.show(nav.current.searchId ?? null);
    if (nav.current.view === 'title') titleView.show(nav.current);
  }
  if (message) toast(message);
}

const player = new Player(stage, {
  api,
  settings,
  onEnded: () => onEnded(),
  onNext: () => playNext(),
  onPrev: () => playPrevious(),
  onTop: (bar) => {
    if (!settings().community?.service) return;
    bar.append(h('button.btn.secondary.small.discussion-toggle', { type: 'button', title: 'Reviews and comments from Torflix Social', onclick: () => toggleDiscussion() }, 'Discussion'));
  },
  onUnplayable: (info) => {
    const p = state.playing;
    if (!p || p.info.streamId !== info.streamId) return false;
    const item = state.queue.items.find((i) => i.id === p.itemId);
    rememberPlayback(info, 'failed');
    return item ? switchCopy(item, 'this player cannot decode it', state.queue, { undecodable: true, positionSecs: positionOf(info) }) : false;
  },
  onSwitchCopy: (info) => requestCopy(info),
  onUndoCopy: () => copyRun.undo?.(),
  onNoData: (info) => {
    const p = state.playing;
    if (!p || p.info.streamId !== info.streamId) return;
    const item = state.queue.items.find((i) => i.id === p.itemId);
    rememberPlayback(info, 'failed');
    if (item) switchCopy(item, 'playback stalled', state.queue, { positionSecs: positionOf(info) });
  },
  onError,
  nextItem: () => Q.nextItem(state.queue, state.playing?.itemId ?? state.queue.current) ?? state.playing?.nextEpisode,
  native,
  // Back out of the TV's player: back to where Play was pressed; the stream stays open.
  onLeave: () => {
    if (currentView === 'player') {
      if (nav.canBack) nav.back();
      else nav.go({ view: 'library' });
    }
  },
});

function itemFor(torrent, file) {
  return { source: torrent.magnet, infoHash: torrent.infoHash, fileIndex: file.index, title: fileName(file.path), torrentName: torrent.name, sizeBytes: file.length };
}

// ----- navigation -----

function navigate(view) {
  if (view === 'browse') {
    closeChoiceMenu(false);
    browseView.resetFilters();
    nav.go({ view });
    views.browse.scrollTop = 0;
  } else if (view === 'search') nav.go({ view: 'search', searchId: searchView.currentId ?? null });
  else if (view === 'files') nav.go({ view: 'files', torrentId: filesView.torrent?.id ?? null });
  else nav.go({ view });
}

let currentView = null;
let navigationVisit = 0;
nav.on('change', (entry) => {
  navigationVisit += 1;
  showView(entry);
});

function showView(entry) {
  closeChoiceMenu(false);
  const leaving = currentView;
  currentView = entry.view;
  for (const [name, el] of Object.entries(views)) el.classList.toggle('active', name === entry.view);
  if (leaving === 'player' && entry.view !== 'player') player.hide();
  if (entry.view === 'player' && leaving !== 'player') player.reveal();
  if (leaving === 'browse' && entry.view !== 'browse') browseView.hide();
  if (leaving === 'search' && entry.view !== 'search') searchView.hide();
  if (entry.view === 'browse') browseView.show();
  if (leaving === 'title') titleView.hide(entry.view);
  if (entry.view === 'title') titleView.show(entry, titleSeeds.get(entry.key) ?? null);
  if (entry.view === 'search') searchView.show(entry.searchId ?? null);
  if (entry.view === 'files') filesView.show(entry.torrentId ?? null, { chooseDownload: entry.chooseDownload, choosePlay: entry.choosePlay });
  if (leaving === 'library' && entry.view !== 'library') libraryView.focusFile = null;
  if (entry.view === 'library') libraryView.refresh(entry.file ?? null);
  if (entry.view === 'downloads') downloadsView?.refresh();
  if (entry.view === 'community') communityView.show();
  if (entry.view === 'settings') settingsView.refresh();
  if (entry.view === 'open' && !android) setTimeout(() => openView.focus(), 0);
  // On Android, focusing the field immediately would open the on-screen keyboard.
  if (entry.view === 'search' && !entry.searchId && !android) setTimeout(() => searchView.focus(), 0);
  bottomBar?.classList.toggle('hidden', entry.view === 'player');
  if (leaving === null || leaving === 'player') void refreshTransferBar();
  updateRail();
}

function updateRail() {
  rail.update({
    // A title page belongs to the page it was opened from.
    current: currentView === 'title' ? (nav.current.from ?? 'browse') : (currentView ?? 'search'),
    canBack: nav.canBack,
    canForward: nav.canForward,
    hasTorrent: state.torrents.length > 0,
    playing: state.playing !== null,
    upcoming: Q.upcoming(state.queue).length,
    // Social switched off (or not in this edition): no Social page to go to.
    social: Boolean(settings().community?.service),
  });
}

// ----- torrents -----

let torrentsRead = 0;

function setTorrents(list) {
  state.torrents = list;
  openView.setTorrents(state.torrents);
  filesView.setTorrents(state.torrents);
  updateRail();
}

async function refreshTorrents() {
  const request = ++torrentsRead;
  try {
    const list = await api.listTorrents();
    if (request === torrentsRead) setTorrents(list);
  } catch (err) {
    if (request === torrentsRead) onError(err);
  }
}

function markBusy(keys, on) {
  for (const k of keys) if (k) on ? state.busy.add(k) : state.busy.delete(k);
  searchView.refreshQueuedStates();
}

let openRequest = 0;
let openPageRequest = 0;

function openLink(link, options = {}) {
  return openTorrent(() => api.addTorrentLink(link, options.infoHash ?? null), { ...options, busyKeys: [link, options.infoHash] });
}

function openFile(file) {
  return openTorrent(async () => api.addTorrentFile(file instanceof Uint8Array ? file : new Uint8Array(await file.arrayBuffer())));
}

async function openTorrent(add, { play = false, download = false, choosePlay = false, busyKeys } = {}) {
  const visit = navigationVisit;
  const request = ++openRequest;
  const canNavigate = () => request === openRequest && visit === navigationVisit;
  const onOpenPage = nav.current.view === 'open';
  if (busyKeys) markBusy(busyKeys, true);
  if (onOpenPage) {
    openPageRequest = request;
    openView.setBusy(true);
  }
  try {
    const t = await add();
    // A separate list read can predate this add. Use the returned torrent and invalidate it.
    torrentsRead += 1;
    const existing = state.torrents.some(({ id }) => id === t.id);
    setTorrents(existing ? state.torrents.map((torrent) => torrent.id === t.id ? t : torrent) : [...state.torrents, t]);
    if (!download) {
      if (canNavigate()) {
        if (choosePlay) nav.go({ view: 'files', torrentId: t.id, choosePlay: true });
        else afterOpen(t, play);
      }
    } else {
      const media = t.files.filter((file) => isPlayable(file) && file.length > 0);
      if (media.length === 1) {
        await downloadOffline(itemFor(t, media[0]), { canNavigate });
      } else if (media.length === 0) {
        toast('This result has no video or audio files to download.', { kind: 'error' });
      } else if (canNavigate()) {
        nav.go({ view: 'files', torrentId: t.id, chooseDownload: true });
      }
    }
    if (onOpenPage && request === openPageRequest) openView.setBusy(false);
    return !onOpenPage || request === openPageRequest;
  } catch (err) {
    if (onOpenPage && request === openPageRequest) openView.setBusy(false, err.message);
    if (request === openRequest) onError(err);
    return false;
  } finally {
    if (busyKeys) markBusy(busyKeys, false);
  }
}

function afterOpen(t, play) {
  if (play) {
    const target = playTarget(t.files);
    if (target) return playSource(itemFor(t, target));
  }
  nav.go({ view: 'files', torrentId: t.id });
  if (!t.files.some(isPlayable)) toast(`${t.name} has no video or audio files.`);
}

// ----- queue -----

let pendingQueueSave = Promise.resolve();

function displayQueue(queue) {
  state.queue = queue;
  searchView.refreshQueuedStates();
  libraryView.setPlaybackQueue(queue);
  updateRail();
}

function saveQueue(queue) {
  if (!queue || queue === state.queue) return;
  displayQueue(queue);
  pendingQueueSave = pendingQueueSave.then(async () => {
    try {
      const saved = await api.saveQueue(queue);
      if (state.queue === queue) state.queue = saved;
    } catch (err) {
      onError(err);
      if (state.queue === queue) {
        const saved = await api.loadQueue();
        if (state.queue === queue) displayQueue(saved);
      }
    }
  }).catch(onError);
  return pendingQueueSave;
}

function undoQueue(before, after) {
  const restored = Q.undoQueueChange(before, after, state.queue);
  if (restored) saveQueue(restored);
  else toast('The queue has changed since this action.');
  return restored;
}

// ----- playback -----

function playRecommended(spec, start = null, explicit = false) {
  if (!explicit && settings().playback.switchDeadCopies) {
    const next = retryChoice(spec, start, () => [...titleView.knownTorrents(), ...browseView.knownTorrents()], settings().search.audioLanguage);
    if (next) return playSource(Q.torrentSpec(next), {
      ...start, pick: null, expectedEpisode: start?.episode ?? start?.pick, previousHash: spec.infoHash,
    });
  }
  return playSource(spec, start);
}

function playHistory(item, offlineOnly) {
  const positionSecs = resumePosition(item);
  return playSource(item, { positionSecs, fromStart: item.completed === true && positionSecs === null, offlineOnly });
}

/**
 * Plays a file: it joins the queue (if not there) and becomes the current item. `start` is
 * what a title page chose: where to start (`positionSecs`, `fromStart`), and for a season pack
 * which episode (`pick`).
 */
function playSource(spec, start = null) {
  if (spec.episode && !start?.episode) start = { ...start, episode: spec.episode };
  // The Playing tab holds one video at a time. Playing the same video again keeps its item; an
  // episode in a season pack is always its own (which file it is is known only once the
  // torrent is).
  const same = start?.pick || start?.expectedEpisode ? null : Q.findItem(state.queue, spec);
  const item = same ?? Q.makeItem(spec);
  return playItem(item, Q.queueForPlayback(state.queue, item), { start });
}

/** Counts Play presses: only the latest one may take over the player. */
let playSeq = 0;

/**
 * The copies tried since the viewer last pressed Play, so a switch never goes back to one.
 * `keep` is set when they asked to stay with a copy (Undo on the switch).
 */
let copyRun = { tried: new Set(), switches: 0, keep: false, toldNone: false };

async function playItem(item, queue = state.queue, { switching = false, start = null } = {}) {
  const seq = ++playSeq;
  const queueAtPress = state.queue;
  const pressedAt = performance.now();
  if (!switching) void bridgePrompt?.offer();
  if (!switching) copyRun = { tried: new Set(), switches: 0, keep: start?.offlineOnly === true, toldNone: false, start };
  if (start?.previousHash) copyRun.tried.add(start.previousHash.toLowerCase());
  if (item.infoHash) copyRun.tried.add(item.infoHash.toLowerCase());
  markBusy([item.source, item.infoHash], true);
  const previous = start?.offlineOnly || switching ? state.playing : null;
  state.opening = item.title;
  if (!previous) {
    stage.classList.remove('idle');
    nav.go({ view: 'player' });
    // Prepare the TV early when this play will not replace a working offline session.
    if (native) player.prepareNative(seq, item.title);
    showLoadingStage(item.title);
  }
  // No peer sending even the torrent's details in time: another copy may have live peers.
  let opened = false;
  let replacement;
  let resolveSwitch;
  const switched = new Promise((resolve) => { resolveSwitch = resolve; });
  const detailsTimer = setTimeout(() => {
    if (opened || seq !== playSeq || currentView !== 'player') return;
    const intended = Q.queueAfterOpening(queueAtPress, queue, state.queue, item.id);
    if (!intended.items.some((row) => row.id === item.id)) return;
    replacement = switchCopy(item, 'no peer sent its details', intended);
    if (replacement) resolveSwitch();
  }, NO_DATA_MS);
  try {
    const opening = api.startStream({
      source: item.source,
      infoHash: item.infoHash,
      fileIndex: item.fileIndex,
      pick: item.fileIndex === null ? (start?.pick ?? null) : null,
      episode: start?.episode,
      positionSecs: start?.positionSecs ?? null,
      fromStart: start?.fromStart === true,
      offlineOnly: start?.offlineOnly === true,
      replacing: switching || Boolean(start?.previousHash),
      expectedEpisode: start?.expectedEpisode ?? null,
    });
    const info = await Promise.race([opening, switched]);
    if (replacement) return replacement;
    opened = true;
    console.info(`[timing] play ${seq} "${item.title}": stream ready +${Math.round(performance.now() - pressedAt)} ms`);
    // Something else was pressed meanwhile: that one is what plays.
    if (seq !== playSeq) return { state: 'superseded' };
    if (previous) {
      stage.classList.remove('idle');
      nav.go({ view: 'player' });
      if (native) player.prepareNative(seq, item.title);
    }
    queue = Q.queueAfterOpening(queueAtPress, queue, state.queue, item.id);
    // A season pack only identifies the file after opening. Keep an explicit
    // playlist row in its original position instead of replacing it with a cursor.
    const openingRow = queue.items.find((row) => row.id === item.id);
    if (openingRow?.playbackOnly) {
      const saved = queue.items.find((row) => !row.playbackOnly && row.infoHash === info.infoHash && row.fileIndex === info.fileIndex);
      if (saved) {
        queue = Q.removeItems(queue, [item.id]);
        item = saved;
      }
    }
    const stillQueued = Boolean(openingRow);
    copyRun.tried.add(info.infoHash.toLowerCase());
    // The same stream again (Play pressed twice, or a copy already playing): keep watching, no
    // reload; it is this item's now.
    if (state.playing && state.playing.info.streamId === info.streamId) {
      state.playing.itemId = item.id;
      if (stillQueued) await saveQueue(Q.setCurrent(queue, item.id));
      replace(stage, player.el);
      if (seq !== playSeq) return { state: 'superseded' };
      if (native) {
        if (player.resumeNative(seq)) state.playing.ended = false;
      } else if (state.playing.ended || player.video.ended) {
        state.playing.ended = false;
        player.resumeFrom(0);
      } else if (player.video.paused) player.togglePlay();
      return { state: 'opened' };
    }
    // The file is known now: remember it so the item always plays the same file.
    let patched = Q.patchItem(Q.setCurrent(queue, item.id), item.id, {
      fileIndex: info.fileIndex,
      infoHash: info.infoHash,
      title: item.fileIndex === null && item.title === item.torrentName ? info.fileName : item.title,
      torrentName: info.torrentName,
      sizeBytes: info.length,
    });
    // An explicit queue item can also resolve to a file already in the queue.
    const twins = patched.items.filter((i) => i.id !== item.id && i.infoHash === info.infoHash && i.fileIndex === info.fileIndex).map((i) => i.id);
    if (stillQueued && twins.length > 0) patched = Q.removeItems(patched, twins);
    // Playing is set before the queue redraws, so its row says Playing, not Last played.
    state.playing = { info, itemId: item.id, ended: false };
    // The discussion panel, if open, follows the video.
    showPlayerDiscussion();
    // The video first; the queue is saved meanwhile.
    replace(stage, player.el);
    if (switching) info.canUndoCopy = Boolean(copyRun.undo);
    player.load(info, seq);
    if (stillQueued) saveQueue(patched);
    updateRail();
    refreshTorrents();
    return { state: 'opened' };
  } catch (err) {
    if (replacement) return replacement;
    if (seq !== playSeq || err.kind === 'superseded') return { state: 'superseded' };
    if (native && (!previous || opened)) player.cancelNative(seq);
    if (!previous || state.playing !== previous || opened) {
      state.playing = null;
      updateRail();
      // A browser tab can offer the app when it cannot reach a copy itself.
      showIdleStage(err.message, api.platform === 'web' ? item : null);
    }
    onError(err);
    return { state: 'failed', kind: err.kind };
  } finally {
    clearTimeout(detailsTimer);
    markBusy([item.source, item.infoHash], false);
  }
}

/** A release name short enough for a toast. */
const shortName = (name) => (name.length > 60 ? `${name.slice(0, 57)}…` : name);

function positionOf(info) {
  const seconds = native ? player.nativePosition : player.video.currentTime;
  return seconds > 0 || player.firstFrameSeen ? seconds : info.resumePositionSecs;
}

function copyNotice(message) {
  if (native?.copyNotice) native.copyNotice(message);
  else toast(message);
}

/** A manual request can look up more copies, including when Play came from Library. */
async function requestCopy(info) {
  const current = state.playing;
  const run = copyRun;
  if (current?.info !== info || run.busy || run.searching) return;
  const item = state.queue.items.find((i) => i.id === current.itemId);
  if (!item) return copyNotice('This file is no longer in the queue.');
  const attempt = (extra) => switchCopy(item, 'manual selection', state.queue, { manual: true, extra, positionSecs: positionOf(info) });
  if (attempt()) return;
  const title = titleOfResult({ title: item.torrentName ?? item.title });
  if (!title) return copyNotice('Could not identify this title. Choose a copy in Search.');
  run.searching = true;
  copyNotice('Looking for another copy…');
  try {
    const { torrents } = await api.titleCopies(title, { season: info.episode?.season ?? episodeOf(info.filePath)?.season ?? title.season });
    if (run !== copyRun || state.playing !== current || currentView !== 'player' || (native && !player.nativeOpen)) return;
    if (!attempt(torrents)) copyNotice('No other suitable copy found for this title.');
  } catch {
    if (run === copyRun) copyNotice('Could not look up other copies. Try again later.');
  } finally {
    run.searching = false;
  }
}

/** Resolve the actual episode before ranking. Only replace the queue once the file opens. */
function switchCopy(item, why, intended = state.queue, { undecodable = false, manual = false, positionSecs, extra = [] } = {}) {
  const run = copyRun;
  if (run.busy || (!manual && run.searching) || (!manual && (run.keep || run.switches >= MAX_SWITCHES || !settings().playback.switchDeadCopies))) return false;
  const name = item.torrentName ?? item.title;
  const opened = state.playing?.itemId === item.id ? state.playing.info : null;
  if (opened?.offlineOnly && !manual) return false;
  const identity = parseRelease(name);
  const torrent = state.torrents.find((t) => t.infoHash === item.infoHash);
  const path = opened?.filePath ?? torrent?.files?.find((f) => f.index === item.fileIndex)?.path;
  const episode = opened?.episode ?? run.start?.episode;
  const pick = episodeOf(path) ?? run.start?.pick ?? episode ?? episodeOf(item.title) ?? episodeOf(name);
  if (identity?.kind === 'tv' && !pick) return false;
  if (pick && identity?.kind !== 'tv') return false;
  if (item.infoHash) run.tried.add(item.infoHash.toLowerCase());
  const candidates = [...browseView.knownTorrents(), ...titleView.knownTorrents(), ...searchView.knownResults(), ...extra];
  const others = otherCopies(name, candidates, run.tried, episode?.year, settings().search?.audioLanguage, pick);
  const decodes = (c) => c.quality.playable === 'plays' || (c.quality.playable === 'likely' && !/(x|h[ .]?)265|hevc/i.test(c.title));
  const next = undecodable ? (others.find((c) => c.quality.playable === 'plays') ?? others.find(decodes)) : others[0];
  if (!next) {
    if (!manual && !undecodable && !run.toldNone) {
      run.toldNone = true;
      copyNotice('No other suitable copy is available. Still trying this one.');
    }
    return false;
  }

  const originalStart = { ...run.start, episode, pick };
  if (Number.isFinite(positionSecs)) Object.assign(originalStart, { positionSecs, fromStart: positionSecs === 0 });
  const start = { ...originalStart, offlineOnly: false, expectedEpisode: pick, pick: parseRelease(next.title)?.episode == null ? pick : null };
  const switchNumber = ++run.switches;
  const hash = next.infoHash.toLowerCase();
  run.tried.add(hash);
  const before = state.queue;
  const spec = Q.torrentSpec({ ...next, infoHash: hash });
  const { original, replacement, queue } = Q.queueForCopy(before, intended, item, spec, { reuseQueued: !pick });
  const priorUndo = run.undo;
  run.start = start;
  const undo = () => {
    if (copyRun !== run || run.busy || run.switches !== switchNumber || run.undo !== undo) return;
    const oldItems = [...before.items];
    if (!oldItems.some((row) => row.id === item.id)) {
      const at = queue.items.findIndex((row) => row.id === replacement.id);
      oldItems.splice(at, 0, original);
    }
    const prior = Q.queueForPlayback({ ...before, items: oldItems }, original);
    const restored = state.playing ? Q.undoQueueChange(prior, queue, state.queue) : undoQueue(prior, queue);
    if (!restored) return;
    run.keep = true;
    run.undo = null;
    // Undo changes the source. Keep any playback or seek since the switch.
    const current = state.playing?.info;
    const seconds = current?.infoHash?.toLowerCase() === hash ? positionOf(current) : null;
    run.start = Number.isFinite(seconds) && seconds >= 0
      ? { ...originalStart, positionSecs: seconds, fromStart: seconds === 0 }
      : originalStart;
    return playItem(original, restored, { switching: true, start: run.start });
  };
  run.undo = undo;
  if (!opened) saveQueue(queue);
  if (opened) copyNotice('Checking another copy…');
  const result = playItem(replacement, queue, { switching: true, start });
  const finish = (outcome) => {
    if (copyRun !== run || run.undo !== undo) return outcome;
    run.busy = false;
    if (outcome?.state === 'failed') {
      run.start = originalStart;
      run.undo = priorUndo;
      run.switches--;
      if (opened) copyNotice('Could not open this copy. Try Switch copy again.');
    } else if (outcome?.state !== 'superseded') {
      toast(`Switched to “${shortName(next.title)}” (${why}).`, { ms: 12_000, action: 'Undo', onAction: run.undo });
    }
    return outcome;
  };
  run.busy = Boolean(opened);
  return result?.then ? result.then(finish) : finish(result);
}

function seriesNext(playing) {
  if (!playing) return Promise.resolve(null);
  return playing.nextLookup ??= nextInSeries(playing.info, api, titleView.page)
    .then((next) => (playing.nextEpisode = next))
    .catch(() => null)
    .finally(() => { playing.nextLookup = null; });
}

async function playNext() {
  const playing = state.playing;
  const next = Q.nextItem(state.queue, playing?.itemId ?? state.queue.current);
  if (next) {
    stopPlayback();
    return playItem(next);
  }
  const visit = navigationVisit;
  const seq = playSeq;
  const current = () => state.playing === playing && playSeq === seq && navigationVisit === visit;
  try {
    const target = await seriesNext(playing);
    if (!current()) return;
    if (!target) return toast('No next episode is available.');
    const { episode, offline, req } = target;
    const file = offline ?? await api.titleEpisode(req, episode.season, episode.episode);
    if (!current()) return;
    if (!file) return toast('No copy of the next episode is available.');
    return playSource(file, { episode, pick: file.pick, offlineOnly: Boolean(offline) });
  } catch (err) {
    if (current()) onError(err);
  }
}

function playPrevious() {
  const prev = Q.previousItem(state.queue, state.playing?.itemId ?? state.queue.current);
  if (!prev) return;
  stopPlayback();
  playItem(prev);
}

async function onEnded() {
  const playing = state.playing;
  if (!playing) return;
  playing.ended = true;
  const visit = navigationVisit;
  const seq = playSeq;
  const q = state.queue;
  if (q.items.some((item) => item.id === playing.itemId)) saveQueue(Q.markPlayed(q, playing.itemId));
  const next = Q.nextItem(state.queue, playing.itemId) ?? await seriesNext(playing);
  if (state.playing !== playing || seq !== playSeq || visit !== navigationVisit || currentView !== 'player' || !player.atEnd()) return;
  player.renderCenter();
  if (next && settings().playback.autoplayNext) player.showUpNext(next);
}

function stopPlayback() {
  const p = state.playing;
  if (!p) return;
  player.unload();
  api.stopStream(p.info.streamId).catch(() => {});
  state.playing = null;
  updateRail();
}

/**
 * The stage with nothing on it, and why. `offerApp`: a play a browser tab could not start,
 * offered to Torflix on this computer (src/shared/app-link.js), with where to get it.
 */
function showIdleStage(message = null, offerApp = null) {
  stage.classList.add('idle');
  replace(
    stage,
    h(
      'div.placeholder',
      null,
      h('h2', null, 'Nothing playing'),
      h('p', null, message ?? 'Pick something on Browse, or search for a film, show, album, or lecture.'),
      h(
        'div.placeholder-actions',
        null,
        offerApp ? h('a.btn.primary', { href: appLink({ source: offerApp.source, infoHash: offerApp.infoHash }), title: 'Opens this torrent in Torflix on this computer' }, 'Play in the Torflix app') : null,
        offerApp ? h('a.btn.secondary', { href: APP_URL, target: '_blank', rel: 'noopener' }, 'Get the app') : null,
        h(offerApp ? 'button.btn.secondary' : 'button.btn.primary', { type: 'button', onclick: () => navigate('search') }, 'Search'),
      ),
    ),
  );
}

function showLoadingStage(title) {
  if (state.playing) return;
  stage.classList.add('idle');
  replace(stage, h('div.placeholder', null, h('div.loading', null, h('span.spinner'), `Opening ${title}…`)));
}

// ----- background polling -----

if (downloadsView) setInterval(() => {
  if (currentView === 'downloads') downloadsView.refresh({ quiet: true });
  if (currentView === 'files' && filesView.chooseDownload) filesView.refreshSaved();
  if (currentView === 'library') libraryView.refreshOffline({ quiet: true });
}, DOWNLOADS_POLL_MS);

async function refreshTransferBar() {
  if (!bottomBar || currentView === 'player' || readingRates) return;
  readingRates = true;
  try {
    const { link } = await api.queueDownloads({ includeItems: false });
    if (!link) return;
    const rates = bottomBar.firstElementChild;
    rates.classList.toggle('idle', link.usedBps === 0 && link.uploadBps === 0);
    setIfChanged(rates, 'textContent', `↓ ${formatRate(link.usedBps)} · ↑ ${formatRate(link.uploadBps)}`);
    const title = bottomBar.lastElementChild;
    setIfChanged(title, 'textContent', state.playing ? `Playing: ${state.playing.info.fileName}` : '');
    setIfChanged(title, 'hidden', !state.playing);
  } catch {
    // Keep the last reading until the next poll.
  } finally {
    readingRates = false;
  }
}
if (bottomBar) setInterval(refreshTransferBar, DOWNLOADS_POLL_MS);

setInterval(async () => {
  if (currentView !== 'player' || !settings().playback.optimizeQueue) return;
  const initial = state.queue;
  const visit = navigationVisit;
  const ids = initial.items.filter((i) => !i.played && !i.skipped).map((i) => i.id);
  if (ids.length < 2) return;
  let readiness;
  try {
    readiness = await api.queueReadiness(ids);
  } catch {
    return;
  }
  if (visit !== navigationVisit || !settings().playback.optimizeQueue || !Q.sameQueueEdits(initial, state.queue)) return;
  const before = state.queue;
  const optimized = Q.optimize(before, readiness, settings().playback.keepCourseOrder);
  if (optimized) {
    saveQueue(optimized);
    toast('Moved ready videos ahead', { action: 'Undo', onAction: () => undoQueue(before, optimized) });
  }
}, READINESS_POLL_MS);

// ----- events from the main process -----

api.on('search-progress', ({ searchId, progress }) => searchView.handleProgress(searchId, progress));
api.on('preload-status', (status) => {
  // A title page's warm-up is its own: search's best pick has its own preload.
  if (status?.reason === 'title') titleView.setPreload(status);
  else {
    searchView.setPreload(status);
    if (!status) titleView.setPreload(null);
  }
});
api.on('thumbnail', (payload) => searchView.handleThumbnail(payload));
api.on('prefetched', (payload) => searchView.handlePrefetched(payload));
api.on('browse-rows', (view) => browseView.setRows(view));
api.on('catalogue-progress', (payload) => browseView.handleCatalogueProgress(payload));
api.on('title-meta', (payload) => {
  browseView.handleMeta(payload);
  titleView.handleMeta(payload);
});
api.on('expired-playback-row', (id) => {
  if (state.queue.current === id) displayQueue(Q.removeItems(state.queue, [id]));
});
api.on('library-changed', () => {
  if (currentView === 'library') libraryView.refresh();
});
api.on('watch-sync-history', () => {
  if (currentView === 'browse') browseView.loadContinue();
  if (currentView === 'title') titleView.refreshProgress();
  if (currentView === 'library') libraryView.refresh();
});
api.on('torrent-error', ({ message }) => toast(message, { kind: 'error' }));
api.on('engine-error', ({ message, restarting }) => toast(restarting ? `The torrent engine hit a network error (${message}) and is restarting.` : `Torrent engine: ${message}`, { kind: 'error', ms: 8000 }));
// A stream the main process closed under the player (another video started, its torrent went
// away): the player lets it go, instead of reporting the 404 that follows as a file it cannot play.
api.on('stream-stopped', ({ streamId, reason }) => {
  const p = state.playing;
  if (reason === 'request' || !p || p.info.streamId !== streamId) return;
  player.unload();
  state.playing = null;
  updateRail();
  // Replaced: the new video is on its way and takes the stage when it opens.
  if (reason === 'replaced') return showLoadingStage(state.opening ?? 'the next video');
  if (reason === 'externalPlayback') return showIdleStage('Playback moved to a device on your network.');
  showIdleStage(reason === 'removed' ? 'Its torrent was removed, so playback stopped.' : 'Playback stopped.');
});

// Sharing to TVs started, stopped or ran into a problem.
api.on('share-status', (status) => settingsView.setShare(status));

// Settings changed outside the Settings page (it updates this copy itself as you edit).
api.on('settings-changed', applySettings);

api.on('engine-restarted', ({ lost }) => {
  toast(lost > 0 ? 'The torrent engine restarted. Press Play again to resume; queued downloads pick up by themselves.' : 'The torrent engine restarted.', { ms: 8000 });
  refreshTorrents();
});
api.on('open-torrent', (req) => {
  if (req.kind === 'magnet') openLink(req.value, { play: req.play === true });
  else if (req.kind === 'file' && req.value instanceof Uint8Array) openFile(req.value);
});

// Android playback and Back handling, with directional focus on televisions.
if (native) api.on('native-player', (ev) => player.handleNative(ev));
const androidNavigation = android ? startTv({ api, nav, exit: () => native?.exit(), tvLayout }) : null;
let phoneNavigation = androidNavigation;
api.on('phone-remote-status', (status) => settingsView.setPhoneRemote(status));
api.on('watch-sync-status', (status) => settingsView.setWatchSync(status));
api.on('phone-command', async (request) => {
  if (!request || request.expires <= Date.now()) return;
  const { command } = request;
  let handled = false;
  try {
    if (command === 'playItem') {
      const playback = playHistory(request.item, request.offline);
      handled = true;
      void playback.then(
        (result) => api.phoneRemoteAck(request.id, true, result),
        () => api.phoneRemoteAck(request.id, true, { state: 'failed' }),
      ).catch(() => {});
    } else if (command === 'browse') {
      if (settings().browse.enabled) navigate('browse');
      else nav.go({ view: 'search' });
      handled = true;
    } else if (request.streamId !== undefined) {
      if (currentView !== 'player' && (command === 'play' || command === 'playPause') && state.playing?.info.streamId === request.streamId) {
        nav.go({ view: 'player' });
        handled = await player.phoneCommand({ ...request, command: 'play' });
      } else handled = await player.phoneCommand(request);
    } else {
      phoneNavigation ??= startTv({ api, nav, phoneOnly: true });
      handled = phoneNavigation.command(command);
    }
  } catch (error) {
    onError(error);
  } finally {
    api.phoneRemoteAck(request.id, handled).catch(() => {});
  }
});

// ----- keyboard, mouse, drag and drop -----

document.addEventListener('keydown', (e) => {
  const target = e.target;
  const typing = target instanceof HTMLElement && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);
  if ((e.ctrlKey || e.metaKey) && !e.altKey) {
    const k = e.key.toLowerCase();
    if (k === 'f') return (e.preventDefault(), nav.go({ view: 'search', searchId: null }), searchView.focus());
    if (k === 'b') return (e.preventDefault(), navigate('browse'));
    if (k === 'o') return (e.preventDefault(), navigate('open'));
    if (k === ',') return (e.preventDefault(), navigate('settings'));
    return;
  }
  if (e.altKey && e.key === 'ArrowLeft') return (e.preventDefault(), nav.back());
  if (e.altKey && e.key === 'ArrowRight') return (e.preventDefault(), nav.forward());
  if (typing) {
    if (e.key === 'Escape') target.blur();
    return;
  }
  if (currentView === 'player' && !e.defaultPrevented) {
    if (e.key === ' ' && target?.closest?.('button, a[href], [role="button"]')) return;
    if (player.handleKey(e)) e.preventDefault();
  }
});
document.addEventListener('mouseup', (e) => {
  if (e.button === 3) nav.back();
  else if (e.button === 4) nav.forward();
});
document.addEventListener('fullscreenchange', () => {
  document.getElementById('app').classList.toggle('fullscreen', Boolean(document.fullscreenElement));
});

const drop = document.getElementById('drop');
let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (![...e.dataTransfer.types].includes('Files')) return;
  dragDepth += 1;
  drop.hidden = false;
});
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) drop.hidden = true;
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  dragDepth = 0;
  drop.hidden = true;
  const file = [...e.dataTransfer.files].find((f) => isTorrentFile(f.name));
  const text = e.dataTransfer.getData('text/plain')?.trim();
  if (file) openFile(file);
  else if (text && /^magnet:\?/i.test(text)) openLink(text);
  else toast('Drop a .torrent file or a magnet link.', { kind: 'error' });
});

// ----- start-up -----

(async () => {
  try {
    const [snapshot, queue] = await Promise.all([api.getSettings(), api.loadQueue()]);
    applySettings(snapshot);
    displayQueue(queue);
    state.settings.warnings.forEach((w) => toast(w, { ms: 9000 }));
  } catch (err) {
    onError(err);
  }
  showIdleStage();
  await refreshTorrents();
  showView(nav.current);
  if (tvLayout) androidNavigation.ensureFocus();
  api.rendererReady().catch(() => {});
  prototypeNotice?.offer();
  if (updates && !native) {
    void updates.check();
    setInterval(() => { if (!document.hidden) void updates.check(); }, 24 * 60 * 60 * 1000);
  }
})();
