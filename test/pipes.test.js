// SPDX-License-Identifier: MIT OR Apache-2.0

import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { Pipes, lineChannel } from '../src/main/pipes.js';

/** One end of a connection as a pipe takes it, driven by the test. */
function farEnd() {
  const far = { got: [], closed: false, data: null, closing: null };
  return Object.assign(far, {
    onData: (fn) => (far.data = fn),
    write: (bytes) => void far.got.push(Buffer.from(bytes)),
    onDrain: () => {},
    pause: () => {},
    resume: () => {},
    onClose: (fn) => (far.closing = fn),
    close: () => (far.closed = true),
  });
}
const until = async (what) => {
  for (let i = 0; i < 200 && !what(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(what());
};

test('a pipe joins a far end to the engine port, and its wire is told from any other peer', async () => {
  const seen = [];
  const server = net.createServer((socket) => {
    seen.push(socket);
    socket.on('data', (d) => socket.write(Buffer.from(d.toString().toUpperCase())));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const pipes = new Pipes({ portOf: () => server.address().port });
  const far = farEnd();
  assert.equal(pipes.open(far), true);
  far.data(Buffer.from('handshake'));
  await until(() => Buffer.concat(far.got).toString() === 'HANDSHAKE');
  const port = seen[0].remotePort;
  assert.equal(pipes.has({ type: 'tcpIncoming', remoteAddress: '127.0.0.1', remotePort: port }), true);
  assert.equal(pipes.has({ type: 'tcpIncoming', remoteAddress: '203.0.113.9', remotePort: port }), false);
  assert.equal(pipes.has({ type: 'tcpIncoming', remoteAddress: '127.0.0.1', remotePort: port + 1 }), false);
  // The engine hangs up: so does the far end. And the other way round.
  seen[0].destroy();
  await until(() => far.closed);
  const second = farEnd();
  pipes.open(second);
  await until(() => seen.length === 2);
  second.closing();
  await once(seen[1], 'close');
  server.close();
  // No engine port: nothing to join.
  const none = farEnd();
  assert.equal(new Pipes({ portOf: () => 0 }).open(none), false);
  assert.equal(none.closed, true);
});

test('a stream carries messages a line each, then bytes as they are', () => {
  const far = farEnd();
  const ch = lineChannel(far);
  const messages = [];
  ch.onMessage((m) => {
    messages.push(m);
    // The tab says "pipe" and writes the handshake straight after, perhaps in one packet.
    if (m.t === 'pipe') ch.raw().onData((bytes) => messages.push(Buffer.from(bytes).toString()));
  });
  far.data(Buffer.from('{"t":"ask","ask":{"a":1}}\n{"t":'));
  far.data(Buffer.from('"pipe"}\n\x13BitTorrent'));
  far.data(Buffer.from(' protocol'));
  assert.deepEqual(messages, [{ t: 'ask', ask: { a: 1 } }, { t: 'pipe' }, '\x13BitTorrent', ' protocol']);
  ch.send({ t: 'ok' });
  assert.equal(far.got[0].toString(), '{"t":"ok"}\n');
  // Not a message: the stream is closed.
  const bad = farEnd();
  lineChannel(bad).onMessage(() => {});
  bad.data(Buffer.from('hello\n'));
  assert.equal(bad.closed, true);
});
