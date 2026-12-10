// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The bridge swarm: where a browser tab finds Torflix bridges (src/main/bridge.js).
//
// It is one fixed "torrent" (BRIDGE_SWARM, a name and nothing more) on the WebSocket trackers.
// Bridges announce there and wait; a tab announces with a few WebRTC offers, the tracker passes
// them to peers of the swarm, and those that answer are connections to bridges. A tab leaves
// again as soon as it has asked, so the swarm is bridges and little else. Over such a
// connection goes one short exchange in JSON (an ask and its answers); the video itself comes
// the ordinary way, the bridge being a WebRTC peer of that torrent's own swarm.

import { BRIDGE_SWARM } from './social/pass.js';

/** Messages are one JSON object each, this long at most. */
export const MAX_MESSAGE = 8 * 1024;

const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

/** One connection of the swarm: JSON objects in and out. */
function channel(peer) {
  const decoder = new TextDecoder();
  return {
    id: peer.id ?? null,
    send(message) {
      try {
        peer.send(JSON.stringify(message));
      } catch {
        // closed meanwhile
      }
    },
    /** `fn(message)` for each object received; anything else closes the connection. */
    onMessage(fn) {
      peer.on('data', (data) => {
        try {
          const text = typeof data === 'string' ? data : decoder.decode(data);
          if (text.length > MAX_MESSAGE) throw new Error('too long');
          const message = JSON.parse(text);
          if (!message || typeof message !== 'object') throw new Error('not an object');
          fn(message);
        } catch {
          peer.destroy();
        }
      });
    },
    onClose(fn) {
      peer.once('close', fn);
    },
    /**
     * The connection itself, once the messages are done: what was a channel for an ask becomes
     * the connection to the torrent (a tab gives it to its engine; a TV pipes it to its own).
     */
    take() {
      peer.removeAllListeners('data');
      return peer;
    },
    close() {
      try {
        peer.destroy();
      } catch {
        // gone already
      }
    },
  };
}

/**
 * Joins the bridge swarm.
 * @param {object} opts
 * @param {string[]} opts.trackers WebSocket trackers
 * @param {number} opts.offers WebRTC offers made at each announce: a tab makes some, a bridge
 *   none (it answers)
 * @param {(channel: ReturnType<typeof channel>) => void} opts.onPeer called once per connection made
 * @returns {Promise<{leave: () => void}>}
 */
export async function joinBridgeSwarm({ trackers, offers, onPeer, swarm = BRIDGE_SWARM }) {
  const { default: Client } = await import('bittorrent-tracker/client');
  const client = new Client({
    infoHash: swarm,
    peerId: hex(crypto.getRandomValues(new Uint8Array(20))),
    announce: trackers,
    // The engine's own port is not this swarm's business; WebSocket trackers ignore it.
    port: 6881,
    getAnnounceOpts: () => ({ uploaded: 0, downloaded: 0, left: offers > 0 ? 1 : 0 }),
  });
  client.on('error', () => {});
  client.on('warning', () => {});
  client.on('peer', (peer) => {
    peer.on('error', () => {});
    if (peer.connected) onPeer(channel(peer));
    else peer.once('connect', () => onPeer(channel(peer)));
  });
  client.start({ numwant: offers });
  return {
    /** Asks the trackers again now (a tab that found nobody yet). */
    again: () => client.update({ numwant: offers }),
    leave: () => {
      try {
        client.stop();
      } catch {
        // not started
      }
      // The trackers get the "stopped" before the sockets close.
      setTimeout(() => client.destroy(), 500);
    },
  };
}
