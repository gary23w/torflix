// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Reaching bridges over QUIC (WebTransport), where the browser has it.
//
// Torflix Social gives a member a few bridges that listen for tabs: an address, a port and the
// hash of the certificate the bridge made for itself (../main/quic.js). The tab connects to
// each directly: no tracker and no WebRTC signalling in between. On the one stream it opens,
// it asks as it does in the bridge swarm, and a bridge that fetches the torrent then lets
// that stream become the tab's connection to it.

import { Duplex } from 'streamx';
import { lineChannel } from '../shared/line-channel.js';
import { streamEnd } from '../shared/stream-end.js';

/** How long a bridge gets to answer the connection: one that cannot be reached says nothing. */
const CONNECT_MS = 4000;

export const hasQuic = () => typeof globalThis.WebTransport === 'function';

/** `https://host:port/bridge`, an IPv6 address in brackets. */
export const urlOf = ({ host, port }) => `https://${host.includes(':') ? `[${host}]` : host}:${port}/bridge`;

/**
 * A far end (stream-end.js) as the connection WebTorrent takes for a peer: a stream of the
 * peer protocol's bytes that is connected already and has an id.
 */
export function peerOf(end, id, { host = null, port = null } = {}) {
  let waiting = null;
  const conn = new Duplex({
    write(data, cb) {
      if (end.write(data) === false) waiting = cb;
      else cb(null);
    },
    read(cb) {
      end.resume();
      cb(null);
    },
    destroy(cb) {
      end.close();
      cb(null);
    },
  });
  end.onDrain(() => {
    const cb = waiting;
    waiting = null;
    cb?.(null);
  });
  end.onData((bytes) => {
    if (!conn.push(bytes)) end.pause();
  });
  end.onClose(() => conn.destroy());
  return Object.assign(conn, { id, connected: true, remoteAddress: host, remotePort: port });
}

/**
 * Connects to one bridge. Resolves to a channel (as bridge-swarm.js makes them) whose `take()`
 * gives the connection for the torrent, or null when the bridge did not answer.
 */
export async function connectQuic(bridge, { WebTransportImpl = globalThis.WebTransport, timeoutMs = CONNECT_MS } = {}) {
  let session = null;
  try {
    const hash = Uint8Array.from(bridge.hash.match(/../g), (h) => parseInt(h, 16));
    session = new WebTransportImpl(urlOf(bridge), { serverCertificateHashes: [{ algorithm: 'sha-256', value: hash }] });
    let late = null;
    await Promise.race([session.ready, new Promise((_, reject) => (late = setTimeout(() => reject(new Error('timeout')), timeoutMs)))]).finally(() => clearTimeout(late));
    const end = streamEnd(await session.createBidirectionalStream());
    end.onClose(() => {
      try {
        session.close();
      } catch {
        // closed already
      }
    });
    const id = `quic:${bridge.host}:${bridge.port}`;
    const ch = lineChannel(end);
    return { ...ch, id, take: () => peerOf(ch.raw(), id, bridge) };
  } catch {
    try {
      session?.close();
    } catch {
      // never opened
    }
    return null;
  }
}
