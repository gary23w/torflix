// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Asking Torflix bridges for what no peer in a tab's reach has.
//
// A bridge is Torflix on someone's computer (../main/bridge.js): it reaches the ordinary swarm
// a tab cannot, and fetches a torrent for a member who asks. The tab finds bridges in the
// bridge swarm (../shared/bridge-swarm.js), sends each one it meets a signed ask, and leaves.
// A bridge that accepts joins the torrent's swarm; from there it is one more WebRTC peer, met
// through the trackers like any other, and every piece it sends is checked against the
// torrent's hashes as always.
//
// Two shorter ways, where a bridge offers them. Bridges that can be reached from outside listen
// over QUIC (quic.js): the tab is given a few by Torflix Social and asks those first, with no
// tracker in between. And a bridge whose engine has no WebRTC of its own (a TV, or any bridge
// over QUIC) lets the connection the ask came on become the tab's connection to the torrent:
// the tab hands it to its engine as a peer.
//
// An ask is signed with a key made in this tab, which Torflix Social vouches for in a pass
// good for a day (../shared/social/pass.js): bridges check both signatures themselves.
//
// When it asks:
//   details   a torrent's details have not come from any peer after a moment
//   pieces    a video is wanted (playing, or being got ready) and no connected peer has the
//             piece it needs next: asked from that piece on, so a seek far ahead is followed

import { joinBridgeSwarm } from '../shared/bridge-swarm.js';
import { makeAsk, signerOf } from '../shared/social/pass.js';
import { connectQuic, hasQuic } from './quic.js';

/** How long peers in reach get to send a torrent's details before bridges are asked. */
const DETAILS_WAIT_MS = 2000;
/** How long bridges get to accept. */
const ASK_MS = 12_000;
/** How long an accepting bridge gets to find the torrent. */
const READY_MS = 70_000;
/** Bridges asked for one torrent at a time: a second one in case the first is slow. */
const WANTED = 2;
/** How long one bridge gets to say yes or no before the next is asked. */
const ANSWER_MS = 4000;
const CHECK_MS = 2000;
/** Asks for one torrent are this far apart at least, and this many at most. */
const ASK_EVERY_MS = 20_000;
const MAX_ASKS = 30;
const OFFERS = 5;
/** Bridges over QUIC tried for one ask, and how long the service's list of them is good. */
const QUIC_TRIED = 3;
const LISTED_MS = 5 * 60_000;

/** The first piece a torrent wants and lacks, or null. */
export function nextNeeded(torrent) {
  // WebTorrent keeps them in a list of its own making: something to go through, not an array.
  const wanted = [...(torrent._selections ?? [])];
  const from = Math.min(...wanted.map((s) => s.from + (s.offset ?? 0)));
  if (!Number.isFinite(from)) return null;
  const to = Math.max(...wanted.map((s) => s.to));
  for (let i = from; i <= to; i++) if (!torrent.bitfield?.get(i)) return i;
  return null;
}

/** Whether a connected peer (not a web seed) has a piece. */
export const peersHave = (torrent, piece) => torrent.wires.some((w) => w.type !== 'webSeed' && w.peerPieces?.get(piece));

export class Bridges {
  /**
   * @param {object} opts
   * @param {{account: object|null, call: (action: string, args: object) => Promise<any>}} opts.social
   * @param {string[]} opts.trackers WebSocket trackers
   */
  constructor({ social, trackers, join = joinBridgeSwarm, quic = hasQuic() ? connectQuic : null, now = Date.now }) {
    this.quic = quic;
    this.listed = { bridges: [], at: -Infinity };
    this.social = social;
    this.trackers = trackers;
    this.join = join;
    this.now = now;
    this.signer = null;
    this.pass = null;
  }

  /** The member's pass and the key it is for; null with no account, or when the service gives none. */
  async #credentials() {
    const account = this.social?.account ?? null;
    if (!account) return null;
    if (this.pass && this.pass.address === account.address && this.pass.expires - this.now() > 3600_000) return { pass: this.pass, signer: this.signer };
    try {
      this.signer ??= await signerOf();
      const { pass } = await this.social.call('pass', { key: this.signer.key });
      this.pass = pass ?? null;
    } catch {
      this.pass = null;
    }
    return this.pass ? { pass: this.pass, signer: this.signer } : null;
  }

  /** Connections to bridges that listen over QUIC: those of a few the service lists that answer. */
  async #overQuic() {
    if (!this.quic) return [];
    if (this.now() - this.listed.at > LISTED_MS) {
      this.listed.at = this.now();
      try {
        const { bridges } = await this.social.call('bridges', {});
        this.listed.bridges = Array.isArray(bridges) ? bridges.filter((b) => b && typeof b.host === 'string' && /^[0-9a-f]{64}$/.test(b.hash ?? '')) : [];
      } catch {
        this.listed.bridges = [];
      }
    }
    const tried = this.listed.bridges.filter((b) => b.expires > this.now()).slice(0, QUIC_TRIED);
    const made = await Promise.all(tried.map((b) => this.quic(b)));
    // One that did not answer is not tried again until the list is read anew.
    this.listed.bridges = this.listed.bridges.filter((b) => !tried.includes(b) || made[tried.indexOf(b)]);
    return made.filter(Boolean);
  }

  /**
   * Asks bridges for a torrent, from `piece` on when given. With `torrent`, a bridge that
   * offers the connection itself is taken up on it.
   * @returns {Promise<{asked: number, accepted: number, refused: string[], ready: Promise<boolean>}>}
   *   `ready` settles once an accepting bridge has the torrent's details (true), or none has
   */
  async ask(infoHash, piece = null, torrent = null) {
    const nothing = { asked: 0, accepted: 0, refused: [], ready: Promise.resolve(false) };
    const credentials = await this.#credentials();
    if (!credentials) return nothing;
    const ask = await makeAsk({ infoHash, piece, ...credentials, now: this.now });
    const out = { asked: 0, accepted: 0, piped: 0, refused: [], ready: null };
    const direct = torrent ? await this.#overQuic() : [];
    let pending = 0;
    const met = new Set();
    // Bridges are asked one after another, so that no more of them fetch the torrent than
    // are wanted: each has a moment to say yes or no before the next is asked.
    const waiting = [];
    let asking = false;
    let enough = () => {};
    const next = () => {
      if (asking) return;
      const ch = waiting.shift();
      if (!ch) return;
      if (out.accepted >= WANTED) {
        ch.close();
        return next();
      }
      asking = true;
      out.asked += 1;
      let answered = false;
      let accepted = false;
      const move = () => {
        if (answered) return;
        answered = true;
        asking = false;
        if (out.accepted >= WANTED) enough();
        next();
      };
      const slow = setTimeout(move, ANSWER_MS);
      slow.unref?.();
      ch.onMessage((m) => {
        if (m.t === 'ok' && !accepted) {
          accepted = true;
          out.accepted += 1;
          pending += 1;
          clearTimeout(slow);
          move();
        } else if (m.t === 'ready') {
          if (m.pipe && torrent && !torrent.destroyed && ch.take) {
            // From here the connection carries the torrent: nothing more is read from it here.
            ch.send({ t: 'pipe' });
            try {
              if (torrent.addPeer(ch.take())) out.piped += 1;
            } catch {
              ch.close();
            }
          }
          settleReady(true);
        } else if (m.t === 'no') {
          if (accepted) pending -= 1;
          else out.refused.push(String(m.why ?? ''));
          if (accepted && pending === 0) settleReady(false);
          clearTimeout(slow);
          move();
        }
      });
      ch.send({ t: 'ask', ask });
    };
    let settleReady;
    out.ready = new Promise((resolve) => (settleReady = resolve));
    const giveUp = setTimeout(() => settleReady(false), ASK_MS + READY_MS);
    giveUp.unref?.();
    let swarm;
    await new Promise((resolve) => {
      const done = setTimeout(resolve, ASK_MS);
      done.unref?.();
      enough = resolve;
      waiting.push(...direct);
      next();
      this.join({
        trackers: this.trackers,
        offers: OFFERS,
        onPeer: (ch) => {
          // Several offers can reach one bridge: it is asked once.
          if (ch.id && met.has(ch.id)) return ch.close();
          if (ch.id) met.add(ch.id);
          waiting.push(ch);
          next();
        },
      })
        .then((s) => (swarm = s))
        .catch(resolve);
    });
    // The tab leaves the swarm; the connections it made stay until their bridges close them.
    swarm?.leave();
    if (out.accepted === 0) {
      clearTimeout(giveUp);
      settleReady(false);
    }
    return out;
  }

  /** Has bridges fetch what the engine's torrents need and no peer in reach has. */
  watch(engine) {
    engine.on('added', (entry) => {
      const torrent = entry.torrent;
      const hash = entry.infoHash;
      if (!hash || !torrent) return;
      let asks = 0;
      let askedAt = -Infinity;
      let asking = false;
      const ask = async (piece) => {
        // The ask for a torrent's details does not hold back the first ask for its pieces: a
        // tab drops its peers while nothing plays, and Play should not wait on that.
        if (asking || asks >= MAX_ASKS || (piece !== null && this.now() - askedAt < ASK_EVERY_MS)) return;
        asking = true;
        asks += 1;
        if (piece !== null) askedAt = this.now();
        // Keeps the "nobody in reach" notice (patience.js) back while a bridge finds the torrent.
        if (!entry.metadataKnown) entry.bridgePending = true;
        try {
          const out = await this.ask(hash, piece, torrent);
          entry.bridged = entry.bridged || out.accepted > 0;
          if (out.accepted > 0) await out.ready;
        } catch {
          // no bridge reached: the wait for peers goes on
        } finally {
          entry.bridgePending = false;
          asking = false;
        }
      };
      if (!entry.metadataKnown) {
        const first = setTimeout(() => {
          if (!entry.metadataKnown && !torrent.destroyed) ask(null);
        }, DETAILS_WAIT_MS);
        first.unref?.();
      }
      const timer = setInterval(() => {
        if (torrent.destroyed || torrent.done) return clearInterval(timer);
        if (!torrent.ready || torrent.paused) return;
        const piece = nextNeeded(torrent);
        if (piece !== null && !peersHave(torrent, piece)) ask(piece);
      }, CHECK_MS);
      timer.unref?.();
    });
  }
}
