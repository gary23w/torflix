// SPDX-License-Identifier: MIT OR Apache-2.0
//
// What a browser tab can play right now, and Browse showing only that.
//
// A tab reaches WebRTC peers only (reach.js). A member of Torflix Social reaches the rest of
// the swarm through the relay (relay.js) while their allowance lasts, and through Torflix
// bridges (bridges.js) whenever some are online. With neither, only torrents whose WebRTC
// swarm has a whole copy start, so Browse shows only those, and says why and where the rest
// plays (Torflix on a computer). No poster is offered for something that would not start.
//
// Bridges lift the limit by themselves: once enough of them announce in the bridge swarm
// (`BRIDGES_FOR_ALL`), a member's tab is treated as able to play anything again, relay or
// not. As more people run Torflix on a computer, this limit applies less and less.
//
// A visitor who has not joined sees Browse whole: joining is what lets them play it, and the
// prompt that offers it is bridge-prompt.js.

import { BRIDGE_SWARM } from '../shared/social/pass.js';
import { bestScore } from '../main/browse.js';

/** Bridges announced in the bridge swarm that make everything playable for a member. */
export const BRIDGES_FOR_ALL = 1;
/** Torrents of one title asked about (the best seeded first): one that plays is enough. */
const PER_TITLE = 5;

/** The info hashes behind Browse's titles, a few per title. */
export function hashesOf(view) {
  const titles = [view.hero, ...(view.rows ?? []).flatMap((r) => r.items)].filter(Boolean);
  return [...new Set(titles.flatMap((t) => (t.torrents ?? []).slice(0, PER_TITLE).map((x) => x.infoHash?.toLowerCase()).filter(Boolean)))];
}

/**
 * Browse's view with only the titles a tab can play: each keeps the torrents of it that play
 * (`playable`, a Set of info hashes) and its best among them; rows left empty go, and the hero
 * is the first title left when it is not playable itself. `limited` says why, for the page:
 * `{ refused, resetsAt, hidden }` (`hidden`: titles left out).
 */
export function limitRows(view, playable, { refused = null, resetsAt = null } = {}) {
  const done = new Map();
  const limit = (t) => {
    if (done.has(t.key)) return done.get(t.key);
    const torrents = (t.torrents ?? []).slice(0, PER_TITLE).filter((x) => x.infoHash && playable.has(x.infoHash.toLowerCase()));
    const out = torrents.length > 0 ? { ...t, torrents, best: torrents.reduce((best, x) => (best && bestScore(best) >= bestScore(x) ? best : x), null) } : null;
    done.set(t.key, out);
    return out;
  };
  const rows = (view.rows ?? []).map((r) => ({ ...r, items: r.items.map(limit).filter(Boolean) })).filter((r) => r.items.length > 0);
  const hero = (view.hero ? limit(view.hero) : null) ?? rows[0]?.items[0] ?? null;
  const hidden = [...done.values()].filter((t) => t === null).length;
  return { ...view, hero, rows, limited: { refused, resetsAt, hidden } };
}

export class Watchable {
  /**
   * @param {object} opts
   * @param {{available: () => Promise<boolean>, spentNow: () => object|null}} opts.relay
   * @param {{playable: (hashes: string[]) => Promise<Set<string>>, seeds: (hash: string) => Promise<number>}} opts.reach
   * @param {{account: object|null}} opts.social
   */
  constructor({ relay, reach, social }) {
    this.relay = relay;
    this.reach = reach;
    this.social = social;
  }

  /** Bridges announced in the bridge swarm now (0 when no tracker answers). */
  async bridges() {
    return this.reach.seeds(BRIDGE_SWARM).catch(() => 0);
  }

  /**
   * Where this tab stands: `{ member, everything, refused, resetsAt, bridges }`. `everything`:
   * a member who can play anything (the relay serves them, or bridges are online); `refused`:
   * why the relay does not (relay.js `spent`, or 'unavailable' when it does not answer).
   */
  async status() {
    if (!this.social?.account) return { member: false, everything: false, refused: null, resetsAt: null, bridges: 0 };
    const [relayOk, bridges] = await Promise.all([this.relay.available().catch(() => false), this.bridges()]);
    const spent = relayOk ? null : this.relay.spentNow?.() ?? null;
    return { member: true, everything: relayOk || bridges >= BRIDGES_FOR_ALL, refused: relayOk ? null : spent?.code ?? 'unavailable', resetsAt: spent?.resetsAt ?? null, bridges };
  }

  /** Whether a member's tab can play anything now (false for a visitor). */
  async everything() {
    return (await this.status()).everything;
  }

  /**
   * A title page's copies (`{ torrents, best, ... }`) as this tab should see them: when it can
   * play only some, just those, so Play picks one that starts. None playable: left whole (the
   * play that fails then offers the app).
   */
  async copies(page) {
    if (!page?.torrents?.length) return page;
    const s = await this.status();
    if (!s.member || s.everything) return page;
    const playable = await this.reach.playable(page.torrents.map((t) => t.infoHash?.toLowerCase()).filter(Boolean)).catch(() => new Set());
    const torrents = page.torrents.filter((t) => t.infoHash && playable.has(t.infoHash.toLowerCase()));
    if (torrents.length === 0) return page;
    return { ...page, torrents, best: torrents.reduce((best, x) => (best && bestScore(best) >= bestScore(x) ? best : x), null) };
  }

  /** Browse's view as this tab should see it: whole, or only what it can play. */
  async rows(view) {
    if (!view || view.disabled) return view;
    const s = await this.status();
    if (!s.member || s.everything) return view;
    const playable = await this.reach.playable(hashesOf(view)).catch(() => new Set());
    return limitRows(view, playable, s);
  }
}

/** Apply the same playable-copy check to catalogue pages and incremental matches. */
export function watchCatalogue(browse, watchable, send) {
  const filter = async (payload) => {
    const view = await watchable.rows({ rows: [{ items: payload.items }] });
    return { ...payload, items: view.rows.flatMap((row) => row.items) };
  };
  const catalogue = browse.catalogue.bind(browse);
  browse.catalogue = async (...args) => filter(await catalogue(...args));
  browse.on('catalogue-progress', (payload) => {
    filter(payload).then((view) => send('catalogue-progress', view)).catch(() => {});
  });
}
