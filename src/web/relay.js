// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The relay: how a tab plays a torrent that no WebRTC peer has.
//
// A page reaches WebRTC peers only, so most of an ordinary swarm is out of its reach. The
// Torflix relay (relay/ in this repository) is a service that can reach it: it joins the swarm
// and answers over HTTPS. The tab uses it for the two things it cannot get otherwise,
//
//   details   a torrent whose details no peer in reach has sent after a moment: asked of the
//             relay, as a .torrent file
//   pieces    the relay is added to the torrent as a web seed, a source the engine already
//             knows how to use: it asks piece by piece and checks each against the torrent's
//             hashes, so the relay is trusted for nothing
//
// The relay serves members of Torflix Social: the tab shows it the member's session once and
// gets a ticket, which goes in the addresses it asks afterwards. Each member has a daily
// allowance there.
//
// It is used only when needed, piece by piece: what a connected peer has is asked of that
// peer, and the relay is left the pieces nobody in reach has (`leavePeersTheirs`). A torrent that WebRTC peers are sharing plays from them, and what this
// tab has, it shares with other tabs, so the relay carries less the more people watch.
//
// Where a Torflix bridge takes a torrent on (bridges.js), the relay is only its start: the
// details and the first pieces, while the bridge finds the swarm. Once the bridge delivers,
// the relay sends nothing more of that torrent.

/**
 * The relays: copies of one service, each of which can serve any torrent. A torrent goes to
 * the same copy from every tab (`relayOrder`), so the copy that already fetched it serves
 * it again; the others are where a tab turns when that one does not answer.
 */
const DEFAULT_RELAYS = [
  'https://torflix-relay.vercel.app/v1/relay',
  'https://torflix-relay-eu.vercel.app/v1/relay',
  'https://torflix-relay-ap.vercel.app/v1/relay',
];
/** How long a relay that did not answer is passed over. */
const RELAY_DOWN_MS = 60_000;
/** How long peers in reach get to send a torrent's details before the relay is asked. */
const DETAILS_WAIT_MS = 2500;
const DETAILS_TIMEOUT_MS = 45_000;
/** How often a torrent playing from peers is looked at, to see whether it has stalled. */
const CHECK_MS = 8000;
const HEALTH_KEEP_MS = 60_000;
/** How often the relay's share of a torrent is worked out again. */
const SHARE_MS = 2000;
/** Peers delivering less than this, twice running, are not keeping a video playing. */
const STALLED_BYTES_PER_S = 60_000;
/** How long the relay then serves every piece, before peers are given another chance. */
const HELP_MS = 30_000;
/** How often the pieces a player is waiting for are looked at. */
const URGENT_MS = 500;
/** A peer delivering less than this does not get a piece a player is waiting for. */
const URGENT_MIN_BYTES_PER_S = 200_000;
/** How long the relay has to deliver something before peers get those pieces back. */
const RELAY_PROVES_MS = 8000;

/** Refusals of a ticket a viewer is told about (relay/relay.js says which). */
const REFUSALS = new Set(['relayAllowance', 'memberAllowance', 'banned']);
/** How long a refusal stands before a relay is asked again: an allowance raised meanwhile shows. */
const RECHECK_MS = 30 * 60_000;
/** When the relay's day ends (it counts allowances per day in UTC). */
const nextUtcDay = (t) => {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
};

/** The pieces kept from each slow peer just now: wire -> Set of piece numbers. */
const kept = new WeakMap();

/**
 * Gives the pieces a player is waiting for, whole, to the relay while the peers that have
 * them are slow.
 *
 * The engine shares a piece out block by block, and takes it back only from a peer that has
 * all but stopped. So a slow peer that holds a few blocks of the piece the player needs holds
 * the whole piece back, however fast the relay sends the rest: a video waits at the pace of
 * its slowest source. Here a peer below `minSpeed` loses its requests for those pieces and is
 * not asked for them again until it is faster or they are no longer waited for; the relay
 * is asked for them whatever its share otherwise is.
 *
 * @param {object} torrent the engine's torrent
 * @param {object} relayWire the engine's connection to the relay
 * @param {object} [opts]
 * @param {boolean} [opts.relayDelivers] false gives every piece back to the peers: a relay
 *   that sends nothing (its allowance used up) must not keep peers from them
 * @returns {number} how many pieces are with the relay for this reason
 */
export function urgentToRelay(torrent, relayWire, { minSpeed = URGENT_MIN_BYTES_PER_S, relayDelivers = true } = {}) {
  const peers = torrent.wires.filter((w) => w !== relayWire && w.type !== 'webSeed');
  // Several peers that are each slow can keep a video playing between them: then none is.
  const together = peers.reduce((n, w) => n + w.downloadSpeed(), 0);
  const slow = (w) => together < 2 * minSpeed && w.downloadSpeed() < minSpeed;
  // What is waited for: the run of pieces ahead of each reader (a focus, pieces.js), not yet
  // there. A reader that moved on (a seek) took its run with it.
  const urgent = [];
  if (relayDelivers) {
    for (const s of [...(torrent._selections ?? [])]) {
      if (!s.isStreamSelection) continue;
      for (let i = s.from + (s.offset ?? 0); i <= s.to; i++) if (!torrent.bitfield.get(i) && !urgent.includes(i)) urgent.push(i);
    }
  }
  let changed = false;
  for (const w of peers) {
    const mine = kept.get(w) ?? new Set();
    // Given back: pieces no longer waited for, and everything once the peer keeps up.
    for (const i of [...mine]) {
      if (slow(w) && urgent.includes(i)) continue;
      mine.delete(i);
      w.peerPieces.set(i, true);
      changed = true;
    }
    if (slow(w)) {
      for (const i of urgent) {
        // A peer that says again it has the piece (its 'have') is kept from it again.
        if (!w.peerPieces.get(i)) continue;
        w.peerPieces.set(i, false);
        mine.add(i);
        changed = true;
      }
      // What it was already asked for of those pieces is taken back: the engine frees the
      // blocks, and the relay's next request covers them.
      for (const req of [...w.requests]) {
        if (!mine.has(req.piece)) continue;
        w.cancel(req.piece, req.offset, req.length);
        changed = true;
      }
    }
    if (mine.size > 0) kept.set(w, mine);
    else kept.delete(w);
  }
  let withRelay = 0;
  for (const i of urgent) {
    if (peers.some((w) => !slow(w) && !w.peerChoking && w.peerPieces.get(i))) continue;
    if (!relayWire.peerPieces.get(i)) changed = true;
    relayWire.peerPieces.set(i, true);
    withRelay += 1;
  }
  if (changed) torrent._update?.();
  return withRelay;
}

/**
 * Leaves to the relay only the pieces no connected peer has: `relayWire` is the engine's
 * connection to the relay, whose list of pieces is what the engine picks from. With `all`,
 * every piece (peers are there but not delivering).
 * @returns {number} how many pieces are left to the relay
 */
export function leavePeersTheirs(torrent, relayWire, { all = false, none = false } = {}) {
  if (none) {
    // A bridge is delivering: the relay was the start, and its part is over.
    for (let i = 0; i < torrent.pieces.length; i++) relayWire.peerPieces.set(i, false);
    return 0;
  }
  const peers = all ? [] : torrent.wires.filter((w) => w !== relayWire && w.type !== 'webSeed' && !w.peerChoking);
  let left = 0;
  for (let i = 0; i < torrent.pieces.length; i++) {
    const theirs = peers.some((w) => w.peerPieces.get(i));
    relayWire.peerPieces.set(i, !theirs);
    if (!theirs) left += 1;
  }
  return left;
}

/**
 * How much of a torrent the relay is asked for just now:
 *
 *   'all'    peers are there and deliver next to nothing: every piece wanted, for a while
 *   'none'   a bridge (bridges.js) took the torrent on and its pieces are arriving. The relay
 *            was the start: its allowance is a film or so a day for everyone, and a bridge has
 *            the whole swarm
 *   'rest'   the pieces no connected peer has
 *
 * A bridge that delivered once and now only trickles does not keep a video playing, so 'all'
 * comes before 'none': the relay steps back in, and out again when the bridge keeps up.
 */
export function relayShare({ bridged, delivered, helping }) {
  if (helping) return 'all';
  if (bridged && delivered) return 'none';
  return 'rest';
}

/**
 * Where the engine asks the relay for a torrent's pieces. To a torrent of several files the
 * engine adds each file's path itself. A torrent of one file it asks at this very address, and
 * an address that ends in a slash is one the relay's host does not pass on to the relay: every
 * piece then fails. So a name follows the slash; the relay has one file to mean by it.
 */
export function seedAddress(address, ticket, hash, torrent) {
  const base = `${address}/${ticket}/${hash}/`;
  return (torrent.files?.length ?? 0) <= 1 ? `${base}file` : base;
}

/** The relays' addresses; `localStorage['torflix-relay']` names others (commas between), or none (empty). */
export function relayAddresses() {
  try {
    const own = globalThis.localStorage?.getItem('torflix-relay');
    if (own !== null && own !== undefined) return own.split(',').map((a) => a.trim().replace(/\/+$/, '')).filter(Boolean);
  } catch {
    // no storage here
  }
  return [...DEFAULT_RELAYS];
}

/** FNV-1a, 32 bits: a quick, even spread of short strings. Not a secret. */
function spread(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

/**
 * The relays in the order a torrent tries them: the same order in every tab, a different one
 * for each torrent. Each relay gets a score from its address and the torrent's hash together
 * and the highest goes first (rendezvous hashing): the torrents spread evenly over the
 * relays, and adding or losing a relay moves only the torrents that were, or now are, its own.
 */
export function relayOrder(addresses, infoHash) {
  const hash = String(infoHash ?? '').toLowerCase();
  return addresses
    .map((address) => ({ address, score: spread(`${address}|${hash}`) }))
    .sort((a, b) => b.score - a.score || (a.address < b.address ? -1 : 1))
    .map((r) => r.address);
}

export class Relay {
  /**
   * @param {object} opts
   * @param {string[]} [opts.addresses] where the relays answer; none for no relay
   * @param {string} [opts.address] one relay's address (as `addresses` of one)
   * @param {{playable: (hashes: string[]) => Promise<Set<string>>}} opts.reach what WebRTC peers have
   * @param {{account: object|null, signIn: () => Promise<any>}} opts.social the member's account
   * @param {typeof fetch} [opts.fetchImpl]
   */
  constructor({ address = '', addresses = address ? [address] : [], reach, social = null, fetchImpl = (...a) => fetch(...a), now = Date.now }) {
    this.addresses = addresses.filter(Boolean);
    this.social = social;
    /** By relay: `{ ticket, expires, address }` of the member it was given to. */
    this.passes = new Map();
    /** By relay: until when it is passed over, having not answered. */
    this.down = new Map();
    this.reach = reach;
    this.fetch = fetchImpl;
    this.now = now;
    this.health = { at: -Infinity, ok: false };
    /**
     * Why the last relay asked for a ticket refused it, when it said: 'relayAllowance' (what
     * all members may fetch today is used up), 'memberAllowance' (this member's), 'banned'.
     * Null once a relay gives one. patience.js tells the viewer, instead of blaming the swarm.
     */
    this.refused = null;
    /**
     * A refusal that stands for a member: `{ address, code, recheckAt, resetsAt }`. Until
     * `recheckAt` no relay is asked for a ticket (it would only say no again); after it, one
     * is. `resetsAt` is when the allowance starts again (the next day, unless the relay named
     * a later one: its 30-day budget is used up), null for a ban.
     */
    this.spent = null;
  }

  /** Records a refusal the viewer is told about (anything else is not one). */
  #refuse(body) {
    const code = body?.error;
    if (!REFUSALS.has(code)) return;
    const now = this.now();
    this.refused = code;
    this.spent = { address: this.social?.account?.address ?? null, code, recheckAt: now + RECHECK_MS, resetsAt: code === 'banned' ? null : Math.max(nextUtcDay(now), Number(body.resetsAt) || 0) };
  }

  /** The refusal that stands for this member now, or null. */
  spentNow() {
    const s = this.spent;
    return s && s.address === (this.social?.account?.address ?? null) && s.recheckAt > this.now() ? s : null;
  }

  /** The first relay, for a caller that has no torrent in mind. */
  get address() {
    return this.addresses[0] ?? '';
  }

  /** The relays as a torrent tries them: those that did not answer just now go last. */
  order(infoHash) {
    const all = relayOrder(this.addresses, infoHash);
    const up = all.filter((a) => !(this.down.get(a) > this.now()));
    return [...up, ...all.filter((a) => !up.includes(a))];
  }

  /** The relay for a torrent and the member's ticket there: the first in its order that gives one. */
  async pick(infoHash) {
    for (const address of this.order(infoHash)) {
      const ticket = await this.ticket(address);
      if (ticket) return { address, ticket };
      this.down.set(address, this.now() + RELAY_DOWN_MS);
    }
    return null;
  }

  /**
   * The member's ticket at one relay, asked for once and kept until shortly before it runs
   * out; null with no account, or when the relay refuses (the day's allowance is used up, for one).
   */
  async ticket(address = this.address) {
    const account = this.social?.account ?? null;
    if (!address || !account) return null;
    // Refused just now (the day's allowance, a ban): every relay would say the same.
    const spent = this.spentNow();
    if (spent) {
      this.refused = spent.code;
      return null;
    }
    const pass = this.passes.get(address);
    if (pass && pass.address === account.address && pass.expires - this.now() > 10 * 60_000) return pass.ticket;
    this.passes.delete(address);
    try {
      // A session that ran out is renewed once.
      for (const renew of [false, true]) {
        if (renew || !account.token) await this.social.signIn();
        const res = await this.fetch(`${address}/ticket`, { method: 'POST', headers: { Authorization: `Bearer ${account.token}` }, signal: AbortSignal.timeout(10_000) });
        if (res.status === 401 && !renew) continue;
        if (!res.ok) {
          this.#refuse(await res.json().catch(() => null));
          return null;
        }
        const { ticket, expires } = await res.json();
        this.passes.set(address, { ticket, expires, address: account.address });
        this.refused = null;
        this.spent = null;
        return ticket;
      }
    } catch {
      // not answering
    }
    return null;
  }

  /**
   * Whether a relay answers now and this member may use it (their ticket: kept for hours once
   * given, so mostly asked once a visit); asked at most once a minute.
   */
  async available() {
    if (!this.address || !this.social?.account) return false;
    if (this.spentNow()) return false;
    if (this.now() - this.health.at < HEALTH_KEEP_MS) return this.health.ok;
    let ok = false;
    // One that answers is enough: any relay serves any torrent.
    for (const address of this.order('')) {
      try {
        const res = await this.fetch(`${address}/health`, { cache: 'no-store', signal: AbortSignal.timeout(5000) });
        ok = res.ok && (await res.json())?.ok === true;
      } catch {
        // not answering
      }
      if (ok) ok = Boolean(await this.ticket(address));
      // A refusal is the same at every relay: they share one count.
      if (ok || this.spentNow()) break;
      this.down.set(address, this.now() + RELAY_DOWN_MS);
    }
    this.health = { at: this.now(), ok };
    return ok;
  }

  /** A torrent's .torrent file from the relay, or null. */
  async details(infoHash) {
    // Why this ask is refused, if it is (`refused`): said afresh each time.
    this.refused = null;
    for (const address of this.order(infoHash)) {
      try {
        const ticket = await this.ticket(address);
        if (!ticket) {
          this.down.set(address, this.now() + RELAY_DOWN_MS);
          continue;
        }
        const res = await this.fetch(`${address}/${ticket}/${infoHash}.torrent`, { signal: AbortSignal.timeout(DETAILS_TIMEOUT_MS) });
        if (res.ok) return new Uint8Array(await res.arrayBuffer());
        // A ticket given before the allowance ran out is refused here instead.
        if (res.status === 429 || res.status === 403) this.#refuse(await res.json().catch(() => null));
        // The relay looked and found nobody with the details: the next relay would not either.
        if (res.status < 500 && res.status !== 429) return null;
      } catch {
        // not answering: the next relay
      }
      this.down.set(address, this.now() + RELAY_DOWN_MS);
    }
    return null;
  }

  /** Has the relay stand in for every torrent the engine adds that peers in reach do not serve. */
  watch(engine) {
    if (!this.address) return;
    engine.on('added', (entry) => {
      const torrent = entry.torrent;
      const hash = entry.infoHash;
      if (!hash || !torrent) return;

      if (!entry.metadataKnown) {
        // Keeps the "nobody in reach" notice (patience.js) back while the relay is asked.
        entry.relayPending = true;
        // Without an account the notice says how to get the relay.
        entry.relayNeedsAccount = !this.social?.account;
        setTimeout(async () => {
          try {
            if (entry.metadataKnown || torrent.destroyed) return;
            const file = await this.details(hash);
            // Only the file of this very torrent: its hash is worked out here, not taken on trust.
            if (file && !entry.metadataKnown && !torrent.destroyed && (await engine.infoHashOf('', file)) === hash) await torrent._onMetadata(file);
          } catch {
            // not a torrent file after all: the wait for peers goes on
          } finally {
            // A relay that refused this member (its allowance, a ban): the notice says so.
            entry.relayRefused = entry.metadataKnown ? null : this.refused;
            entry.relayResetsAt = this.spent?.resetsAt ?? null;
            entry.relayPending = false;
          }
        }, DETAILS_WAIT_MS);
      }

      let seeded = false;
      const seed = async () => {
        if (seeded) return;
        seeded = true;
        const picked = await this.pick(hash);
        if (!picked || torrent.destroyed) return;
        entry.relayed = true;
        const url = seedAddress(picked.address, picked.ticket, hash, torrent);
        // Peers first: the relay's share is worked out again as peers come, go and fetch.
        let slow = 0;
        let helpUntil = 0;
        const tend = () => {
          if (torrent.destroyed || torrent.done) return clearInterval(timer);
          // A torrent nobody is playing is parked, its connections closed (downloads.js), the
          // relay's among them: it is added again once the torrent is wanted.
          if (torrent.paused) return;
          if (!torrent._peers?.has(url)) return torrent.addWebSeed(url);
          const wire = torrent._peers.get(url).wire;
          if (!wire?.peerPieces?.set) return;
          const others = torrent.wires.filter((w) => w !== wire && w.type !== 'webSeed');
          // Peers that have what is wanted and still deliver next to nothing: the relay helps.
          slow = others.length > 0 && torrent.downloadSpeed < STALLED_BYTES_PER_S ? slow + 1 : 0;
          if (slow >= 2) helpUntil = Date.now() + HELP_MS;
          const share = relayShare({ bridged: entry.bridged === true, delivered: others.some((w) => w.downloaded > 0), helping: Date.now() < helpUntil });
          try {
            leavePeersTheirs(torrent, wire, { all: share === 'all', none: share === 'none' });
          } catch {
            // the engine's own list stands: every piece from the relay
          }
        };
        const timer = setInterval(tend, SHARE_MS);
        tend();
        // Never what keeps a process going (the tests' own, with no torrent to end it).
        timer.unref?.();
        // What a player is waiting for goes whole to the relay while peers are slow.
        const since = Date.now();
        const hurry = setInterval(() => {
          if (torrent.destroyed || torrent.done) return clearInterval(hurry);
          const wire = torrent._peers?.get(url)?.wire;
          if (torrent.paused || !wire?.peerPieces?.set) return;
          try {
            urgentToRelay(torrent, wire, { relayDelivers: Date.now() - since < RELAY_PROVES_MS || wire.downloadSpeed() > 0 });
          } catch {
            // the engine's own choice of source stands
          }
        }, URGENT_MS);
        hurry.unref?.();
      };
      const start = async () => {
        // Nobody in reach has a whole copy: the relay from the start.
        if (!(await this.reach.playable([hash]).catch(() => new Set())).has(hash)) return seed();
        // Peers have it; the relay steps in only if they turn out not to deliver.
        const timer = setInterval(() => {
          if (seeded || torrent.destroyed || torrent.done) return clearInterval(timer);
          if (torrent.numPeers === 0 || torrent.downloadSpeed === 0) seed();
        }, CHECK_MS);
      };
      if (torrent.ready) start();
      else torrent.once('ready', start);
    });
  }
}
