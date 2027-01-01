// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The torrent engine: a WebTorrent client behind a small facade. Every torrent starts with
// nothing selected; playback, the queue, and preloads select only the files they need. Limits
// (download, upload, peers) follow the settings as they change.

import { EventEmitter } from 'node:events';
import { Buffer } from 'node:buffer';
import { fileKind, sortFiles } from '../shared/files.js';
import { dialWide, PENDING_CONNECTS, quickConnect, quickKeys, quickRamp } from './swarm.js';
import { TorrentStorage } from './torrent-storage.js';
import { EngineError } from './engine-error.js';

export { EngineError };

/** Public trackers added to magnet links so sparse links still find peers. */
export const EXTRA_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.demonii.com:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://exodus.desync.com:6969/announce',
];
/**
 * How long a magnet link may take to find its metadata. Only the metadata: checking data
 * already on disk afterwards is local work and never times out.
 */
const METADATA_TIMEOUT_MS = 90_000;
/** How many torrents are kept in the Open page's "opened this session" list. */
const MAX_ENTRIES = 200;
const MAGNET_RE = /^magnet:\?/i;
const HTTP_RE = /^https?:\/\//i;
/** Torrents added for the app's own purposes, not the user's: never uploaded, dropped if unused. */
const BACKGROUND_ORIGINS = new Set(['preload', 'prefetch', 'offline-probe']);
/** Peers a torrent uploads to at once (WebTorrent's default). */
const UPLOAD_SLOTS = 10;

let nextId = 1;

/** One added torrent. */
class Entry {
  constructor({ source, origin }) {
    this.id = nextId++;
    this.source = source;
    this.origin = origin;
    this.infoHash = null;
    this.torrent = null;
    this.ready = false;
    this.error = null;
    /** Resolves with the entry (or the duplicate it turned out to be) once the metadata is known. */
    this.readyPromise = null;
    /** Whether the metadata is known (from a peer, a .torrent file, or saved resume data). */
    this.metadataKnown = false;
    /** `deadline(ms)` restarts the metadata timeout; `deadline(null)` clears it. */
    this.deadline = () => {};
    this.timer = null;
    /** What the metadata timeout says instead of its usual message (the web app's: patience.js). */
    this.timeoutMessage = null;
    this.addedAt = Date.now();
    this.lastUsedAt = Date.now();
    /** File indexes the background downloader selected. */
    this.bgSelected = new Set();
    /** Whether the user asked for it (Open, Play, Queue); preloads and prefetches are unclaimed until then. */
    this.claimed = !BACKGROUND_ORIGINS.has(origin);
    this.completedAt = null;
    this.pausedForSeeding = false;
    this.pausedForPrefetch = false;
  }

  get name() {
    return this.torrent?.name ?? this.torrent?.infoHash ?? this.infoHash ?? 'torrent';
  }

  /**
   * The user asked for it (to play, open or queue): it is theirs now. A preload or prefetch was
   * added never to upload; from here it uploads like any torrent watched (BitTorrent peers send
   * to those who send back).
   */
  claim() {
    this.claimed = true;
    if (BACKGROUND_ORIGINS.has(this.origin)) this.origin = 'user';
    const t = this.torrent;
    if (t && !t.destroyed && t._rechokeNumSlots === 0) t._rechokeNumSlots = UPLOAD_SLOTS;
  }

  /**
   * Reconnects a torrent that was paused (quieted after a watch, or a parked prefetch). A
   * paused torrent drops the peers it hears of, so it also asks its trackers and the DHT for
   * peers again at once, rather than at the next scheduled announce (up to 15 minutes away).
   */
  wake() {
    const t = this.torrent;
    if (!t || t.destroyed || !t.paused) return;
    this.pausedForSeeding = false;
    this.pausedForPrefetch = false;
    t.resume();
    if (this.startDiscovery) {
      this.startDiscovery();
      this.startDiscovery = null;
      return;
    }
    try {
      t.discovery?.tracker?.update?.();
    } catch {
      // no trackers
    }
    try {
      if (typeof t.discovery?._dhtAnnounce === 'function') t.discovery._dhtAnnounce();
    } catch {
      // no DHT
    }
  }
}

export class Engine extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.downloadDir
   * @param {import('./settings.js').SettingsStore} opts.settings
   * @param {string[]} [opts.trackers] added to every torrent
   * @param {boolean} [opts.webrtc] meet peers over WebRTC too
   */
  constructor({ downloadDir, legacyDir = null, legacyHashes = new Set(), settings, resume = null,
    trackers = EXTRA_TRACKERS, webrtc = false, utp = true }) {
    super();
    /** Trackers added to every torrent (the web app's are WebSocket trackers). */
    this.trackers = trackers;
    /** Whether peers are also met over WebRTC, through WebSocket trackers. */
    this.webrtc = webrtc;
    this.utp = utp;
    this.downloadDir = downloadDir;
    this.legacyHashes = legacyHashes;
    this.storage = TorrentStorage ? new TorrentStorage({ downloadDir, legacyDir, legacyHashes, resume }) : null;
    this.settings = settings;
    /** @type {import('./resume.js').ResumeStore|null} saved metadata and piece maps */
    this.resume = resume;
    /** Adds in progress, by info hash, so two adds of one torrent share one. */
    this.adding = new Map();
    this.storageRemovals = new Map();
    this.cacheRevision = 0;
    this.client = null;
    this.WebTorrent = null;
    this.parseTorrent = null;
    this.toMagnetURI = null;
    /** @type {Map<number, Entry>} */
    this.entries = new Map();
    this.debug = Boolean(process.env.TORRENTPLAYER_DEBUG) || process.argv.includes('--smoke') || process.argv.includes('--dev');
  }

  async start() {
    await this.storage?.clearImportTemps();
    const [{ default: WebTorrent }, pt, { default: Peer }, { default: Wire }] = await Promise.all([
      import('webtorrent'),
      import('parse-torrent'),
      import('webtorrent/lib/peer.js'),
      import('bittorrent-protocol'),
    ]);
    guardHandshake(Peer);
    quickConnect(Peer);
    if (!quickKeys(Wire)) console.error('[engine] encrypted connections keep the slow key exchange');
    this.WebTorrent = WebTorrent;
    this.parseTorrent = pt.default;
    this.toMagnetURI = pt.toMagnetURI;
    this.settings.on('change', (next) => this.applySettings(next));
    return this.#createClient();
  }

  #createClient() {
    const s = this.settings.settings;
    const incoming = s.network.incomingPeers;
    const client = new this.WebTorrent({
      // The peer limit counts connected peers only; each torrent keeps it (dialWide).
      maxConns: s.bandwidth.peerLimit + PENDING_CONNECTS,
      downloadLimit: s.bandwidth.downloadLimitKib > 0 ? s.bandwidth.downloadLimitKib * 1024 : -1,
      uploadLimit: s.bandwidth.uploadLimitKib > 0 ? s.bandwidth.uploadLimitKib * 1024 : -1,
      torrentPort: incoming.enabled && incoming.port > 0 ? incoming.port : 0,
      natUpnp: incoming.enabled && incoming.upnp,
      natPmp: incoming.enabled && incoming.upnp,
      dht: true,
      lsd: true,
      utp: this.utp,
      utPex: true,
      tracker: this.webrtc ? {} : { wrtc: false },
      userAgent: 'Torflix/0.38.0',
    });
    this.client = client;
    client.on('error', (err) => this.#onClientError(client, err));
    return new Promise((resolve) => {
      if (client.listening) resolve();
      else client.once('listening', resolve);
      // Do not hold start-up hostage to a slow port bind.
      setTimeout(resolve, 3000);
    });
  }

  /**
   * WebTorrent reports failures of the whole client (a DHT or listening socket it could not
   * open, for example) as `error` events, and destroys itself after some of them. They are
   * passed on as `client-error`: an `error` event nobody listens for would crash the main
   * process. A destroyed client is replaced, so the app keeps working.
   */
  #onClientError(client, err) {
    const message = err?.message ?? String(err);
    console.error('[engine] client error:', message);
    if (client !== this.client || this.stopping) return;
    const restarting = client.destroyed === true;
    this.emit('client-error', { message, restarting });
    if (restarting) this.#restart(message).catch((e) => console.error('[engine] restart failed:', e?.message ?? e));
  }

  async #restart(reason) {
    if (this.restarting) return;
    this.restarting = true;
    try {
      const lost = [...this.entries.values()];
      this.entries.clear();
      for (const e of lost) {
        e.deadline(null);
        this.emit('removed', e);
      }
      await new Promise((r) => setTimeout(r, 1000));
      if (this.stopping) return;
      await this.#createClient();
      console.error(`[engine] restarted after: ${reason}`);
      this.emit('restarted', { reason, lost: lost.filter((e) => e.claimed).length });
    } finally {
      this.restarting = false;
    }
  }

  applySettings(s) {
    if (!this.client) return;
    this.client.throttleDownload(s.bandwidth.downloadLimitKib > 0 ? s.bandwidth.downloadLimitKib * 1024 : -1);
    this.client.throttleUpload(s.bandwidth.uploadLimitKib > 0 ? s.bandwidth.uploadLimitKib * 1024 : -1);
    this.client.maxConns = s.bandwidth.peerLimit + PENDING_CONNECTS;
  }

  /** The info hash a magnet link or `.torrent` file names, lowercase hex, or null. */
  async infoHashOf(source, bytes) {
    try {
      const parsed = await this.parseTorrent(bytes ? Buffer.from(bytes) : source);
      return parsed?.infoHash?.toLowerCase() ?? null;
    } catch {
      return null;
    }
  }

  byInfoHash(infoHash) {
    if (!infoHash) return null;
    for (const e of this.entries.values()) if (e.infoHash === infoHash) return e;
    return null;
  }

  bySource(source) {
    for (const e of this.entries.values()) if (e.source === source) return e;
    return null;
  }

  get(id) {
    return this.entries.get(id) ?? null;
  }

  /**
   * Adds a torrent (magnet link, http(s) link to a `.torrent` file, or `.torrent` bytes) and
   * resolves with its entry once the metadata is known. A torrent already added is reused.
   */
  async add(source, { bytes = null, origin = 'user', infoHash = null, timeoutMs = METADATA_TIMEOUT_MS, offlineOnly = false } = {}) {
    if (!this.client) throw new EngineError('engine', 'The torrent engine is not running.');
    if (this.client.destroyed || this.restarting) throw new EngineError('engine', 'The torrent engine is restarting after a network error; try again in a moment.');
    if (!bytes && !(MAGNET_RE.test(source) || HTTP_RE.test(source))) {
      throw new EngineError('invalidLink', 'Enter a magnet link or an http(s) link to a .torrent file.');
    }
    // Use the metadata or magnet's full hash for identity and storage, including when the
    // caller supplied an indexer's hint. HTTP links may use a matching cached description.
    const hint = typeof infoHash === 'string' ? infoHash.toLowerCase() : null;
    const givenHash = bytes || MAGNET_RE.test(source) ? await this.infoHashOf(source, bytes) : null;
    if (hint && givenHash && hint !== givenHash) throw new EngineError('torrent', 'This link names a different torrent.');
    const lookupHash = givenHash ?? hint;
    if (lookupHash) {
      const removal = this.storageRemovals.get(lookupHash);
      if (removal) await removal.catch(() => {});
      const open = this.#reuse(this.byInfoHash(lookupHash), origin, timeoutMs);
      if (open) return open;
      if (this.adding.has(lookupHash)) return this.#afterAdding(lookupHash, origin, timeoutMs);
    }
    const saved = lookupHash ? this.resume?.load(lookupHash) : null;
    if (!bytes && HTTP_RE.test(source)) {
      const known = this.bySource(source);
      if (known && (!hint || known.infoHash === hint)) {
        const open = this.#reuse(known, origin, timeoutMs);
        if (open) return open;
      }
      if (saved?.torrentFile && await this.infoHashOf(null, saved.torrentFile) === lookupHash) {
        // Its matching metadata was saved: the link's own lookup is not needed.
        bytes = saved.torrentFile;
      } else if (offlineOnly) {
        throw new EngineError('notDownloaded', 'The torrent metadata is unavailable offline.');
      } else {
        // A link to a .torrent file, or (some indexes' download links) a redirect to a
        // magnet link. Resolved here: the engine's own fetch cannot follow a magnet redirect.
        const resolved = await resolveRemote(source);
        if (resolved.magnet) source = resolved.magnet;
        else bytes = resolved.bytes;
      }
    }
    const hash = givenHash ?? await this.infoHashOf(source, bytes);
    const storage = this.storagePath(hash);
    if (!hash || (this.storage && !storage)) throw new EngineError('torrent', 'This link has no supported torrent hash.');
    if (hint && hint !== hash) throw new EngineError('torrent', 'This link names a different torrent.');
    while (this.storageRemovals.has(hash)) await this.storageRemovals.get(hash).catch(() => {});
    const existing = this.#reuse(this.byInfoHash(hash), origin, timeoutMs);
    if (existing) return existing;
    if (this.adding.has(hash)) return this.#afterAdding(hash, origin, timeoutMs);

    const entry = new Entry({ source: bytes ? `magnet:?xt=urn:btih:${hash}` : source, origin });
    entry.infoHash = hash;
    const pending = (async () => {
      await this.storage?.prepare(storage);
      const metadata = await this.#resumeMetadata(hash, storage, saved ?? this.resume?.load(hash));
      if (offlineOnly && !metadata) throw new EngineError('notDownloaded', 'The torrent metadata is unavailable offline.');
      if (BACKGROUND_ORIGINS.has(origin)) entry.hadStoredFiles = await this.storage?.hasFiles(storage);
      const torrentId = metadata?.torrentFile ?? (bytes ? Buffer.from(bytes) : source);
      return this.#create(entry, torrentId, timeoutMs, storage, offlineOnly, metadata?.bitfield);
    })();
    this.adding.set(hash, pending);
    pending.catch(() => {}).finally(() => this.adding.get(hash) === pending && this.adding.delete(hash));
    return pending;
  }

  /** What a second caller of a torrent being added gets: the same torrent, claimed if theirs. */
  async #afterAdding(hash, origin, timeoutMs) {
    const entry = await this.adding.get(hash);
    return this.#reuse(entry, origin, timeoutMs) ?? entry;
  }

  /** An entry already added, claimed for its new caller; null if there is none. */
  #reuse(existing, origin, timeoutMs) {
    if (!existing) return null;
    existing.lastUsedAt = Date.now();
    if (!BACKGROUND_ORIGINS.has(origin)) existing.claim();
    // Protect the preview from a search reset while both callers await metadata.
    // Preloader.cancel owns cleanup from here, even if cancelled before ready.
    if (origin === 'preload' && existing.origin === 'prefetch') existing.origin = 'preload';
    // What the bridge fetched for a tab (bridge.js) and its owner now opens is the owner's.
    if (existing.origin === 'bridge' && origin !== 'bridge' && !BACKGROUND_ORIGINS.has(origin)) existing.origin = origin;
    // A parked prefetch is wanted again (to play, queue, or preload): reconnect it.
    if (origin !== 'prefetch' && existing.pausedForPrefetch) existing.wake();
    if (existing.ready) return existing;
    if (existing.error) return Promise.reject(existing.error);
    // A second caller gets its own full wait; the torrent is kept as long as someone waits.
    existing.deadline(timeoutMs);
    return existing.readyPromise;
  }

  storagePath(infoHash) {
    return this.storage?.storagePath(infoHash) ?? null;
  }

  async flatCacheRoots(hash, metadataKnown = false) {
    return this.storage?.flatCacheRoots(hash, metadataKnown) ?? [];
  }

  /** On the first cache scan, upgrade older downloads even if they are never replayed. */
  async migrateLegacyStorage() {
    if (!this.storage || !this.legacyHashes.size || !this.parseTorrent) return;
    this.legacyMigration ??= (async () => {
      for (const hash of this.legacyHashes) {
        if (this.storageBusy(hash)) continue;
        await this.#removeStorage(hash, () =>
          this.#resumeMetadata(hash, this.storagePath(hash), this.resume?.load(hash))
        ).catch((error) => {
          console.warn('[engine] could not move an older cached download:', error.code ?? error.name);
        });
      }
    })();
    await this.legacyMigration;
  }

  storageBusy(infoHash) {
    return this.adding.has(infoHash) || this.storageRemovals.has(infoHash) || Boolean(this.byInfoHash(infoHash));
  }

  /** Reuse the piece map only while the managed files and their volume match. */
  async #resumeMetadata(hash, storage, saved) {
    if (!saved?.torrentFile) return null;
    let parsed;
    try {
      parsed = await this.parseTorrent(saved.torrentFile);
      if (parsed?.infoHash?.toLowerCase() !== hash) return null;
    } catch {
      return null;
    }
    this.storage?.checkFiles(parsed.files ?? []);
    const imported = await this.storage?.importFlatCache(hash, storage, parsed);
    if (imported) this.cacheRevision++;
    const unchanged = !imported && saved.fingerprint &&
      saved.fingerprint === await this.storage?.fingerprint(storage, parsed.files ?? []);
    return { torrentFile: saved.torrentFile, bitfield: unchanged ? saved.bitfield : null };
  }

  #create(entry, torrentId, timeoutMs, storage, offlineOnly, bitfield) {
    const opts = {
      ...(this.storage?.options(storage) ?? { path: this.downloadDir }),
      deselect: true,
      paused: offlineOnly,
      strategy: 'sequential',
      maxWebConns: 4,
      announce: this.trackers,
      storeCacheSlots: 20,
      bitfield,
      destroyStoreOnDestroy: false,
      uploads: BACKGROUND_ORIGINS.has(entry.origin) ? false : UPLOAD_SLOTS,
    };
    const torrent = this.client.add(torrentId, opts);
    if (offlineOnly) {
      // WebTorrent still announces paused torrents. Defer discovery until an online caller
      // wakes the entry, while allowing the local piece check to run normally.
      const start = torrent._startDiscovery;
      torrent._startDiscovery = () => {
        // The completion and teardown paths expect a discovery object.
        torrent.discovery = { complete() {}, destroy: (done) => done() };
      };
      entry.startDiscovery = () => {
        torrent.discovery = null;
        torrent._startDiscovery = start;
        torrent._startDiscovery();
      };
    }
    dialWide(torrent, () => this.settings.settings.bandwidth.peerLimit);
    torrent.on('wire', (wire) => quickRamp(wire));
    entry.torrent = torrent;
    this.resume?.track(torrent);
    // WebTorrent emits `metadata` right before it checks the data on disk, synchronously.
    torrent.once('metadata', () => {
      try {
        this.storage?.checkFiles(torrent.files);
      } catch (err) {
        torrent.emit('error', err);
        if (!torrent.destroyed) torrent.destroy({ destroyStore: false });
        return;
      }
      entry.metadataKnown = true;
      clearTimeout(entry.timer);
      entry.timer = null;
      // Nothing of it on disk and no piece map: there is nothing to check. An empty startup
      // piece map makes WebTorrent skip hashing (else it reads every piece and fails each).
      if (!bitfield && !this.storage?.anyFileOnDisk(torrent)) torrent._hasStartupBitfield = true;
    });
    entry.addedAt = Date.now();
    this.entries.set(entry.id, entry);
    this.#trimEntries();
    this.emit('added', entry);
    const log = (what, extra = '') => this.debug && console.log(`[engine] ${entry.infoHash?.slice(0, 8) ?? entry.id} ${what} +${Date.now() - entry.addedAt}ms ${extra}`);

    let settled = false;
    entry.readyPromise = new Promise((resolve, reject) => {
      const finish = (err, result = entry) => {
        if (settled) return;
        settled = true;
        entry.deadline(null);
        if (err) {
          entry.error = err;
          reject(err);
        } else resolve(result);
      };
      entry.deadline = (ms) => {
        clearTimeout(entry.timer);
        entry.timer = null;
        if (ms === null || settled || entry.metadataKnown) return;
        entry.timer = setTimeout(() => {
          if (entry.ready || settled) return;
          log('metadata timed out', `(${torrent.numPeers} peers, ${torrent._peersLength ?? 0} seen)`);
          finish(new EngineError('timeout', entry.timeoutMessage ?? 'No peers answered with the torrent’s details. Check the link, or try again later.'));
          // Without metadata nothing was written: never delete what may be on disk.
          this.remove(entry, { destroyStore: false }).catch(() => {});
        }, ms);
      };
      torrent.once('ready', () => {
        // WebTorrent destroys a duplicate and hands back the first one; keep the survivor.
        const dup = [...this.entries.values()].find((e) => e !== entry && e.infoHash === torrent.infoHash && e.ready);
        if (dup) {
          this.entries.delete(entry.id);
          dup.lastUsedAt = Date.now();
          if (!BACKGROUND_ORIGINS.has(entry.origin)) dup.claim();
          return finish(null, dup);
        }
        entry.infoHash = torrent.infoHash;
        entry.ready = true;
        log('ready', `${torrent.name} (${torrent.files.length} files)`);
        this.emit('ready', entry);
        finish();
      });
      torrent.once('error', (err) => {
        this.entries.delete(entry.id);
        log('error', err?.message);
        // A `.torrent` link whose hash was unknown may name a torrent already open.
        const dup = /duplicate torrent ([0-9a-f]{40})/i.exec(err?.message ?? '');
        const existing = dup ? this.byInfoHash(dup[1].toLowerCase()) : null;
        if (existing) {
          existing.lastUsedAt = Date.now();
          if (!BACKGROUND_ORIGINS.has(entry.origin)) existing.claim();
          if (existing.ready) return finish(null, existing);
          existing.readyPromise.then((e) => finish(null, e), (e) => finish(e));
          return;
        }
        finish(new EngineError('torrent', friendly(err)));
      });
      torrent.once('close', () => {
        if (settled) return;
        this.entries.delete(entry.id);
        log('closed before ready');
        finish(new EngineError('torrent', 'The torrent was removed before it was ready.'));
      });
      entry.deadline(timeoutMs);
    });
    entry.readyPromise.catch(() => {});
    if (this.debug) {
      torrent.once('infoHash', () => log('infoHash'));
      torrent.once('metadata', () => log('metadata'));
      torrent.on('warning', (w) => log('warning', w?.message));
      torrent.on('wire', (_w, addr) => log('peer', addr ?? ''));
      torrent.on('noPeers', (kind) => log('noPeers', kind));
    }
    torrent.on('error', (err) => {
      this.emit('torrent-error', entry, err);
    });
    torrent.on('warning', () => {});
    torrent.on('done', () => {
      entry.completedAt = Date.now();
    });
    return entry.readyPromise;
  }

  #trimEntries() {
    if (this.entries.size <= MAX_ENTRIES) return;
    const idle = [...this.entries.values()]
      .filter((e) => e.origin === 'preload' || (!e.claimed && e.bgSelected.size === 0))
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    for (const e of idle.slice(0, this.entries.size - MAX_ENTRIES)) {
      this.remove(e, { destroyStore: !e.claimed && e.origin !== 'offline-probe' }).catch(() => {});
    }
  }

  /** File summaries in the order used by torrent indices. */
  #fileSummaries(entry) {
    if (!entry.ready) return [];
    return entry.torrent.files.map((f, index) => ({ index, path: f.path.replace(/\\/g, '/'), length: f.length, kind: fileKind(f.path) }));
  }

  /** Files for the picker, playable first and then in natural name order. */
  files(entry) {
    return sortFiles(this.#fileSummaries(entry));
  }

  file(entry, index) {
    const f = entry.torrent?.files?.[index];
    if (!f) throw new EngineError('noSuchFile', 'That file is not in the torrent.');
    return f;
  }

  /** A magnet link that adds the torrent again, with up to 20 of its trackers. */
  magnetOf(entry) {
    const t = entry.torrent;
    try {
      return this.toMagnetURI({ infoHash: t.infoHash, name: t.name, announce: (t.announce ?? []).slice(0, 20) });
    } catch {
      return `magnet:?xt=urn:btih:${t.infoHash}`;
    }
  }

  summary(entry) {
    const t = entry.torrent;
    return {
      id: entry.id,
      name: t.name ?? entry.infoHash,
      infoHash: entry.infoHash,
      totalLength: t.length ?? 0,
      files: this.files(entry),
      magnet: this.magnetOf(entry),
    };
  }

  details(entry) {
    const t = entry.torrent;
    const announce = t.announce ?? [];
    const created = t.created instanceof Date ? t.created.getTime() : null;
    return {
      infoHash: entry.infoHash,
      files: this.#fileSummaries(entry),
      pieceLength: t.pieceLength,
      totalLength: t.length,
      udpTrackers: announce.filter((u) => u.startsWith('udp:')).length,
      httpTrackers: announce.filter((u) => /^https?:/.test(u)).length,
      webSeeds: (t.urlList ?? []).length,
      private: typeof t.private === 'boolean' ? t.private : null,
      comment: typeof t.comment === 'string' ? t.comment.slice(0, 500) : null,
      createdBy: typeof t.createdBy === 'string' ? t.createdBy.slice(0, 200) : null,
      createdMs: created,
    };
  }

  /** Every entry the user asked for, most recent first (the Open page's list, Files). */
  list() {
    return [...this.entries.values()]
      .filter((e) => e.ready && e.claimed)
      .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
      .map((e) => this.summary(e));
  }

  /** Cache cleanup and reopening the same hash must never run together. */
  async #removeStorage(infoHash, action) {
    const operation = Promise.resolve().then(action);
    this.storageRemovals.set(infoHash, operation);
    try {
      return await operation;
    } finally {
      if (this.storageRemovals.get(infoHash) === operation) this.storageRemovals.delete(infoHash);
    }
  }

  async removeCachedStorage(infoHash, beforeRemove = () => true, inspect = null) {
    const directory = this.storagePath(infoHash);
    if (!directory || this.storageBusy(infoHash)) return false;
    return this.#removeStorage(infoHash, () => this.storage.remove(directory, beforeRemove, inspect, () => {
      this.cacheRevision++;
    }));
  }

  async remove(entry, { destroyStore = false } = {}) {
    if (!this.entries.delete(entry.id)) return;
    entry.deadline(null);
    const t = entry.torrent;
    if (!t || t.destroyed) return;
    await this.#removeStorage(entry.infoHash, async () => {
      // Metadata is shared across download folders. Another folder can still hold valid
      // offline bytes even when this folder's copy goes away.
      if (destroyStore) await this.resume?.saveMetadata(t).catch(() => {});
      else await this.resume?.saveBitfield(t).catch(() => {});
      if (destroyStore && BACKGROUND_ORIGINS.has(entry.origin) &&
          (entry.hadStoredFiles || this.keepPreviewStorage?.(entry))) destroyStore = false;
      await new Promise((resolve) => this.client.remove(t, { destroyStore }, () => resolve()));
      if (destroyStore) this.cacheRevision++;
    });
    this.emit('removed', entry);
  }

  /** Total transfer rates of every torrent. */
  totals() {
    if (!this.client) return { downloadBps: 0, uploadBps: 0 };
    return { downloadBps: this.client.downloadSpeed, uploadBps: this.client.uploadSpeed };
  }

  /** Stops every torrent (quit). Waits for the client, since exiting while it lives crashes. */
  async destroy() {
    this.stopping = true;
    if (!this.client) return true;
    if (this.client.destroyed) return false;
    const t0 = Date.now();
    const count = this.client.torrents.length;
    // The piece maps first, so next time nothing on disk is hashed again.
    const saved = await this.resume?.flush(this.client.torrents);
    const closed = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 10_000);
      this.client.destroy((err) => {
        clearTimeout(timer);
        resolve(!err);
      });
    });
    if (this.debug) console.log(`[engine] destroyed ${count} torrents in ${Date.now() - t0} ms`);
    this.client = null;
    return closed && saved !== false;
  }
}

const MAX_TORRENT_BYTES = 10 * 1024 * 1024;
const MAX_REDIRECTS = 4;

/**
 * Fetches an http(s) torrent link: `{ magnet }` when it redirects to a magnet link (as some
 * indexes' download links do), else `{ bytes }` of the `.torrent` file.
 */
export async function resolveRemote(url) {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let res;
    try {
      res = await fetch(current, {
        redirect: 'manual',
        signal: AbortSignal.timeout(20_000),
        headers: { Accept: 'application/x-bittorrent, */*', 'User-Agent': 'Torflix/0.38.0' },
      });
    } catch (err) {
      throw new EngineError('fetch', 'The .torrent file could not be fetched from that link.');
    }
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) throw new EngineError('fetch', 'The link redirected nowhere.');
      if (MAGNET_RE.test(location)) return { magnet: location };
      let next;
      try {
        next = new URL(location, current).toString();
      } catch {
        throw new EngineError('fetch', 'The link redirected to an invalid address.');
      }
      if (!HTTP_RE.test(next)) throw new EngineError('fetch', 'The link redirected to an unsupported address.');
      current = next;
      continue;
    }
    if (!res.ok) throw new EngineError('fetch', `The link answered ${res.status}.`);
    const length = Number(res.headers.get('content-length') ?? 0);
    if (length > MAX_TORRENT_BYTES) throw new EngineError('tooLarge', 'That .torrent file is too large.');
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > MAX_TORRENT_BYTES) throw new EngineError('tooLarge', 'That .torrent file is too large.');
    const text = buf.subarray(0, 64).toString('latin1');
    if (MAGNET_RE.test(text.trim())) return { magnet: buf.toString('utf8').trim() };
    if (!text.startsWith('d')) throw new EngineError('invalidLink', 'That link is not a .torrent file.');
    return { bytes: buf };
  }
  throw new EngineError('fetch', 'The link redirected too many times.');
}

/**
 * WebTorrent sends its handshake when an encrypted connection's own finishes, even when the peer
 * was destroyed in between (downloads.js drops a torrent's peers once nothing watches it), and
 * then reads the swarm the peer no longer has: an uncaught TypeError that ends the process. Seen
 * when a stream stopped during an incoming connection. A destroyed peer has nothing to send.
 */
export function guardHandshake(Peer) {
  const handshake = Peer.prototype.handshake;
  if (typeof handshake !== 'function' || handshake.guarded) return;
  Peer.prototype.handshake = function guardedHandshake() {
    if (!this.swarm || !this.wire) return;
    return handshake.call(this);
  };
  Peer.prototype.handshake.guarded = true;
}

function friendly(err) {
  const m = err?.message ?? String(err);
  if (/Invalid torrent identifier/i.test(m)) return 'That is not a torrent: paste a magnet link or a link to a .torrent file.';
  if (/ENOTFOUND|ECONNREFUSED|fetch failed|getaddrinfo/i.test(m)) return 'The .torrent file could not be fetched from that link.';
  if (/ENOSPC/i.test(m)) return 'The download folder is out of space.';
  if (/EACCES|EPERM/i.test(m)) return 'The download folder cannot be written to.';
  return m;
}
