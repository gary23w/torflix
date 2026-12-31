// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Everything behind the page, in the page: the web app's counterpart of src/main/core.js. The
// same services run here as on the desktop and the TV (settings, library, the engine, streams,
// search, Browse, title pages, the queue), bundled for a browser by tools/web/build.mjs. What a
// browser cannot do is replaced or left out:
//
//   peers      WebRTC only, met through WebSocket trackers (a page opens no TCP or UDP socket),
//              plus a torrent's web seeds. The rest of an ordinary swarm is reached through
//              the Torflix relay (relay.js), which fetches what no peer in reach has.
//   video      served to the player by a service worker (stream-server.js), not a local port
//   documents  in localStorage (shims/store.js), pieces in the browser's private file system
//   indexes    asked through the Torflix metadata service, since they do not answer pages
//   audio      Dolby and DTS sound converted by FFmpeg's decoders as WebAssembly, in a worker
//   left out   Share to TVs, saved piece maps, the download folder

import { SettingsStore } from '../main/settings.js';
import { Library } from '../main/library.js';
import { Engine } from '../main/engine.js';
import { Streams } from '../main/streams.js';
import { SearchService } from '../main/search.js';
import { Preloader } from '../main/preloader.js';
import { Prefetch } from '../main/prefetch.js';
import { Metadata } from '../main/metadata.js';
import { Browse } from '../main/browse.js';
import { Titles } from '../main/titles.js';
import { Downloads } from '../main/downloads.js';
import { MediaTools } from './media-tools.js';
import { Social } from '../main/social.js';
import { JsonStore } from './shims/store.js';
import { StreamServer } from './stream-server.js';
import { indexFetch } from './index-fetch.js';
import { watchReach } from './patience.js';
import { Reach, onlyPlayable } from './reach.js';
import { Relay, relayAddresses } from './relay.js';
import { WEB_TRACKERS } from '../shared/web-trackers.js';
import { Bridges } from './bridges.js';
import { Watchable, watchCatalogue } from './watchable.js';

/** Where the documents are named after; nothing is on a disk. */
const DATA_DIR = '/torflix';

/**
 * The pieces of an earlier visit: nothing resumes them (no saved piece maps), so they go. Only
 * when no other Torflix tab is open: every tab holds the `torflix-pieces` lock shared for as
 * long as it lives, and the clean-up runs only if it can have the lock to itself.
 */
async function clearOldPieces() {
  const clean = async () => {
    const root = await navigator.storage.getDirectory();
    for await (const name of root.keys()) {
      // The folders the engine's store makes: "<torrent name> - <8 hex of its hash>".
      if (/ - [0-9a-f]{8}$/.test(name)) await root.removeEntry(name, { recursive: true }).catch(() => {});
    }
  };
  try {
    if (!navigator.locks) return await clean();
    await navigator.locks.request('torflix-pieces', { ifAvailable: true }, (lock) => (lock ? clean() : null));
    // Never resolved: held until the tab closes.
    navigator.locks.request('torflix-pieces', { mode: 'shared' }, () => new Promise(() => {}));
  } catch {
    // no private file system here: the engine keeps pieces in memory
  }
}

/** What the browser says it holds for this site, for Settings → Storage. */
class WebCache {
  constructor({ settings }) {
    this.settings = settings;
  }

  start() {}

  stop() {}

  async usage() {
    const est = (await navigator.storage?.estimate?.().catch(() => null)) ?? {};
    const limitGb = this.settings.settings.storage.cacheLimitGb;
    return { bytes: est.usage ?? 0, files: 0, complete: true, limitBytes: limitGb === null ? null : limitGb * 1_000_000_000, reclaimableBytes: 0, reclaimableDownloads: 0 };
  }

  async clear() {
    return { removedBytes: 0, removedDownloads: 0 };
  }
}

/** Share to TVs needs a server on the home network. */
const noShare = {
  apply() {},
  on() {},
  status: async () => ({ enabled: false, running: false, name: null, port: 0, addresses: [], error: null, unavailable: true }),
  close: async () => {},
};

/**
 * Starts the services and wires their events to `send(name, payload)`.
 * @param {object} opts
 * @param {(name: string, payload: any) => void} opts.send delivers an event to the page
 * @param {string} opts.version Torflix's version
 * @param {string} opts.base the page's folder (where sw.js is served)
 */
export async function createCore({ send, version = '0', base }) {
  // The service that answers searches leaves adult listings out for everyone (indexes.js).
  const settings = new SettingsStore(DATA_DIR, `${DATA_DIR}/downloads`, { lockAdultFilter: true });
  const library = new Library(DATA_DIR);
  await clearOldPieces();
  const engine = new Engine({ downloadDir: `${DATA_DIR}/downloads`, settings, resume: null, trackers: WEB_TRACKERS, webrtc: true });
  const server = new StreamServer({ base });
  const media = new MediaTools({ base });
  const streams = new Streams({ engine, server, library, settings, media });
  server.subtitleSrt = (id, fileIndex) => streams.subtitleSrt(id, fileIndex);
  const search = new SearchService({ settings, version, platform: 'web', fetchImpl: indexFetch(() => settings.settings.browse.metaService) });
  // With the converter, Dolby and DTS audio plays, so search stops ranking it down.
  // The player here is the browser's own: copies it cannot decode are never the pick.
  search.browser = true;
  media.tools().then((t) => (search.audioConverts = Boolean(t.ffmpeg))).catch(() => {});
  const preloader = new Preloader({ engine, settings, server, library });
  const prefetch = new Prefetch({ engine });
  const metadata = new Metadata({ dataDir: DATA_DIR, settings, version, platform: 'web' });
  const browse = new Browse({ dataDir: DATA_DIR, search, metadata, settings });
  const titles = new Titles({ browse, metadata, search, library });
  const downloads = new Downloads({ engine, library, streams, settings });
  const cache = new WebCache({ settings });

  await Promise.all([engine.start(), server.listen()]);
  // What WebRTC peers have, and the relay for what they do not.
  const reach = new Reach({ trackers: WEB_TRACKERS });
  watchReach(engine);

  search.setSink((searchId, progress) => send('search-progress', { searchId, progress }));
  library.on('library-changed', () => send('library-changed', null));
  preloader.on('status', (status) => send('preload-status', status));
  prefetch.on('thumbnail', (payload) => send('thumbnail', payload));
  prefetch.on('prefetched', (payload) => send('prefetched', payload));
  browse.on('title-meta', (payload) => send('title-meta', payload));
  engine.on('torrent-error', (entry, err) => send('torrent-error', { torrentId: entry.id, message: err?.message ?? String(err) }));
  engine.on('client-error', (payload) => send('engine-error', payload));
  engine.on('restarted', (payload) => send('engine-restarted', payload));
  streams.onStopped = (streamId, reason) => send('stream-stopped', { streamId, reason });
  engine.on('removed', (entry) => streams.stopEntry(entry));
  settings.on('change', () => send('settings-changed', settings.view()));

  // The member's account: a key made here, or the browser's wallet extension (Phantom and
  // others put a provider on the page), which then signs the sign-in itself.
  const provider = () => globalThis.phantom?.solana ?? globalThis.solana ?? null;
  const wallet = {
    available: () => typeof provider()?.signMessage === 'function',
    connect: async () => (await provider().connect()).publicKey.toString(),
    sign: async (bytes) => (await provider().signMessage(bytes, 'utf8')).signature,
  };
  const social = new Social({ store: new JsonStore(`${DATA_DIR}/account.json`, () => ({})), serviceOf: () => settings.settings.community.service, wallet });
  // The relay, for what WebRTC peers do not have; it serves members.
  const relay = new Relay({ addresses: relayAddresses(), reach, social });
  relay.watch(engine);
  // Torflix bridges, on other people's computers: they fetch for members what nobody in reach has.
  const bridges = new Bridges({ social, trackers: WEB_TRACKERS });
  bridges.watch(engine);
  // Without the relay (or its allowance for today) and with no bridge online, a member's tab
  // plays only what WebRTC peers have: the community's lists and Browse carry nothing else.
  const watchable = new Watchable({ relay, reach, social });
  onlyPlayable(social, reach, { everything: () => watchable.everything() });
  const rows = browse.rows.bind(browse);
  browse.rows = async (opts) => watchable.rows(await rows(opts));
  watchCatalogue(browse, watchable, send);
  // A title page's copies too, so its Play picks one that starts here.
  for (const name of ['page', 'findCopies']) {
    const fn = titles[name].bind(titles);
    titles[name] = async (...args) => watchable.copies(await fn(...args));
  }
  browse.on('rows', (payload) => {
    watchable
      .rows(payload)
      .catch(() => payload)
      .then((view) => send('browse-rows', view));
  });
  const ctx = { engine, server, streams, search, preloader, prefetch, library, downloads, settings, cache, downloadDir: null, browse, titles, metadata, media, share: noShare, social, relay, reach, watchable };
  ctx.startBackground = () => downloads.start();
  return ctx;
}
