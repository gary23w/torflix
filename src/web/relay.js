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

const DEFAULT_RELAY = 'https://torflix-relay.vercel.app/v1/relay';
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

/** The relay's address; `localStorage['torflix-relay']` names another, or none (empty). */
export function relayAddress() {
  try {
    const own = globalThis.localStorage?.getItem('torflix-relay');
    if (own !== null && own !== undefined) return own.trim().replace(/\/+$/, '');
  } catch {
    // no storage here
  }
  return DEFAULT_RELAY;
}

export class Relay {
  /**
   * @param {object} opts
   * @param {string} opts.address where the relay answers; empty for none
   * @param {{playable: (hashes: string[]) => Promise<Set<string>>}} opts.reach what WebRTC peers have
   * @param {{account: object|null, signIn: () => Promise<any>}} opts.social the member's account
   * @param {typeof fetch} [opts.fetchImpl]
   */
  constructor({ address, reach, social = null, fetchImpl = (...a) => fetch(...a), now = Date.now }) {
    this.address = address;
    this.social = social;
    /** `{ ticket, expires, address }` of the member it was given to. */
    this.pass = null;
    this.reach = reach;
    this.fetch = fetchImpl;
    this.now = now;
    this.health = { at: -Infinity, ok: false };
  }

  /**
   * The member's ticket, asked for once and kept until shortly before it runs out; null with
   * no account, or when the relay refuses (the day's allowance is used up, for one).
   */
  async ticket() {
    const account = this.social?.account ?? null;
    if (!this.address || !account) return null;
    if (this.pass && this.pass.address === account.address && this.pass.expires - this.now() > 10 * 60_000) return this.pass.ticket;
    this.pass = null;
    try {
      // A session that ran out is renewed once.
      for (const renew of [false, true]) {
        if (renew || !account.token) await this.social.signIn();
        const res = await this.fetch(`${this.address}/ticket`, { method: 'POST', headers: { Authorization: `Bearer ${account.token}` }, signal: AbortSignal.timeout(10_000) });
        if (res.status === 401 && !renew) continue;
        if (!res.ok) return null;
        const { ticket, expires } = await res.json();
        this.pass = { ticket, expires, address: account.address };
        return ticket;
      }
    } catch {
      // not answering
    }
    return null;
  }

  /** Whether the relay answers now and this member may use it; asked at most once a minute. */
  async available() {
    if (!this.address || !this.social?.account) return false;
    if (this.now() - this.health.at < HEALTH_KEEP_MS) return this.health.ok;
    let ok = false;
    try {
      const res = await this.fetch(`${this.address}/health`, { cache: 'no-store', signal: AbortSignal.timeout(5000) });
      ok = res.ok && (await res.json())?.ok === true;
    } catch {
      // not answering
    }
    this.health = { at: this.now(), ok };
    return ok;
  }

  /** A torrent's .torrent file from the relay, or null. */
  async details(infoHash) {
    try {
      const ticket = await this.ticket();
      if (!ticket) return null;
      const res = await this.fetch(`${this.address}/${ticket}/${infoHash}.torrent`, { signal: AbortSignal.timeout(DETAILS_TIMEOUT_MS) });
      return res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
    } catch {
      return null;
    }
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
            entry.relayPending = false;
          }
        }, DETAILS_WAIT_MS);
      }

      let seeded = false;
      const seed = async () => {
        if (seeded) return;
        seeded = true;
        const ticket = await this.ticket();
        if (!ticket || torrent.destroyed) return;
        entry.relayed = true;
        const url = seedAddress(this.address, ticket, hash, torrent);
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
