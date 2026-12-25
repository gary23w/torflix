// SPDX-License-Identifier: MIT OR Apache-2.0
//
// How long the web app waits for a torrent nobody in reach is sharing.
//
// The seeder counts on Browse and Search come from the indexes and count ordinary peers, which
// a browser tab cannot connect to. What a tab can reach is whoever announced the same torrent
// on the WebSocket trackers: other tabs, and Torflix on a computer. Each tracker says how many
// those are when it answers an announce, within a second or two. So, unlike the desktop, the
// web app often knows early that waiting is pointless, and can say so instead of sitting on
// "Fetching torrent details…" for the engine's full minute and a half.
//
// With a relay (relay.js) the wait goes on while it is asked, and this notice is for when it
// has no answer either.
//
// `watchReach` collects those answers for every torrent whose details are still unknown and
// asks `givesUp` once a second; when it says yes, the add fails with a message of its own and
// whatever asked (Play, a title page's next copy) moves on.

const TICK_MS = 1000;
/** Trackers that all say "nobody else": long enough for Torflix on a computer to announce after a title page warmed it up. */
const NOBODY_MS = 8000;
/** No tracker answering at all. */
const SILENCE_MS = 20_000;
/** Peers on the trackers, none of whose offers were answered. */
const UNANSWERED_MS = 35_000;
const NEEDS_ACCOUNT = 'Nobody a browser can reach is sharing this copy right now. Members of Torflix Social play it through the Torflix relay: create a free account under Social, then try again.';
const NOBODY = 'Nobody is sharing this copy right now, or the Torflix relay could not reach them. Torflix on a computer or a TV reaches far more of the swarm.';
const ELSEWHERE = 'and nobody a browser can reach is sharing this copy. Torflix on a computer or a TV plays it from the whole swarm.';

/** When the relay's day ends (its allowances are counted per day in UTC), in the viewer's own time. */
export function relayDayEnds(now = new Date()) {
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  return next.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

/** The day the relay serves again when its 30-day budget is used up, or null when that is just the next day. */
export function relayMonthEnds(resetsAt, now = new Date()) {
  if (!resetsAt || resetsAt - now.getTime() <= 24 * 3600_000) return null;
  return new Date(resetsAt).toLocaleDateString([], { day: 'numeric', month: 'long' });
}

/**
 * What a viewer is told when nothing in reach sends a torrent's details: why the relay did not
 * either, when it said (src/web/relay.js `refused`), rather than that nobody is sharing it.
 */
export function nobodyMessage({ needsAccount = false, refused = null, resetsAt = null } = {}, now = new Date()) {
  if (needsAccount) return NEEDS_ACCOUNT;
  const month = relayMonthEnds(resetsAt, now);
  if (refused === 'relayAllowance' && month) return `The Torflix relay has used up this month's allowance for all members (it starts again on ${month}), ${ELSEWHERE}`;
  if (refused === 'relayAllowance') return `The Torflix relay has used up today's allowance for all members (it starts again at ${relayDayEnds(now)}), ${ELSEWHERE}`;
  if (refused === 'memberAllowance') return `You have used up your Torflix relay allowance for today (it starts again at ${relayDayEnds(now)}), ${ELSEWHERE}`;
  if (refused === 'banned') return `The Torflix relay does not serve this account, ${ELSEWHERE}`;
  return NOBODY;
}

/**
 * Whether to stop waiting for a torrent's details.
 * @param {object} reach
 * @param {number} reach.elapsedMs since the torrent was added
 * @param {number} reach.trackersAsked WebSocket trackers the torrent announces to
 * @param {number} reach.trackersAnswered how many of them have answered so far
 * @param {number} reach.others peers other than this tab on the trackers that answered (the
 *   largest count any one of them gave; they overlap, so they are not added up)
 * @param {number} reach.offersAnswered WebRTC connections that got as far as an answer
 * @returns {boolean} true to give up now; false to keep waiting (the engine's own limit of
 *   90 seconds still applies)
 */
export function givesUp({ elapsedMs, trackersAsked, trackersAnswered, others, offersAnswered }) {
  // A connection is being made: that is what the wait is for.
  if (offersAnswered > 0) return false;
  // No tracker to ask, or none answering: nobody can be met at all.
  if (trackersAsked === 0) return elapsedMs >= SILENCE_MS;
  if (trackersAnswered === 0) return elapsedMs >= SILENCE_MS;
  // Someone is there but has not answered an offer: likely behind a network a tab cannot cross.
  if (others > 0) return elapsedMs >= UNANSWERED_MS;
  // Every tracker says nobody; a little longer when some have yet to say.
  return elapsedMs >= (trackersAnswered >= trackersAsked ? NOBODY_MS : NOBODY_MS * 2);
}

/** Follows every torrent the engine adds until its details are known or `givesUp` says stop. */
export function watchReach(engine) {
  engine.on('added', (entry) => {
    const torrent = entry.torrent;
    const answered = new Map();
    let hooked = null;
    const timer = setInterval(() => {
      if (entry.metadataKnown || entry.error || torrent.destroyed) return clearInterval(timer);
      // The relay is being asked for the details (relay.js), or a bridge is finding the
      // torrent (bridges.js): their answer decides.
      if (entry.relayPending || entry.bridgePending) return;
      // The tracker client exists once the torrent's hash is known and discovery has started.
      const client = torrent.discovery?.tracker ?? null;
      if (client && client !== hooked) {
        hooked = client;
        client.on('update', (data) => {
          if (/^wss?:/.test(data.announce ?? '')) answered.set(data.announce, Math.max(0, (data.complete ?? 0) + (data.incomplete ?? 0) - 1));
        });
      }
      const reach = {
        elapsedMs: Date.now() - entry.addedAt,
        trackersAsked: (torrent.announce ?? []).filter((u) => /^wss?:/.test(u)).length,
        trackersAnswered: answered.size,
        others: Math.max(0, ...answered.values()),
        offersAnswered: torrent._peersLength ?? torrent.numPeers ?? 0,
      };
      if (!givesUp(reach)) return;
      clearInterval(timer);
      entry.timeoutMessage = nobodyMessage({ needsAccount: entry.relayNeedsAccount, refused: entry.relayRefused, resetsAt: entry.relayResetsAt });
      entry.deadline(0);
    }, TICK_MS);
  });
}
