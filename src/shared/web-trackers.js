// SPDX-License-Identifier: MIT OR Apache-2.0
//
// WebSocket trackers, added to every torrent by the web app and by Torflix on a computer. A
// browser tab cannot open the TCP and UDP connections an ordinary swarm uses; it meets peers
// over WebRTC only, and these trackers are where WebRTC peers find each other: they pass the
// first offer and answer between two peers of a torrent and nothing else. Torflix on a
// computer announces here too, so what it has, a browser can get from it.
//
// Run by volunteers for WebTorrent. They see a torrent's hash and the addresses of those
// asking for it, as any tracker does.

export const WEB_TRACKERS = ['wss://tracker.openwebtorrent.com', 'wss://tracker.webtorrent.dev'];
