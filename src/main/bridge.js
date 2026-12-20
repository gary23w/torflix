// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The bridge: Torflix on a computer fetching a torrent for Torflix in a browser tab.
//
// A tab reaches WebRTC peers only, so a film nobody in its reach has cannot play there,
// however well seeded it is among ordinary peers. This computer reaches those peers. With the
// bridge on, it waits in the bridge swarm (../shared/bridge-swarm.js); a tab asks it for a
// torrent; it decides alone whether to serve (below), joins that torrent's ordinary swarm,
// downloads the video asked for and is, to the tab, a WebRTC peer that has it. Nothing passes
// through a server: the WebSocket trackers carry the two handshakes and no more.
//
// What it checks, in this order, and the word it answers with when it refuses:
//
//   off         the bridge is switched off
//   notReady    the service's signer key or blocklist has not been read yet (or not for a day)
//   malformed, expired, passExpired, notMember, signature
//               the ask is not a member's (../shared/social/pass.js): a pass is Torflix
//               Social's signed word, good for a day, that the address is a member in good
//               standing; nothing is asked of a server for it
//   blocked     the torrent is on the blocklist the service signs
//   slowDown    this member asked too often this hour
//   dayUsed     this computer has fetched its day's allowance for others
//   memberUsed  this member has had their share of it today
//   busy        it is fetching as many torrents for others as it does at once
//
// What it fetched it keeps sharing like anything watched here (downloads.js), so the next tab
// finds it seeded, until its own disk allowance is full; then the one unused longest goes.
// A torrent its owner then opens, plays or queues is theirs from there (engine.js) and is
// never deleted by the bridge.

import { EventEmitter } from 'node:events';
import { joinBridgeSwarm } from '../shared/bridge-swarm.js';
import { checkAsk, readBlocklist, sha256Hex } from '../shared/social/pass.js';
import { fileKind } from '../shared/files.js';

const GB = 1024 ** 3;
/** How long a tab has to take over the connection it asked on, once told it may. */
const PIPE_WAIT_MS = 10_000;
/** Torrents fetched for others at once. */
export const MAX_SESSIONS = 3;
/** A torrent no tab is connected to, and nobody asked for, this long is no longer fetched. */
export const IDLE_MS = 3 * 60_000;
/** Asks one member may make of this bridge in an hour (each seek far ahead is one). */
export const ASKS_AN_HOUR = 60;
const TICK_MS = 5000;
const FIRST_MESSAGE_MS = 10_000;
const DETAILS_TIMEOUT_MS = 60_000;
const SIGNER_KEEP_MS = 6 * 3600_000;
const BLOCKLIST_EVERY_MS = 3600_000;
/** A blocklist older than this is not trusted to be current: nothing is fetched until a new one is read. */
const BLOCKLIST_GOOD_MS = 24 * 3600_000;
const SAVE_EVERY_MS = 30_000;
const KEPT_TORRENTS = 200;
/** Pieces at the start of what was asked for that are fetched before the rest. */
const FIRST_PIECES = 8;

const day = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * The pieces to fetch for an ask: from `piece` to the end of the file it is in, or the whole
 * of the largest video.
 * @returns {{start: number, end: number}|null}
 */
export function rangeFor(torrent, piece) {
  const files = torrent.files ?? [];
  if (files.length === 0) return null;
  const count = torrent.pieces?.length ?? 0;
  const span = (f) => ({ start: f._startPiece ?? Math.floor(f.offset / torrent.pieceLength), end: f._endPiece ?? Math.floor((f.offset + f.length - 1) / torrent.pieceLength) });
  if (Number.isInteger(piece) && piece >= 0 && piece < count) {
    const file = files.find((f) => f.length > 0 && piece >= span(f).start && piece <= span(f).end);
    if (file) return { start: piece, end: span(file).end };
  }
  const videos = files.filter((f) => f.length > 0 && fileKind(f.path ?? f.name ?? '') === 'video');
  const file = (videos.length > 0 ? videos : files).reduce((a, b) => (b.length > a.length ? b : a));
  return span(file);
}

export class Bridge extends EventEmitter {
  /**
   * @param {object} opts
   * @param {import('./engine.js').Engine} opts.engine
   * @param {import('./settings.js').SettingsStore} opts.settings
   * @param {import('./store.js').JsonStore} opts.store what was fetched, and today's count
   * @param {() => string} opts.serviceOf Torflix Social's address (its signer key and blocklist)
   * @param {string[]} opts.trackers WebSocket trackers
   * @param {import('./pipes.js').Pipes} [opts.pipes] joins connections the engine does not
   *   speak to it: where given, a connection an ask came on can become the tab's connection
   * @param {boolean} [opts.remote] the bridge swarm is joined elsewhere (the TV app's WebView,
   *   android/tv-bridge.js), which brings each ask here through `answer`
   */
  constructor({ engine, settings, store, serviceOf, trackers, join = joinBridgeSwarm, pipes = null, remote = false, fetchImpl = (...a) => fetch(...a), now = Date.now }) {
    super();
    this.pipes = pipes;
    this.remote = remote;
    this.running = false;
    /** Asks said yes to and not fetched yet (`answer`): id -> verdict. */
    this.accepted = new Map();
    this.engine = engine;
    this.settings = settings;
    this.store = store;
    this.serviceOf = serviceOf;
    this.trackers = trackers;
    this.join = join;
    this.fetch = fetchImpl;
    this.now = now;
    const saved = store.loadSync();
    /** `{ day, bytes, members: {address: bytes}, torrents: {infoHash: lastUsedAt} }` */
    this.state = { day: day(now()), bytes: 0, members: {}, torrents: {}, ...saved };
    this.signer = { key: null, at: -Infinity };
    this.blocklist = { hashes: null, at: -Infinity, asked: -Infinity };
    /** Torrents being fetched for tabs: info hash -> `{ entry, members, askedAt, activeAt, seen, range }`. */
    this.sessions = new Map();
    /** Asks this hour, by member. */
    this.asks = new Map();
    this.swarm = null;
    this.joining = null;
    this.timer = null;
    this.savedAt = -Infinity;
  }

  get limits() {
    return this.settings.settings.bridge;
  }

  get on() {
    return Boolean((this.engine.webrtc || this.remote) && this.limits.enabled && this.serviceOf());
  }

  /** Follows the switch in Settings from here on. */
  start() {
    this.settings.on('change', () => this.#apply());
    this.#apply();
    // What was fetched before stays shared: added again (its saved details make that cheap).
    setTimeout(() => this.#restore().catch(() => {}), 20_000).unref?.();
  }

  async stop() {
    clearInterval(this.timer);
    this.timer = null;
    this.running = false;
    this.swarm?.leave();
    this.swarm = null;
    for (const hash of [...this.sessions.keys()]) this.#end(hash);
    await this.store.save(this.state);
  }

  #apply() {
    if (this.on && !this.running) {
      this.running = true;
      this.timer ??= setInterval(() => this.tick().catch(() => {}), TICK_MS);
      this.timer.unref?.();
      this.refresh().catch(() => {});
    } else if (!this.on && this.running) {
      this.running = false;
      for (const hash of [...this.sessions.keys()]) this.#end(hash);
    }
    if (this.remote) return;
    if (this.on && !this.swarm && !this.joining) {
      this.joining = this.join({ trackers: this.trackers, offers: 0, onPeer: (ch) => this.take(ch) })
        .then((swarm) => {
          if (this.on) this.swarm = swarm;
          else swarm.leave();
        })
        .catch(() => {})
        .finally(() => (this.joining = null));
    } else if (!this.on && this.swarm) {
      this.swarm.leave();
      this.swarm = null;
    }
  }

  /** Reads the service's signer key and blocklist when they are due. */
  async refresh() {
    const service = this.serviceOf();
    if (!service) return;
    const get = async (path) => {
      const res = await this.fetch(`${service.replace(/\/+$/, '')}/v1/social${path}`, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`${path}: ${res.status}`);
      return res.json();
    };
    const at = this.now();
    if (at - this.signer.at > SIGNER_KEEP_MS) {
      try {
        const { key } = await get('/signer');
        if (typeof key === 'string') this.signer = { key, at };
      } catch {
        // asked again at the next tick that is due
      }
    }
    if (this.signer.key && at - this.blocklist.asked > BLOCKLIST_EVERY_MS) {
      this.blocklist.asked = at;
      try {
        const hashes = await readBlocklist(await get('/blocklist'), this.signer.key);
        if (hashes) {
          this.blocklist = { hashes, at, asked: at };
          await this.#dropBlocked();
        }
      } catch {
        // the one read before stands, while it is good
      }
    }
  }

  async #blocked(infoHash) {
    return this.blocklist.hashes.has(await sha256Hex(infoHash));
  }

  /** Whether to serve an ask: `{ ok: true, address, infoHash, piece }` or `{ ok: false, why }`. */
  async consider(ask) {
    const no = (why) => ({ ok: false, why });
    if (!this.on) return no('off');
    const at = this.now();
    if (!this.signer.key || !this.blocklist.hashes || at - this.blocklist.at > BLOCKLIST_GOOD_MS) return no('notReady');
    const checked = await checkAsk(ask, { signer: this.signer.key, now: this.now });
    if (!checked.ok) return checked;
    if (await this.#blocked(checked.infoHash)) return no('blocked');
    const asked = (this.asks.get(checked.address) ?? []).filter((t) => at - t < 3600_000);
    if (asked.length >= ASKS_AN_HOUR) return no('slowDown');
    this.asks.set(checked.address, [...asked, at]);
    this.#newDay();
    const { dailyGb, memberGb } = this.limits;
    if (this.state.bytes >= dailyGb * GB) return no('dayUsed');
    if ((this.state.members[checked.address] ?? 0) >= memberGb * GB) return no('memberUsed');
    if (!this.sessions.has(checked.infoHash) && this.sessions.size >= MAX_SESSIONS) return no('busy');
    return checked;
  }

  /** Fetches what an accepted ask is for; resolves once the torrent's details are known. */
  async serve({ address, infoHash, piece }) {
    let session = this.sessions.get(infoHash);
    if (!session) {
      session = { entry: null, members: new Set(), askedAt: this.now(), activeAt: this.now(), seen: 0, range: null };
      this.sessions.set(infoHash, session);
    }
    session.members.add(address);
    session.askedAt = this.now();
    let entry;
    try {
      entry = await this.engine.add(`magnet:?xt=urn:btih:${infoHash}`, { origin: 'bridge', infoHash, timeoutMs: DETAILS_TIMEOUT_MS });
    } catch (err) {
      if (!session.entry) this.sessions.delete(infoHash);
      throw err;
    }
    if (this.sessions.get(infoHash) !== session) return entry;
    const torrent = entry.torrent;
    if (!session.entry) {
      session.entry = entry;
      session.seen = torrent.downloaded;
    }
    entry.bridging = true;
    entry.wake?.();
    const range = rangeFor(torrent, piece);
    if (range && (session.range?.start !== range.start || session.range?.end !== range.end)) {
      if (session.range) torrent.deselect(session.range.start, session.range.end, 1);
      torrent.select(range.start, range.end, 1);
      // What plays first, and a video's index (often at its end), before the rest.
      torrent.critical(range.start, Math.min(range.end, range.start + FIRST_PIECES - 1));
      torrent.critical(range.end, range.end);
      session.range = range;
    }
    this.state.torrents[infoHash] = this.now();
    return entry;
  }

  /**
   * Hears one connection out: an ask, the answer, and then either it closes or, where the
   * connection can carry the torrent itself (`becomes`), the tab takes it over as its peer.
   * @param {object} ch a channel (bridge-swarm.js), with `raw()` where it can be taken over
   * @param {{ becomes?: boolean }} [opts]
   */
  take(ch, { becomes = false } = {}) {
    let asked = false;
    let offered = false;
    let piped = false;
    const later = (ms) => setTimeout(() => !piped && ch.close(), ms).unref?.();
    const quiet = setTimeout(() => ch.close(), FIRST_MESSAGE_MS);
    quiet.unref?.();
    ch.onMessage(async (message) => {
      if (offered && message.t === 'pipe' && !piped) {
        piped = true;
        return void this.pipes.open(ch.raw());
      }
      // One ask a connection: a tab that wants another piece of the film connects again.
      if (asked || message.t !== 'ask') return ch.close();
      asked = true;
      clearTimeout(quiet);
      const verdict = await this.consider(message.ask).catch(() => ({ ok: false, why: 'failed' }));
      if (!verdict.ok) {
        ch.send({ t: 'no', why: verdict.why });
        return later(1000);
      }
      ch.send({ t: 'ok' });
      try {
        const entry = await this.serve(verdict);
        offered = Boolean(becomes && this.pipes && ch.raw);
        ch.send({ t: 'ready', name: entry.torrent?.name ?? null, ...(offered ? { pipe: true } : {}) });
      } catch {
        ch.send({ t: 'no', why: 'notFound' });
      }
      later(offered ? PIPE_WAIT_MS : 1000);
    });
  }

  /**
   * An ask that came in elsewhere (the TV app's WebView): whether it is served, at once.
   * `{ ok: true, id }`, then `fetch(id)`, or `{ ok: false, why }`.
   */
  async answer(ask) {
    const verdict = await this.consider(ask).catch(() => ({ ok: false, why: 'failed' }));
    if (!verdict.ok) return { ok: false, why: verdict.why };
    const id = `${this.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
    if (this.accepted.size > 100) this.accepted.clear();
    this.accepted.set(id, verdict);
    return { ok: true, id };
  }

  /** Fetches what `answer` said yes to: `{ ok: true, name }` once its details are known. */
  async fetchAccepted(id) {
    const verdict = this.accepted.get(id);
    this.accepted.delete(id);
    if (!verdict) return { ok: false, why: 'malformed' };
    try {
      const entry = await this.serve(verdict);
      return { ok: true, name: entry.torrent?.name ?? null };
    } catch {
      return { ok: false, why: 'notFound' };
    }
  }

  #newDay() {
    const today = day(this.now());
    if (this.state.day !== today) Object.assign(this.state, { day: today, bytes: 0, members: {} });
  }

  #end(infoHash) {
    const session = this.sessions.get(infoHash);
    if (!session) return;
    this.sessions.delete(infoHash);
    const { entry, range } = session;
    if (!entry) return;
    entry.bridging = false;
    const torrent = entry.torrent;
    if (range && torrent && !torrent.destroyed) torrent.deselect(range.start, range.end, 1);
  }

  /** Counts what was fetched, ends what nobody is taking, and keeps to the disk allowance. */
  async tick() {
    const at = this.now();
    this.#newDay();
    await this.refresh();
    for (const [hash, session] of this.sessions) {
      const torrent = session.entry?.torrent;
      if (!session.entry) continue;
      if (!torrent || torrent.destroyed) {
        this.sessions.delete(hash);
        continue;
      }
      const fetched = Math.max(0, torrent.downloaded - session.seen);
      session.seen = torrent.downloaded;
      if (fetched > 0) {
        this.state.bytes += fetched;
        for (const address of session.members) this.state.members[address] = (this.state.members[address] ?? 0) + fetched / session.members.size;
      }
      // A tab that still wants pieces: one that only has the torrent open asks for nothing.
      if (torrent.wires.some((w) => (w.type === 'webrtc' || this.pipes?.has(w)) && w.peerInterested)) session.activeAt = at;
      const idle = at - Math.max(session.activeAt, session.askedAt) > IDLE_MS;
      if (idle || this.state.bytes >= this.limits.dailyGb * GB) this.#end(hash);
      else this.state.torrents[hash] = at;
    }
    await this.#keepToDisk();
    if (at - this.savedAt > SAVE_EVERY_MS) {
      this.savedAt = at;
      const kept = Object.entries(this.state.torrents).sort((a, b) => b[1] - a[1]).slice(0, KEPT_TORRENTS);
      this.state.torrents = Object.fromEntries(kept);
      this.store.save(this.state);
    }
  }

  /** The torrents here only because a tab asked: not opened, played or queued by this computer's owner. */
  #fetched() {
    return [...this.engine.entries.values()].filter((e) => e.origin === 'bridge' && e.torrent && !e.torrent.destroyed);
  }

  async #remove(entry) {
    delete this.state.torrents[entry.infoHash];
    this.#end(entry.infoHash);
    await this.engine.remove(entry, { destroyStore: true }).catch(() => {});
  }

  async #keepToDisk() {
    const size = (e) => (e.torrent.length ? e.torrent.progress * e.torrent.length : 0);
    const fetched = this.#fetched();
    let total = fetched.reduce((sum, e) => sum + size(e), 0);
    const oldestFirst = fetched.filter((e) => !this.sessions.has(e.infoHash)).sort((a, b) => (this.state.torrents[a.infoHash] ?? 0) - (this.state.torrents[b.infoHash] ?? 0));
    for (const entry of oldestFirst) {
      if (total <= this.limits.diskGb * GB) break;
      total -= size(entry);
      await this.#remove(entry);
    }
  }

  async #dropBlocked() {
    for (const entry of this.#fetched()) {
      if (entry.infoHash && (await this.#blocked(entry.infoHash))) await this.#remove(entry);
    }
  }

  async #restore() {
    if (!this.on) return;
    for (const hash of Object.keys(this.state.torrents)) {
      if (this.engine.byInfoHash(hash)) continue;
      try {
        await this.engine.add(`magnet:?xt=urn:btih:${hash}`, { origin: 'bridge', infoHash: hash, timeoutMs: 15_000 });
      } catch {
        delete this.state.torrents[hash];
      }
    }
  }

  /** For Settings: whether it is waiting for asks, and what it has done today. */
  status() {
    this.#newDay();
    return {
      on: this.on,
      waiting: Boolean(this.swarm) || (this.remote && this.running),
      ready: Boolean(this.signer.key && this.blocklist.hashes),
      fetching: this.sessions.size,
      todayBytes: this.state.bytes,
      keptBytes: this.#fetched().reduce((sum, e) => sum + (e.torrent.length ? e.torrent.progress * e.torrent.length : 0), 0),
    };
  }
}
