// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Links from Torflix in a browser tab to Torflix on the same computer.
//
// A tab plays only what WebRTC peers, the relay and bridges bring it; the app reaches the whole
// swarm. So where a tab cannot play something, it offers "Play in the Torflix app": a
// `torflix://open?link=<magnet>` link, which the browser hands to the app once the viewer
// allows it (the app registers the scheme: src/main/main.js). The app opens the torrent as if
// its magnet link were pasted, and the viewer presses Play there: a page never starts a
// download by itself. `torflix://open` alone just brings the app forward.

export const APP_SCHEME = 'torflix';
/** Where the apps are: the repository's latest release. */
export const APP_URL = 'https://github.com/gary23w/torflix/releases/latest';

const HASH = /^[0-9a-f]{40}$/i;
const MAX_LINK = 16 * 1024;

/**
 * The link that opens a torrent in the app: its magnet link, or one made from its info hash
 * (a .torrent address is not passed on: the app would fetch it from wherever it points).
 * `torflix://open` when neither is known.
 */
export function appLink({ source = null, infoHash = null } = {}) {
  let magnet = typeof source === 'string' && /^magnet:\?/i.test(source) && source.length <= MAX_LINK ? source : null;
  if (!magnet && typeof infoHash === 'string' && HASH.test(infoHash)) magnet = `magnet:?xt=urn:btih:${infoHash.toLowerCase()}`;
  return magnet ? `${APP_SCHEME}://open?link=${encodeURIComponent(magnet)}` : `${APP_SCHEME}://open`;
}

/**
 * What a `torflix://` address asks the app to open: the magnet link, '' to only come forward,
 * or null when it is not such an address (or asks for anything else).
 */
export function linkFromAppUrl(address) {
  if (typeof address !== 'string' || address.length > MAX_LINK * 4) return null;
  let url;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  if (url.protocol !== `${APP_SCHEME}:` || url.hostname !== 'open') return null;
  const link = url.searchParams.get('link');
  if (link === null) return '';
  return /^magnet:\?/i.test(link) && link.length <= MAX_LINK ? link : null;
}
