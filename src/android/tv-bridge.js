// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Torflix on Android TV as a bridge: the half that runs in the app's page.
//
// The TV's engine (a Node process, backend.js) has no WebRTC, but the WebView showing this page
// does. So the page waits in the bridge swarm (../shared/bridge-swarm.js) for the engine,
// brings each ask to it (`tp.bridge('answer')`, `tp.bridge('fetch')`: the checks and the
// allowances are the engine's, main/bridge.js), and when the engine has the torrent, lets the
// tab keep the connection it asked on: the page copies its bytes to and from the engine over a
// WebSocket to the backend (`/pipe`, pipe-server.js), which joins it to the engine's own
// listening port. To the tab the TV is a WebRTC peer; to the engine the tab is a TCP peer.
//
// Bundled for the page by tools/android/build-page.mjs and loaded after tp-shim.js. While the
// TV's own player covers the page, Android slows the page's timers: connections stay up, and
// new asks are answered late.

import { joinBridgeSwarm } from '../shared/bridge-swarm.js';

/** How often the page asks the engine whether the bridge is switched on. */
const CHECK_MS = 30_000;
const FIRST_MESSAGE_MS = 15_000;
const PIPE_WAIT_MS = 10_000;
/** The engine is told of what the tab has taken in steps this large (pipe-server.js waits on it). */
const ACK_BYTES = 128 * 1024;

/** Copies a connection's bytes to the engine and back. `peer` is the simple-peer the ask came on. */
export function pipeToEngine(peer, { url, WebSocketImpl = globalThis.WebSocket }) {
  const ws = new WebSocketImpl(url);
  ws.binaryType = 'arraybuffer';
  const early = [];
  let taken = 0;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try {
      ws.close();
    } catch {
      // not open yet
    }
    peer.destroy();
  };
  peer.on('data', (bytes) => {
    if (ws.readyState === 1) ws.send(bytes);
    else early.push(bytes);
  });
  peer.once('close', close);
  peer.on('error', close);
  ws.onopen = () => {
    for (const bytes of early.splice(0)) ws.send(bytes);
  };
  ws.onmessage = (event) => {
    if (closed || typeof event.data === 'string') return;
    const bytes = new Uint8Array(event.data);
    // The connection takes them at the tab's pace; the engine sends no faster than it hears.
    peer.write(bytes, () => {
      taken += bytes.length;
      if (taken >= ACK_BYTES && ws.readyState === 1) {
        ws.send(JSON.stringify({ taken }));
        taken = 0;
      }
    });
  };
  ws.onclose = close;
  ws.onerror = close;
  return { close };
}

/** Hears one connection from the bridge swarm out, as main/bridge.js does where the engine has WebRTC. */
export function hear(ch, { tp, pipe }) {
  let asked = false;
  let offered = false;
  let piped = false;
  const later = (ms) => setTimeout(() => !piped && ch.close(), ms);
  const quiet = setTimeout(() => ch.close(), FIRST_MESSAGE_MS);
  ch.onMessage(async (message) => {
    if (offered && message.t === 'pipe' && !piped) {
      piped = true;
      return void pipe(ch.take());
    }
    if (asked || message.t !== 'ask') return ch.close();
    asked = true;
    clearTimeout(quiet);
    const refused = (why) => {
      ch.send({ t: 'no', why });
      later(1000);
    };
    const verdict = await tp.bridge('answer', message.ask).catch(() => ({ ok: false, why: 'failed' }));
    if (!verdict.ok) return refused(verdict.why);
    ch.send({ t: 'ok' });
    const fetched = await tp.bridge('fetch', verdict.id).catch(() => ({ ok: false }));
    if (!fetched.ok) return refused('notFound');
    offered = true;
    ch.send({ t: 'ready', name: fetched.name ?? null, pipe: true });
    later(PIPE_WAIT_MS);
  });
}

/** Keeps the page in the bridge swarm while the engine's bridge is switched on. */
export function runTvBridge({ tp, pipeUrl, join = joinBridgeSwarm, WebSocketImpl = globalThis.WebSocket, checkMs = CHECK_MS }) {
  let swarm = null;
  let joining = false;
  const check = async () => {
    let status;
    try {
      status = await tp.bridge('status');
    } catch {
      return;
    }
    const want = Boolean(status?.on && status.remote);
    if (want && !swarm && !joining) {
      joining = true;
      try {
        swarm = await join({ trackers: status.trackers, offers: 0, onPeer: (ch) => hear(ch, { tp, pipe: (peer) => pipeToEngine(peer, { url: pipeUrl, WebSocketImpl }) }) });
      } catch {
        swarm = null;
      }
      joining = false;
    } else if (!want && swarm) {
      swarm.leave();
      swarm = null;
    }
  };
  check();
  const timer = setInterval(check, checkMs);
  // A change in Settings is followed at once.
  tp.on?.('settings-changed', check);
  return { check, stop: () => (clearInterval(timer), swarm?.leave()) };
}

if (typeof window !== 'undefined' && window.tp && typeof RTCPeerConnection === 'function' && !window.__tvBridge) {
  window.__tvBridge = runTvBridge({ tp: window.tp, pipeUrl: `ws://${location.host}/pipe` });
}
