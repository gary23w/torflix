// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Connections that reach a bridge by a way the engine does not speak, joined to the engine.
//
// The engine takes peers over TCP, uTP and, on a computer, WebRTC. A tab can also reach a bridge
// over a QUIC stream (quic.js), and on a TV over a WebRTC connection that the app's WebView
// holds, not the engine (android/tv-bridge.js). Either way the tab speaks the ordinary peer
// protocol on it, so the bridge needs no second engine: it connects to its own engine's
// listening port on this machine and copies the bytes both ways. To the engine, the tab is a
// peer that connected over TCP from 127.0.0.1.
//
// A far end is `{ onData(fn), write(bytes), onDrain(fn), pause(), resume(), onClose(fn),
// close() }`: `write` returns false when it wants no more until it calls what `onDrain` gave it.

import net from 'node:net';

/** Open at once: more tabs than this are not being served by one bridge anyway. */
export const MAX_PIPES = 24;

export class Pipes {
  /** @param {{ portOf: () => number }} opts the engine's listening TCP port, 0 while it has none */
  constructor({ portOf, connect = net.connect }) {
    this.portOf = portOf;
    this.connect = connect;
    /** The local ports the pipes connected from: how the engine's wires are told apart. */
    this.ports = new Set();
  }

  /** Whether a wire of the engine is a tab's, come through a pipe. */
  has(wire) {
    return wire.type === 'tcpIncoming' && this.ports.has(wire.remotePort) && /^(::ffff:)?127\.0\.0\.1$/.test(wire.remoteAddress ?? '');
  }

  /** Joins a far end to the engine; false when it cannot be (and the far end is closed). */
  open(far) {
    const port = this.portOf();
    if (!port || this.ports.size >= MAX_PIPES) {
      far.close();
      return false;
    }
    const socket = this.connect({ host: '127.0.0.1', port });
    let local = 0;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      // The engine may still hold the wire for a moment: its port number is not reused that fast.
      setTimeout(() => this.ports.delete(local), 5000).unref?.();
      socket.destroy();
      far.close();
    };
    socket.once('connect', () => {
      local = socket.localPort;
      this.ports.add(local);
    });
    socket.on('error', close);
    socket.on('close', close);
    socket.on('data', (bytes) => {
      if (far.write(bytes) === false) socket.pause();
    });
    far.onDrain(() => socket.resume());
    socket.on('drain', () => far.resume());
    far.onData((bytes) => {
      if (closed) return;
      // Written before the socket connects, it waits in the socket.
      if (!socket.write(bytes)) far.pause();
    });
    far.onClose(close);
    return true;
  }
}

export { lineChannel } from '../shared/line-channel.js';
