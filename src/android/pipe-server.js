// SPDX-License-Identifier: MIT OR Apache-2.0
//
// `/pipe` on the TV backend: a WebSocket from the app's page that carries one tab's connection
// to the torrent (tv-bridge.js), joined here to the engine (main/pipes.js).
//
// The page cannot make a WebSocket wait, so the engine is held back here instead: the page
// says how much the tab has taken (`{ "taken": bytes }`, a text message), and no more than
// AHEAD bytes are ever on their way that it has not said so for.

import { WebSocketServer } from 'ws';

/** Sent and not yet taken by the tab, at most. */
export const AHEAD = 1024 * 1024;

/** A WebSocket from the page as a far end for a pipe. */
export function socketEnd(ws) {
  let ahead = 0;
  let full = false;
  let onDrain = () => {};
  let onData = () => {};
  ws.on('message', (data, isBinary) => {
    if (isBinary) return onData(data);
    let taken = 0;
    try {
      taken = Number(JSON.parse(data.toString()).taken);
    } catch {
      // not a count
    }
    if (!(taken > 0)) return;
    ahead = Math.max(0, ahead - taken);
    if (full && ahead < AHEAD / 2) {
      full = false;
      onDrain();
    }
  });
  ws.on('error', () => {});
  return {
    onData: (fn) => (onData = fn),
    write(bytes) {
      if (ws.readyState !== 1) return true;
      ahead += bytes.length;
      ws.send(bytes, { binary: true });
      if (ahead >= AHEAD) full = true;
      return !full;
    },
    onDrain: (fn) => (onDrain = fn),
    pause: () => ws.pause(),
    resume: () => ws.resume(),
    onClose: (fn) => ws.once('close', fn),
    close: () => ws.terminate(),
  };
}

/**
 * Serves `/pipe` on an HTTP server.
 * @param {import('node:http').Server} server
 * @param {object} opts
 * @param {import('../main/pipes.js').Pipes} opts.pipes
 * @param {(req: import('node:http').IncomingMessage) => boolean} opts.allowed whether the request is the app's page
 */
export function servePipes(server, { pipes, allowed }) {
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 4 * 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url, 'http://x').pathname !== '/pipe' || !allowed(req)) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => pipes.open(socketEnd(ws)));
  });
  return wss;
}
