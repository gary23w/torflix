// SPDX-License-Identifier: MIT OR Apache-2.0

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Quic, QUIC_PATH } from '../src/main/quic.js';
import { connectQuic, urlOf } from '../src/web/quic.js';

const settle = () => new Promise((r) => setTimeout(r, 10));

/** The listener library, as far as quic.js uses it. */
function fakeLib() {
  const lib = { servers: [] };
  lib.Http3Server = class {
    constructor(opts) {
      Object.assign(this, { opts, started: false, stopped: false, ready: Promise.resolve(), closed: Promise.resolve() });
      lib.servers.push(this);
    }
    startServer() {
      if (this.opts.port === 5555) throw new Error('in use');
      this.started = true;
    }
    stopServer() {
      this.stopped = true;
      this.sessions?.close();
    }
    sessionStream(path) {
      assert.equal(path, QUIC_PATH);
      return new ReadableStream({ start: (c) => (this.sessions = c) });
    }
  };
  return lib;
}

function rig({ maps = true } = {}) {
  const clock = { at: Date.UTC(2027, 0, 1) };
  const settings = Object.assign(new EventEmitter(), { settings: { bridge: { quic: true, quicPort: 46881 } } });
  const taken = [];
  const bridge = { on: true, take: (ch, opts) => taken.push([ch, opts]) };
  const posted = [];
  const lib = fakeLib();
  const quic = new Quic({
    bridge,
    settings,
    serviceOf: () => 'https://social.example',
    load: async () => lib,
    mapper: async () => ({ map: async () => (maps ? null : Promise.reject(new Error('no router'))), close: async () => {} }),
    fetchImpl: async (url, init) => void posted.push([url, JSON.parse(init.body)]),
    now: () => clock.at,
  });
  const change = async (patch) => {
    Object.assign(settings.settings.bridge, patch);
    settings.emit('change');
    await quic.working;
  };
  return { quic, lib, settings, bridge, taken, posted, clock, change };
}

test('a bridge listens over QUIC with a certificate of its own and says where, while its router lets the port through', async () => {
  const { quic, lib, posted, taken, clock, change } = rig();
  quic.start();
  await quic.working;
  const [server] = lib.servers;
  assert.equal(server.started, true);
  assert.equal(server.opts.port, 46881);
  const x = new crypto.X509Certificate(server.opts.cert);
  const status = quic.status();
  assert.deepEqual([status.listening, status.port, status.announced, status.why], [true, 46881, true, null]);
  assert.equal(status.hash, x.fingerprint256.replaceAll(':', '').toLowerCase());
  assert.deepEqual(posted, [['https://social.example/v1/social/bridges', { port: 46881, hash: status.hash, expires: status.expires }]]);

  // A tab's stream is heard as any connection is, and may become the tab's connection.
  const streams = new ReadableStream({ start: (c) => c.enqueue({ readable: new ReadableStream(), writable: new WritableStream() }) });
  server.sessions.enqueue({ ready: Promise.resolve(), closed: new Promise(() => {}), incomingBidirectionalStreams: streams, close() {} });
  await settle();
  assert.equal(taken.length, 1);
  assert.deepEqual(taken[0][1], { becomes: true });
  assert.equal(typeof taken[0][0].raw, 'function');

  // Another port: the listener moves. A certificate near its end: a new one, and a new hash.
  await change({ quicPort: 47000 });
  assert.equal(server.stopped, true);
  assert.equal(lib.servers[1].opts.port, 47000);
  const before = quic.status().hash;
  clock.at += 7 * 86_400_000;
  await change({});
  assert.equal(lib.servers.length, 3);
  assert.notEqual(quic.status().hash, before);
  // Switched off (or the bridge is): nothing listens.
  await change({ quic: false });
  assert.deepEqual([quic.status().listening, quic.status().why], [false, 'off']);
});

test('a bridge nobody can reach from outside is not announced; a port in use and a missing listener say so', async () => {
  const closed = rig({ maps: false });
  closed.quic.start();
  await closed.quic.working;
  assert.deepEqual([closed.quic.status().listening, closed.quic.status().announced], [true, false]);
  assert.deepEqual(closed.posted, []);

  const busy = rig();
  busy.settings.settings.bridge.quicPort = 5555;
  busy.quic.start();
  await busy.quic.working;
  assert.deepEqual([busy.quic.status().listening, busy.quic.status().why], [false, 'port']);

  const none = rig();
  none.quic.load = async () => {
    throw new Error('no build for this platform');
  };
  none.quic.start();
  await none.quic.working;
  assert.deepEqual([none.quic.status().listening, none.quic.status().why], [false, 'unavailable']);
});

test('a listener that never comes up counts as none, and stopping does not wait for it', { timeout: 5000 }, async () => {
  // As with the library but not its native transport: the server is made, and never gets ready.
  const { quic, lib, posted } = rig();
  quic.readyMs = 20;
  const Ready = lib.Http3Server;
  lib.Http3Server = class extends Ready {
    constructor(opts) {
      super(opts);
      this.ready = new Promise(() => {});
    }
  };
  quic.start();
  await quic.working;
  assert.deepEqual([quic.status().listening, quic.status().why], [false, 'unavailable']);
  assert.equal(lib.servers[0].stopped, true);
  assert.deepEqual(posted, []);
  await quic.stop();
});

test('a tab reaches a QUIC bridge by its certificate hash, asks on one stream, and takes the stream over', async () => {
  assert.equal(urlOf({ host: '203.0.113.7', port: 46881 }), 'https://203.0.113.7:46881/bridge');
  assert.equal(urlOf({ host: '2001:db8::7', port: 5000 }), 'https://[2001:db8::7]:5000/bridge');
  // The bridge's end of the one stream, held by the test.
  const toTab = new TransformStream();
  const fromTab = new TransformStream();
  const made = [];
  class FakeTransport {
    constructor(url, opts) {
      made.push([url, opts]);
      this.ready = url.includes('203.0.113.9') ? new Promise(() => {}) : Promise.resolve();
    }
    async createBidirectionalStream() {
      return { readable: toTab.readable, writable: fromTab.writable };
    }
    close() {
      this.closedByTab = true;
    }
  }
  const hash = 'ab'.repeat(32);
  // One that does not answer is given up on.
  assert.equal(await connectQuic({ host: '203.0.113.9', port: 1, hash }, { WebTransportImpl: FakeTransport, timeoutMs: 20 }), null);
  const ch = await connectQuic({ host: '203.0.113.7', port: 46881, hash }, { WebTransportImpl: FakeTransport });
  assert.deepEqual(made[1][1].serverCertificateHashes[0].value, Uint8Array.from({ length: 32 }, () => 0xab));
  const bridgeIn = fromTab.readable.getReader();
  const bridgeOut = toTab.writable.getWriter();
  const text = async () => new TextDecoder().decode((await bridgeIn.read()).value);
  const got = [];
  ch.onMessage((m) => got.push(m));
  ch.send({ t: 'ask', ask: 1 });
  assert.equal(await text(), '{"t":"ask","ask":1}\n');
  await bridgeOut.write(new TextEncoder().encode('{"t":"ok"}\n{"t":"ready","pipe":true}\n'));
  await settle();
  assert.deepEqual(got, [{ t: 'ok' }, { t: 'ready', pipe: true }]);
  // From here the stream is the tab's connection to the torrent, as its engine takes one.
  ch.send({ t: 'pipe' });
  await text();
  const conn = ch.take();
  assert.deepEqual([conn.id, conn.connected, conn.remoteAddress], ['quic:203.0.113.7:46881', true, '203.0.113.7']);
  const heard = [];
  conn.on('data', (d) => heard.push(Buffer.from(d).toString()));
  conn.write(Buffer.from('handshake'));
  assert.equal(await text(), 'handshake');
  await bridgeOut.write(new TextEncoder().encode('pieces'));
  await settle();
  assert.deepEqual(heard, ['pieces']);
});
