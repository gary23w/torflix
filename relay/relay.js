// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The Torflix relay: what lets a browser tab play a torrent no WebRTC peer has.
//
// A page cannot open the TCP and UDP connections an ordinary swarm uses. This service can: it
// joins the swarm as a client and answers the tab over HTTPS,
//
//   POST /v1/relay/ticket                                a member's pass, for their session
//   GET  /v1/relay/<ticket>/<info hash>.torrent          the torrent's details (its .torrent file)
//   GET  /v1/relay/<ticket>/<info hash>/<file path>      bytes of one of its files; a Range is required
//   GET  /v1/relay/health
//
// which is the shape of a torrent's "web seed", so the tab's own engine uses it as one more
// source: it asks piece by piece, checks every piece against the torrent's hashes, and shares
// what it has with other tabs over WebRTC, so the relay carries less as more people watch.
//
// Members of Torflix Social only. The relay reads the community's database (the `store`) to
// know a member's session, and hands out a ticket: the member's address and an expiry, signed
// with the relay's secret, so each later request is checked without asking anyone. A ticket
// goes in the address because the engine's web-seed requests carry no header of ours; it is
// not the session, and it stops working within hours.
//
// What keeps the relay from being used against its operator:
//
//   a daily allowance   bytes per member and for everyone together, counted in the database
//                       (in steps, not per request: the database has an allowance too)
//   a 30-day budget     bytes for everyone over the last 30 days, all copies together, so the
//                       relay stays inside its host's free allowance
//   a blocklist         torrents (set `relay:blocked`) and members (set `relay:banned`) the
//                       operator has refused, for instance after a complaint: see
//                       tools/relay.mjs. A member the community's moderators banned
//                       (`ban:<address>`) is refused too
//   (How it stays fast: `ahead` and `warm` below. A tab asks a piece at a time; the relay
//   keeps the swarm sending what comes after it.)
//
//   nothing kept        pieces sit in memory, the oldest dropped past a limit; a torrent nobody
//                       has asked about for a few minutes is closed; no record of who watched what
//                       beyond the day's byte count per member

import WebTorrent from 'webtorrent';
import { createHmac, createHash, timingSafeEqual } from 'node:crypto';

/** Ordinary trackers the relay asks, as Torflix on a computer does. */
const TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.demonii.com:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://exodus.desync.com:6969/announce',
  'http://tracker.opentrackr.org:1337/announce',
  'https://tracker.tamersunion.org:443/announce',
];

const MIB = 1024 * 1024;
const LIMITS = {
  /** Pieces held in memory, all torrents together. */
  heldBytes: 256 * MIB,
  /** Torrents open at once. */
  torrents: 6,
  /** The most one request may ask for (a tab asks a piece at a time). */
  rangeBytes: 32 * MIB,
  /** How long a torrent nobody asks about stays open. */
  idleMs: 3 * 60_000,
  detailsMs: 40_000,
  piecesMs: 50_000,
  /** How far past the last request the swarm is kept sending, for each reader of a torrent. */
  aheadBytes: 32 * MIB,
  /** Readers of one torrent followed at once (viewers at different places, or a seek). */
  readers: 3,
  /** Fetched of the largest file as soon as a torrent's details are asked for: its start and its end. */
  warmBytes: 16 * MIB,
  warmTailBytes: 2 * MIB,
  /**
   * What one member may fetch in a day (UTC), and all members together: about a film.
   * RELAY_MEMBER_DAILY_GB and RELAY_DAILY_GB change them.
   */
  memberDailyBytes: 3 * 1024 * MIB,
  dailyBytes: 3 * 1024 * MIB,
  /**
   * What all members may fetch in any 30 days, from every copy together. Everything the relay
   * sends passes through a function, and Vercel's free plan allows 10 GB of that ("Fast Origin
   * Transfer") for the whole account, then pauses every project on it. This leaves the rest
   * for the account's other projects; RELAY_MONTHLY_GB changes it.
   */
  monthlyBytes: 6 * 1024 * MIB,
  /**
   * Most of one torrent a member gets from this relay in a day; 0 for no such limit. With it
   * (RELAY_STARTER_MB), the relay is a torrent's start and no more: Torflix bridges carry the
   * rest. Counted in this copy's memory, so near enough, not exact.
   */
  starterBytes: 0,
  ticketMs: 12 * 3600_000,
  /**
   * How often the database is asked about a member: after this long or this many bytes,
   * whichever is first. In between, what the last answer said stands, so a new block or ban
   * takes up to this long to show, and a copy that stops loses at most this much of the count.
   */
  syncMs: 120_000,
  syncBytes: 128 * MIB,
};

const DAY_MS = 86_400_000;
/** Days the budget looks back over, today included. */
const MONTH_DAYS = 30;

const HASH = /^[0-9a-f]{40}$/;

class RelayError extends Error {
  constructor(status, code, resetsAt = null) {
    super(code);
    this.status = status;
    this.code = code;
    /** When what was refused is served again (ms), when that is not simply the next day. */
    this.resetsAt = resetsAt;
  }

  get body() {
    return this.resetsAt === null ? { error: this.code } : { error: this.code, resetsAt: this.resetsAt };
  }
}

/**
 * @param {object} [opts]
 * @param {string[]} [opts.origins] pages that may ask (their origins); empty for any
 * @param {{many: (commands: any[][]) => Promise<any[]>}} [opts.store] the community's database;
 *   without it and a secret the relay is open to anyone (for trying it on this computer)
 * @param {string} [opts.secret] signs the tickets
 * @param {() => number} [opts.now]
 * @param {object} [opts.limits] overrides of LIMITS
 * @param {() => object} [opts.makeClient] the torrent client, for tests
 */
export function createRelay({ origins = [], limits = {}, makeClient = null, store = null, secret = '', now = Date.now } = {}) {
  const lim = { ...LIMITS, ...limits };
  const members = Boolean(store && secret);
  const sign = (text) => createHmac('sha256', secret).update(text).digest('hex');
  const dayAt = (t) => new Date(t).toISOString().slice(0, 10);
  const day = () => dayAt(now());
  const useKey = (who) => `relay:use:${day()}:${who}`;
  /** Asks for everyone's bytes on each of the 29 days before today, the latest first. */
  const askPast = () => ['MGET', ...Array.from({ length: MONTH_DAYS - 1 }, (_, i) => `relay:use:${dayAt(now() - (i + 1) * DAY_MS)}:all`)];
  /**
   * The last hundredth of what everyone may fetch: a piece that does not fit leaves the count
   * just short of the limit, so with this little left no ticket or torrent is started.
   */
  const LAST = 0.01;
  /** Refuses when `today` and the days before it (`past`) have used up the 30-day budget. */
  const checkMonth = (past, today) => {
    let used = past.reduce((sum, n) => sum + Number(n ?? 0), today);
    if (used < lim.monthlyBytes) return;
    // Served again once enough of the oldest days are more than 30 days back.
    let days = 1;
    for (let i = past.length - 1; i >= 0; i--, days++) {
      used -= Number(past[i] ?? 0);
      if (used < lim.monthlyBytes) break;
    }
    throw new RelayError(429, 'relayAllowance', (Math.floor(now() / DAY_MS) + days) * DAY_MS);
  };

  /** A ticket for the member whose session `bearer` is. */
  const issue = async (bearer) => {
    if (!bearer) throw new RelayError(401, 'signIn');
    const [address] = await store.many([['GET', `sess:${createHash('sha256').update(bearer).digest('hex')}`]]);
    if (!address) throw new RelayError(401, 'signIn');
    const [banned, bannedInSocial, used, usedByAll, past] = await store.many([['SISMEMBER', 'relay:banned', address], ['EXISTS', `ban:${address}`], ['GET', useKey(address)], ['GET', useKey('all')], askPast()]);
    if (Number(banned) || Number(bannedInSocial)) throw new RelayError(403, 'banned');
    checkMonth(past, Number(usedByAll ?? 0) + lim.monthlyBytes * LAST);
    if (Number(used ?? 0) >= lim.memberDailyBytes) throw new RelayError(429, 'memberAllowance');
    if (Number(usedByAll ?? 0) + lim.dailyBytes * LAST >= lim.dailyBytes) throw new RelayError(429, 'relayAllowance');
    const expires = now() + lim.ticketMs;
    const body = `${address}.${expires.toString(36)}`;
    return { ticket: `${body}.${sign(body)}`, expires, usedBytes: Number(used ?? 0), dailyBytes: lim.memberDailyBytes };
  };

  /** The member a ticket was given to; refuses a forged or expired one. */
  const memberOf = (ticket) => {
    const [address, expires, mac] = ticket.split('.');
    const good = Buffer.from(sign(`${address}.${expires}`));
    const given = Buffer.from(String(mac ?? ''));
    if (!address || given.length !== good.length || !timingSafeEqual(given, good)) throw new RelayError(401, 'ticket');
    if (!(parseInt(expires, 36) > now())) throw new RelayError(401, 'ticketExpired');
    return address;
  };

  /** What the database last said of a member, and what they fetched since: address -> record. */
  const ledgers = new Map();

  /** Refuses a blocked torrent or member, and counts `bytes` against the day's allowances. */
  const charge = async (address, hash, bytes) => {
    let ledger = ledgers.get(address);
    if (!ledger || ledger.day !== day()) {
      if (ledgers.size > 5000) ledgers.clear();
      ledger = { day: day(), syncedAt: -Infinity, pending: 0, pendingAll: 0, used: 0, usedByAll: 0, past: [], banned: false, blocked: new Map(), ofTorrent: new Map() };
      ledgers.set(address, ledger);
    }
    if (lim.starterBytes > 0) {
      const had = ledger.ofTorrent.get(hash) ?? 0;
      if (had + bytes > lim.starterBytes) throw new RelayError(429, 'starter');
      ledger.ofTorrent.set(hash, had + bytes);
    }
    ledger.pending += bytes;
    ledger.pendingAll += bytes;
    if (now() - ledger.syncedAt >= lim.syncMs || ledger.pending >= lim.syncBytes || !ledger.blocked.has(hash)) {
      const week = 7 * 86_400;
      const { pending: sent, pendingAll: sentToAll } = ledger;
      ledger.pending = 0;
      ledger.pendingAll = 0;
      const [blocked, banned, bannedInSocial, used, usedByAll, , , past] = await store.many([
        ['SISMEMBER', 'relay:blocked', hash],
        ['SISMEMBER', 'relay:banned', address],
        ['EXISTS', `ban:${address}`],
        ['INCRBY', useKey(address), sent],
        ['INCRBY', useKey('all'), sentToAll],
        ['EXPIRE', useKey(address), week],
        // The day's total for everyone is kept as long as the budget looks back.
        ['EXPIRE', useKey('all'), (MONTH_DAYS + 1) * 86_400],
        askPast(),
      ]);
      // Asked afresh for every torrent of theirs at the next step.
      if (now() - ledger.syncedAt >= lim.syncMs) ledger.blocked.clear();
      ledger.blocked.set(hash, Boolean(Number(blocked)));
      Object.assign(ledger, { syncedAt: now(), banned: Boolean(Number(banned) || Number(bannedInSocial)), used: Number(used), usedByAll: Number(usedByAll), past });
    }
    try {
      if (ledger.blocked.get(hash)) throw new RelayError(451, 'blocked');
      if (ledger.banned) throw new RelayError(403, 'banned');
      // What others fetched since the last step is not known here: near enough for these limits.
      const all = ledger.usedByAll + ledger.pendingAll;
      const last = bytes === 0 ? LAST : 0;
      checkMonth(ledger.past, all + lim.monthlyBytes * last);
      if (ledger.used + ledger.pending > lim.memberDailyBytes) throw new RelayError(429, 'memberAllowance');
      if (all + lim.dailyBytes * last > lim.dailyBytes) throw new RelayError(429, 'relayAllowance');
    } catch (err) {
      // Not sent, so not in everyone's total: a tab that keeps asking must not use up the budget.
      ledger.pendingAll -= bytes;
      throw err;
    }
  };
  /** Pieces in memory, oldest first: `{ store, index, bytes }`. */
  const held = [];
  let heldBytes = 0;
  /** Info hash -> `{ torrent, ready, usedAt, busy }`. */
  const open = new Map();
  let client = null;

  /** A torrent's pieces, in memory; past the limit the oldest go and are fetched again if asked for. */
  class Store {
    constructor(chunkLength, storeOpts) {
      this.torrent = storeOpts.torrent;
      this.pieces = new Map();
    }

    put(index, buf, cb = () => {}) {
      if (!this.pieces.has(index)) {
        held.push({ store: this, index, bytes: buf.length });
        heldBytes += buf.length;
      }
      this.pieces.set(index, buf);
      // The oldest piece no reader is about to ask for goes first: one inside what is fetched
      // ahead would be fetched again at once, pushing out another.
      while (heldBytes > lim.heldBytes && held.length > 1) {
        const at = held.findIndex((h) => !(h.store.torrent.relayWindows ?? []).some((w) => h.index >= w.from && h.index <= w.to));
        if (at < 0) break;
        const [old] = held.splice(at, 1);
        heldBytes -= old.bytes;
        if (old.store.pieces.delete(old.index)) old.store.torrent._markUnverified?.(old.index);
      }
      queueMicrotask(() => cb(null));
    }

    get(index, getOpts, cb) {
      if (typeof getOpts === 'function') [cb, getOpts] = [getOpts, null];
      const buf = this.pieces.get(index);
      queueMicrotask(() => {
        if (!buf) return cb(new Error('The piece is no longer held.'));
        const offset = getOpts?.offset ?? 0;
        cb(null, buf.subarray(offset, offset + (getOpts?.length ?? buf.length - offset)));
      });
    }

    #drop() {
      for (let i = held.length - 1; i >= 0; i--) {
        if (held[i].store !== this) continue;
        heldBytes -= held[i].bytes;
        held.splice(i, 1);
      }
      this.pieces.clear();
    }

    close(cb = () => {}) {
      this.#drop();
      queueMicrotask(() => cb(null));
    }

    destroy(cb = () => {}) {
      this.close(cb);
    }
  }

  const theClient = () => {
    client ??= makeClient ? makeClient() : new WebTorrent({ utp: false, lsd: false, natUpnp: false, natPmp: false, webSeeds: false, tracker: { wrtc: false } });
    client.on?.('error', (err) => console.error(`[relay] client: ${err?.message ?? err}`));
    return client;
  };

  const close = (hash) => {
    const entry = open.get(hash);
    if (!entry) return;
    open.delete(hash);
    try {
      entry.torrent.destroy({ destroyStore: true });
    } catch {
      // gone already
    }
  };

  /** Closes what nobody asks about any more, and the least recently used past the limit. */
  const sweep = () => {
    const now = Date.now();
    const idle = [...open].filter(([, e]) => e.busy === 0).sort((a, b) => a[1].usedAt - b[1].usedAt);
    for (const [hash, e] of idle) if (now - e.usedAt > lim.idleMs) close(hash);
    for (const [hash] of idle) if (open.size >= lim.torrents) close(hash);
  };

  /** The torrent, once its details are known. */
  const torrentOf = (hash) => {
    // First, so a torrent left idle is opened afresh: its peers will have gone by now.
    sweep();
    let entry = open.get(hash);
    if (!entry) {
      if (open.size >= lim.torrents) throw new RelayError(503, 'busy');
      const torrent = theClient().add(`magnet:?xt=urn:btih:${hash}`, { announce: TRACKERS, store: Store, storeCacheSlots: 0, deselect: true, strategy: 'sequential' });
      entry = { torrent, usedAt: Date.now(), busy: 0, ready: null };
      entry.ready = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new RelayError(504, 'noDetails')), lim.detailsMs);
        const done = (fn, v) => (clearTimeout(timer), fn(v));
        if (torrent.metadata) return done(resolve, torrent);
        torrent.once('metadata', () => done(resolve, torrent));
        torrent.once('error', (err) => done(reject, new RelayError(502, err?.message ?? 'torrent')));
      });
      entry.ready.catch(() => close(hash));
      open.set(hash, entry);
    }
    entry.usedAt = Date.now();
    return entry;
  };

  /**
   * Keeps the swarm sending what a reader will ask next. A reader is a run of requests going
   * forward through a torrent; behind each, `aheadBytes` stay selected, so the relay never
   * stops being interested between two requests (peers give their upload slots to those who
   * stay interested) and the next piece is usually held when it is asked for. A request far
   * from every reader (a seek, another viewer) starts a reader of its own; the least recently
   * used goes past `readers`.
   */
  const ahead = (torrent, first, last, bytes = lim.aheadBytes, priority = 5) => {
    const windows = (torrent.relayWindows ??= []);
    // Everything fetched ahead, for every reader of every torrent, fits in what may be held.
    const readersNow = [...open.values()].reduce((n, e) => n + (e.torrent.relayWindows?.length ?? 0), 0);
    const span = Math.max(1, Math.ceil(Math.min(bytes, lim.heldBytes / Math.max(1, readersNow + 1)) / torrent.pieceLength));
    const count = torrent.pieces?.length ?? Math.ceil(Math.max(...torrent.files.map((f) => f.offset + f.length)) / torrent.pieceLength);
    const to = Math.min(count - 1, last + span);
    // The reader this request carries on: the one it is inside or just past, else one it is just before.
    const near = windows.filter((x) => first >= x.from - 1 && first <= x.to + 1);
    let w = near.filter((x) => first >= x.from).sort((a, b) => b.from - a.from)[0] ?? near[0];
    if (w && w.from === first && w.to === to) return void (w.usedAt = Date.now());
    const gone = [];
    if (w) gone.push([w.from, w.to]);
    else {
      w = {};
      windows.push(w);
      while (windows.length > lim.readers) {
        const old = windows.reduce((a, x) => (x !== w && x.usedAt < a.usedAt ? x : a), windows.find((x) => x !== w));
        gone.push([old.from, old.to]);
        windows.splice(windows.indexOf(old), 1);
      }
    }
    Object.assign(w, { from: first, to, priority, usedAt: Date.now() });
    // Readers may overlap, and letting go of a range lets go of it for all of them: what
    // every reader still wants is selected again.
    for (const [from, end] of gone) torrent.deselect(from, end);
    for (const x of windows) torrent.select(x.from, x.to, x.priority);
  };

  /**
   * A tab that asks for a torrent's details plays it next, nearly always its largest file:
   * the start of that file is fetched before it is asked for, and its end, where MP4 and MKV
   * keep the index a player reads first.
   */
  const warm = (torrent) => {
    if (torrent.relayWindows || torrent.files.length === 0) return;
    const file = torrent.files.reduce((a, f) => (f.length > a.length ? f : a));
    const first = Math.floor(file.offset / torrent.pieceLength);
    const end = Math.floor((file.offset + file.length - 1) / torrent.pieceLength);
    const tail = Math.max(first, end - Math.ceil(lim.warmTailBytes / torrent.pieceLength));
    ahead(torrent, tail, end, 0, 6);
    ahead(torrent, first, first, lim.warmBytes);
  };

  /** Bytes `start`..`end` (inclusive, counted over the whole torrent), fetched from the swarm if not held. */
  const read = async (torrent, start, end) => {
    const first = Math.floor(start / torrent.pieceLength);
    const last = Math.floor(end / torrent.pieceLength);
    const missing = () => {
      for (let i = first; i <= last; i++) if (!torrent.bitfield.get(i)) return true;
      return false;
    };
    ahead(torrent, first, last);
    if (missing()) {
      // What is waited for goes before what is fetched ahead.
      torrent.select(first, last, 9);
      torrent.critical(first, last);
      const until = Date.now() + lim.piecesMs;
      while (missing()) {
        if (torrent.destroyed) throw new RelayError(503, 'closed');
        if (Date.now() > until) throw new RelayError(504, torrent.numPeers === 0 ? 'noPeers' : 'slow');
        await new Promise((r) => setTimeout(r, 15));
      }
    }
    const parts = [];
    for (let i = first; i <= last; i++) {
      const from = i === first ? start - i * torrent.pieceLength : 0;
      const to = i === last ? end - i * torrent.pieceLength + 1 : torrent.pieceLength;
      parts.push(
        await new Promise((resolve, reject) => torrent.store.get(i, { offset: from, length: to - from }, (err, buf) => (err ? reject(new RelayError(503, 'dropped')) : resolve(buf)))),
      );
    }
    return Buffer.concat(parts);
  };

  const fileOf = (torrent, filePath) => {
    if (torrent.files.length === 1 && !filePath) return torrent.files[0];
    const wanted = filePath.replace(/\\/g, '/').replace(/^\/+/, '');
    return torrent.files.find((f) => f.path.replace(/\\/g, '/') === wanted) ?? (torrent.files.length === 1 ? torrent.files[0] : null);
  };

  /**
   * Answers one request.
   * @param {{method: string, path: string, range?: string, origin?: string, bearer?: string}} req `path` is what
   *   follows /v1/relay/, decoded; `bearer` the session a ticket is asked for
   * @returns {Promise<{status: number, headers: object, body: Buffer|string|null}>}
   */
  return async function handle({ method, path, range = '', origin = '', bearer = '' }) {
    const allowed = origins.length === 0 || origins.includes(origin);
    const cors = {
      'Access-Control-Allow-Origin': origins.length === 0 ? '*' : allowed ? origin : origins[0],
      Vary: 'Origin',
      'Access-Control-Expose-Headers': 'Content-Range, Content-Length',
      'X-Content-Type-Options': 'nosniff',
    };
    const json = (status, body, extra = {}) => ({ status, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra }, body: JSON.stringify(body) });
    if (method === 'OPTIONS') {
      return { status: 204, headers: { ...cors, 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Range, Cache-Control, User-Agent, Authorization', 'Access-Control-Max-Age': '86400' }, body: null };
    }
    // A page of another site: its browser would refuse the answer anyway.
    if (origin && !allowed) return json(403, { error: 'origin' });
    if (method === 'POST' && path === 'ticket' && members) {
      try {
        return json(200, await issue(bearer));
      } catch (err) {
        if (err instanceof RelayError) return json(err.status, err.body);
        console.error(`[relay] ticket: ${err?.stack ?? err}`);
        return json(500, { error: 'internal' });
      }
    }
    // Open to anyone (this computer only): a ticket that says so, so the tab asks the same way.
    if (method === 'POST' && path === 'ticket') return json(200, { ticket: 'open', expires: now() + lim.ticketMs });
    if (method !== 'GET') return json(405, { error: 'method' }, { Allow: 'GET' });
    if (path === 'health') return json(200, { ok: true, members, torrents: open.size, heldBytes });

    let address = null;
    if (members) {
      // The first part of the path is the member's ticket.
      const cut = path.indexOf('/');
      try {
        address = memberOf(cut < 0 ? '' : path.slice(0, cut));
      } catch (err) {
        return json(err.status ?? 401, { error: err.code ?? 'ticket' });
      }
      path = path.slice(cut + 1);
    } else if (path.startsWith('open/')) {
      path = path.slice(5);
    }
    const slash = path.indexOf('/');
    const head = (slash < 0 ? path : path.slice(0, slash)).toLowerCase();
    let entry = null;
    try {
      if (slash < 0 && head.endsWith('.torrent') && HASH.test(head.slice(0, 40)) && head.length === 48) {
        if (members) await charge(address, head.slice(0, 40), 0);
        entry = torrentOf(head.slice(0, 40));
        entry.busy += 1;
        const torrent = await entry.ready;
        warm(torrent);
        return { status: 200, headers: { ...cors, 'Content-Type': 'application/x-bittorrent', 'Cache-Control': 'no-store' }, body: Buffer.from(torrent.torrentFile) };
      }
      if (slash !== 40 || !HASH.test(head)) return json(404, { error: 'unknownPath' });
      const m = /^bytes=(\d+)-(\d+)$/.exec(range.trim());
      if (!m) return json(416, { error: 'rangeRequired' });
      const asked = Number(m[2]) - Number(m[1]) + 1;
      if (!(asked > 0) || asked > lim.rangeBytes) return json(416, { error: 'range' });
      // Counted before the swarm is asked: a refused member costs the relay nothing.
      if (members) await charge(address, head, asked);
      entry = torrentOf(head);
      entry.busy += 1;
      const torrent = await entry.ready;
      const file = fileOf(torrent, path.slice(slash + 1));
      if (!file) return json(404, { error: 'noSuchFile' });
      const start = Number(m[1]);
      const end = Math.min(Number(m[2]), file.length - 1);
      if (!(start <= end) || end - start + 1 > lim.rangeBytes) return json(416, { error: 'range' }, { 'Content-Range': `bytes */${file.length}` });
      const body = await read(torrent, file.offset + start, file.offset + end);
      return { status: 206, headers: { ...cors, 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${file.length}` }, body };
    } catch (err) {
      if (err instanceof RelayError) return json(err.status, err.body);
      console.error(`[relay] ${path}: ${err?.stack ?? err}`);
      return json(500, { error: 'internal' });
    } finally {
      if (entry) {
        entry.busy -= 1;
        entry.usedAt = Date.now();
      }
    }
  };
}
