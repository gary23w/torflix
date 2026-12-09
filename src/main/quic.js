// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The bridge's QUIC listener: tabs reach it with WebTransport, with no tracker and no WebRTC
// in between.
//
// A tab that knows a bridge's address, port and certificate hash opens a WebTransport session
// to it, and one stream on that. The stream carries the ask and its answer as lines (pipes.js)
// and then becomes the tab's connection to the torrent: the bridge pipes it to its own engine.
//
// The bridge makes its own certificate (cert.js) and, while its router lets a port through
// (UPnP or NAT-PMP), tells Torflix Social where it listens. The service hands members a few
// such bridges (`GET /bridges`). A bridge nobody can reach from outside does not announce
// itself: tabs still find it in the bridge swarm, over WebRTC.
//
// The listener is `@fails-components/webtransport`, a native module. Where it is missing or
// does not load (a platform it has no build for), there is no QUIC and nothing else changes.

import crypto from 'node:crypto';
import { makeCert } from './cert.js';
import { lineChannel } from './pipes.js';
import { streamEnd } from '../shared/stream-end.js';

export const QUIC_PATH = '/bridge';
/** A new certificate this long before the one in use runs out. */
const RENEW_BEFORE_MS = 4 * 86_400_000;
const TICK_MS = 10 * 60_000;
/** How long a listener may take to come up before it counts as none. */
const READY_MS = 15_000;
const LATE = new Error('the listener did not come up');
/** Sessions at once, and streams within one: a tab needs one of each for a torrent. */
const MAX_SESSIONS = 32;
const MAX_STREAMS = 4;

/**
 * The listener library and its native transport. npm skips the transport where it has no build
 * (Windows on Arm); the library still loads then, but a server it starts never gets ready.
 */
async function loadWebTransport() {
  await import('@fails-components/webtransport-transport-http3-quiche');
  return import('@fails-components/webtransport');
}

function within(promise, ms) {
  let timer;
  const late = new Promise((_, reject) => (timer = setTimeout(() => reject(LATE), ms)));
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

async function natMapper() {
  const { default: NatAPI } = await import('@silentbot1/nat-api');
  const client = new NatAPI({ enablePMP: true, enableUPNP: true });
  return {
    map: (port) => client.map({ publicPort: port, privatePort: port, protocol: 'UDP', ttl: 1800 }),
    close: () => client.destroy().catch(() => {}),
  };
}

export class Quic {
  /**
   * @param {object} opts
   * @param {import('./bridge.js').Bridge} opts.bridge
   * @param {import('./settings.js').SettingsStore} opts.settings
   * @param {() => string} opts.serviceOf Torflix Social's address
   */
  constructor({ bridge, settings, serviceOf, load = loadWebTransport, mapper = natMapper, fetchImpl = (...a) => fetch(...a), now = Date.now, readyMs = READY_MS }) {
    this.bridge = bridge;
    this.settings = settings;
    this.serviceOf = serviceOf;
    this.load = load;
    this.readyMs = readyMs;
    this.mapper = mapper;
    this.fetch = fetchImpl;
    this.now = now;
    this.server = null;
    this.cert = null;
    this.port = 0;
    this.sessions = 0;
    this.nat = null;
    this.mapped = false;
    this.announcedAt = -Infinity;
    this.timer = null;
    this.working = Promise.resolve();
    /** Why there is no listener, for Settings: 'off', 'unavailable', 'port', or null when there is one. */
    this.why = 'off';
  }

  get want() {
    const b = this.settings.settings.bridge;
    return this.bridge.on && b.quic ? b.quicPort : 0;
  }

  start() {
    this.settings.on('change', () => this.#soon());
    this.timer = setInterval(() => this.#soon(), TICK_MS);
    this.timer.unref?.();
    this.#soon();
  }

  async stop() {
    clearInterval(this.timer);
    this.settings = { settings: { bridge: { quic: false, quicPort: 0 } }, on() {} };
    this.#soon();
    await this.working;
  }

  /** One change at a time: opening and closing a listener both take a moment. */
  #soon() {
    this.working = this.working.then(() => this.#apply()).catch((err) => console.error(`[quic] ${err?.message ?? err}`));
    return this.working;
  }

  async #apply() {
    const port = this.want;
    const stale = this.cert && this.cert.expires - this.now() < RENEW_BEFORE_MS;
    if (this.server && (port !== this.port || stale)) await this.#close();
    if (!port) {
      this.why = 'off';
      return;
    }
    if (!this.server) await this.#open(port);
    if (this.server) await this.#announce();
  }

  async #open(port) {
    let lib;
    try {
      lib = await this.load();
    } catch {
      if (this.why !== 'unavailable') console.log('[quic] no QUIC listener in this build');
      this.why = 'unavailable';
      return;
    }
    const cert = makeCert({ now: this.now() });
    const server = new lib.Http3Server({ port, host: '0.0.0.0', secret: crypto.randomBytes(24).toString('hex'), cert: cert.cert, privKey: cert.key });
    try {
      server.startServer();
      // Never waited on for good: every later change, and stopping, waits behind this one.
      await within(server.ready, this.readyMs);
    } catch (err) {
      if (err === LATE) console.log('[quic] the listener did not come up');
      this.why = err === LATE ? 'unavailable' : 'port';
      try {
        server.stopServer();
      } catch {
        // never started
      }
      return;
    }
    Object.assign(this, { server, cert, port, why: null, mapped: false, announcedAt: -Infinity });
    console.log(`[quic] listening for tabs on UDP ${port}`);
    this.#accept(server).catch(() => {});
    // The router is asked to let the port through; where it will not, the bridge is not announced.
    try {
      this.nat = await this.mapper();
      await this.nat.map(port);
      this.mapped = this.server === server;
    } catch {
      this.mapped = false;
    }
  }

  async #close() {
    const { server, nat } = this;
    Object.assign(this, { server: null, cert: null, port: 0, nat: null, mapped: false });
    try {
      server?.stopServer();
      await server?.closed;
    } catch {
      // gone already
    }
    await nat?.close();
  }

  async #accept(server) {
    const sessions = server.sessionStream(QUIC_PATH).getReader();
    for (;;) {
      const { value: session, done } = await sessions.read();
      if (done || this.server !== server) return;
      if (this.sessions >= MAX_SESSIONS) {
        session.close();
        continue;
      }
      this.sessions += 1;
      this.#hear(session)
        .catch(() => {})
        .finally(() => (this.sessions -= 1));
    }
  }

  async #hear(session) {
    await session.ready;
    const streams = session.incomingBidirectionalStreams.getReader();
    session.closed.catch(() => {}).finally(() => streams.cancel().catch(() => {}));
    for (let n = 0; n < MAX_STREAMS; n++) {
      const { value: stream, done } = await streams.read();
      if (done) return;
      this.bridge.take(lineChannel(streamEnd(stream)), { becomes: true });
    }
    await session.closed.catch(() => {});
  }

  /** Tells the service where this bridge listens, while the router lets the port through. */
  async #announce() {
    const service = this.serviceOf();
    if (!this.mapped || !service || this.now() - this.announcedAt < TICK_MS - 60_000) return;
    this.announcedAt = this.now();
    try {
      await this.fetch(`${service.replace(/\/+$/, '')}/v1/social/bridges`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ port: this.port, hash: this.cert.hash, expires: this.cert.expires }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      // again at the next tick
    }
  }

  /** For Settings and for a tab on this machine: where it listens and by which certificate. */
  status() {
    return { listening: Boolean(this.server), port: this.port, hash: this.cert?.hash ?? null, expires: this.cert?.expires ?? null, announced: this.mapped, why: this.why };
  }
}
