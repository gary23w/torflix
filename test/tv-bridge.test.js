// SPDX-License-Identifier: MIT OR Apache-2.0

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { once, EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { hear, pipeToEngine } from '../src/android/tv-bridge.js';
import { servePipes, AHEAD } from '../src/android/pipe-server.js';
import { Pipes } from '../src/main/pipes.js';

const until = async (what) => {
  for (let i = 0; i < 400 && !what(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(what());
};

/** The connection an ask came on, as the page holds it (a simple-peer). */
function fakePeer() {
  const peer = new EventEmitter();
  return Object.assign(peer, {
    wrote: [],
    destroyed: false,
    write(bytes, cb) {
      peer.wrote.push(Buffer.from(bytes));
      queueMicrotask(cb);
      return true;
    },
    destroy() {
      if (peer.destroyed) return;
      peer.destroyed = true;
      peer.emit('close');
    },
  });
}

function fakeChannel() {
  const ch = { sent: [], closed: false, deliver: null, peer: fakePeer() };
  return Object.assign(ch, {
    send: (m) => void ch.sent.push(m),
    onMessage: (fn) => (ch.deliver = fn),
    close: () => (ch.closed = true),
    take: () => ch.peer,
  });
}

test('the TV page brings an ask to its engine and lets the tab keep the connection', async () => {
  const calls = [];
  const tp = {
    bridge: async (action, arg) => {
      calls.push([action, arg]);
      if (action === 'answer') return arg.good ? { ok: true, id: 'a1' } : { ok: false, why: 'dayUsed' };
      return { ok: true, name: 'film' };
    },
  };
  const piped = [];
  const ch = fakeChannel();
  hear(ch, { tp, pipe: (peer) => piped.push(peer) });
  // Not before the engine said it has the torrent.
  await ch.deliver({ t: 'ask', ask: { good: true } });
  assert.deepEqual(ch.sent, [{ t: 'ok' }, { t: 'ready', name: 'film', pipe: true }]);
  assert.deepEqual(calls, [['answer', { good: true }], ['fetch', 'a1']]);
  await ch.deliver({ t: 'pipe' });
  assert.deepEqual(piped, [ch.peer]);
  // Refused by the engine: the tab is told why, and nothing is fetched.
  const other = fakeChannel();
  hear(other, { tp, pipe: () => assert.fail('no pipe') });
  await other.deliver({ t: 'ask', ask: {} });
  assert.deepEqual(other.sent, [{ t: 'no', why: 'dayUsed' }]);
  assert.equal(calls.length, 3);
  // "pipe" with nothing asked: closed.
  const rude = fakeChannel();
  hear(rude, { tp, pipe: () => assert.fail('no pipe') });
  await rude.deliver({ t: 'pipe' });
  assert.equal(rude.closed, true);
});

test('a tab connection travels page -> /pipe -> engine port and back, the engine held to what the tab took', async () => {
  // The engine: says how much it got, and sends more than may be on its way at once.
  const BIG = AHEAD * 3;
  let engineSocket = null;
  const engine = net.createServer((socket) => {
    engineSocket = socket;
    socket.once('data', (d) => {
      assert.equal(d.toString(), 'handshake');
      socket.write(Buffer.alloc(BIG, 7));
    });
  });
  engine.listen(0, '127.0.0.1');
  const backend = http.createServer();
  backend.listen(0, '127.0.0.1');
  await Promise.all([once(engine, 'listening'), once(backend, 'listening')]);
  const pipes = new Pipes({ portOf: () => engine.address().port });
  let asked = 0;
  servePipes(backend, { pipes, allowed: (req) => (asked++, req.headers.cookie === 'tp=yes') });
  const url = `ws://127.0.0.1:${backend.address().port}/pipe`;

  // Not the app's page: no pipe.
  const stranger = new WebSocket(url);
  await once(stranger, 'error');
  assert.equal(asked, 1);

  class PageSocket extends WebSocket {
    constructor(address) {
      super(address, { headers: { Cookie: 'tp=yes' } });
    }
  }
  const peer = fakePeer();
  // A slow tab: it takes nothing until told to.
  let release = null;
  const held = [];
  peer.write = (bytes, cb) => {
    peer.wrote.push(Buffer.from(bytes));
    if (release) queueMicrotask(cb);
    else held.push(cb);
    return true;
  };
  pipeToEngine(peer, { url, WebSocketImpl: PageSocket });
  peer.emit('data', Buffer.from('handshake')); // before the socket opened: kept, then sent
  const got = () => peer.wrote.reduce((n, b) => n + b.length, 0);
  await until(() => got() >= AHEAD);
  await new Promise((r) => setTimeout(r, 150));
  // The tab took nothing, so the engine was stopped not far past the allowance.
  assert.ok(got() < BIG, `only ${got()} of ${BIG} sent while the tab took nothing`);
  release = true;
  for (const cb of held.splice(0)) cb();
  await until(() => got() === BIG);
  assert.ok(peer.wrote.every((b) => b.every((x) => x === 7)));
  // The tab leaves: the engine's side closes.
  peer.destroy();
  await once(engineSocket, 'close');
  engine.close();
  backend.close();
});
