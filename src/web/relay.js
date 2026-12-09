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
// It is used only when needed: a torrent that WebRTC peers are sharing plays from them, and what this
// tab has, it shares with other tabs, so the relay carries less the more people watch.

const DEFAULT_RELAY = 'https://torflix-relay.vercel.app/v1/relay';
/** How long peers in reach get to send a torrent's details before the relay is asked. */
const DETAILS_WAIT_MS = 2500;
const DETAILS_TIMEOUT_MS = 45_000;
/** How often a torrent playing from peers is looked at, to see whether it has stalled. */
const CHECK_MS = 8000;
const HEALTH_KEEP_MS = 60_000;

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
        torrent.addWebSeed(`${this.address}/${ticket}/${hash}/`);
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
