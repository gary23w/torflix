// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Which torrents a browser tab can play right now. A tab reaches only peers that speak WebRTC,
// and those meet through the WebSocket trackers (../shared/web-trackers.js): a torrent with a
// complete copy listed there can be streamed, one with none cannot, however well seeded it is
// among ordinary peers. So the trackers are asked (one "scrape" for a whole list of torrents),
// and the web app shows only what they say is there. Answers are kept for a minute.
//
// No tracker answering means nothing is known to be playable, which is also true: without a
// tracker the tab would find no peer.

const KEEP_MS = 60_000;
const TIMEOUT_MS = 4000;
const BATCH = 100;

/** An info hash (hex) as the trackers take it: its 20 bytes as a string. */
const binary = (hex) => hex.replace(/../g, (pair) => String.fromCharCode(parseInt(pair, 16)));
const hexOf = (bin) => [...bin].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');

export class Reach {
  /** @param {{trackers: string[], Socket?: typeof WebSocket, now?: () => number}} opts */
  constructor({ trackers, Socket = WebSocket, now = Date.now }) {
    this.trackers = trackers;
    this.Socket = Socket;
    this.now = now;
    /** Info hash -> `{ at, seeded }`. */
    this.known = new Map();
  }

  /** Complete copies of each torrent one tracker lists; an empty Map if it does not answer. */
  #ask(tracker, hashes) {
    return new Promise((resolve) => {
      const seeds = new Map();
      let ws;
      const done = () => {
        clearTimeout(timer);
        try {
          ws?.close();
        } catch {
          // closed already
        }
        resolve(seeds);
      };
      const timer = setTimeout(done, TIMEOUT_MS);
      try {
        ws = new this.Socket(tracker);
      } catch {
        return done();
      }
      ws.onopen = () => ws.send(JSON.stringify({ action: 'scrape', info_hash: hashes.map(binary) }));
      ws.onerror = done;
      ws.onclose = done;
      ws.onmessage = ({ data }) => {
        try {
          const files = JSON.parse(data)?.files ?? {};
          for (const [key, counts] of Object.entries(files)) seeds.set(hexOf(key), Number(counts?.complete) || 0);
        } catch {
          // not an answer to this
        }
        done();
      };
    });
  }

  /** The info hashes of `hashes` that a tab can stream now. */
  async playable(hashes) {
    const wanted = [...new Set(hashes.filter((h) => /^[0-9a-f]{40}$/.test(h)))];
    const stale = wanted.filter((h) => !(this.now() - (this.known.get(h)?.at ?? -Infinity) < KEEP_MS));
    for (let i = 0; i < stale.length; i += BATCH) {
      const batch = stale.slice(i, i + BATCH);
      const answers = await Promise.all(this.trackers.map((t) => this.#ask(t, batch)));
      for (const h of batch) {
        // The trackers overlap: the largest count any one gives, never their sum.
        const seeds = Math.max(0, ...answers.map((a) => a.get(h) ?? 0));
        this.known.set(h, { at: this.now(), seeded: seeds > 0, seeds });
      }
    }
    return new Set(wanted.filter((h) => this.known.get(h)?.seeded));
  }

  /** How many complete copies of one torrent the trackers list (for the bridge swarm: bridges online). */
  async seeds(hash) {
    await this.playable([hash]);
    return this.known.get(hash)?.seeds ?? 0;
  }
}

/**
 * Has the community's lists (feeds, the top list, profiles, the watching row) carry only posts
 * this tab can play. A member's own posts stay, so a post does not seem to vanish; how many
 * were left out is said in `unplayable`. While `everything()` says so (the relay answers, which
 * can fetch any torrent: relay.js), nothing is left out.
 */
export function onlyPlayable(social, reach, { everything = async () => false } = {}) {
  const call = social.call.bind(social);
  social.call = async (action, args) => {
    const out = await call(action, args);
    if (!Array.isArray(out?.posts) || (await everything())) return out;
    const playable = await reach.playable(out.posts.map((p) => p.infoHash));
    const posts = out.posts.filter((p) => p.mine || playable.has(p.infoHash)).map((p) => ({ ...p, playable: playable.has(p.infoHash) }));
    return { ...out, posts, unplayable: out.posts.length - posts.length };
  };
}
