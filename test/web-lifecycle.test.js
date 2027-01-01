// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { nextNeeded } from '../src/web/bridges.js';
import { StreamServer } from '../src/web/stream-server.js';

test('bridges skip gaps and completed offsets in disjoint selections', () => {
  const reads = [];
  const torrent = {
    _selections: [{ from: 1000, to: 1004 }, { from: 0, offset: 2, to: 3 }],
    bitfield: { get(i) { reads.push(i); return i < 4; } },
  };
  assert.equal(nextNeeded(torrent), 1000);
  assert.deepEqual(reads, [1000, 2, 3]);
  torrent._selections.push({ from: 8, to: 11 });
  assert.equal(nextNeeded(torrent), 8);
  torrent._selections = [];
  assert.equal(nextNeeded(torrent), null);
});

test('a seek and unregister each end the prior web audio response exactly once', async (t) => {
  const sw = Object.assign(new EventTarget(), { register() {}, controller: {} });
  const workers = [];
  class FakeWorker {
    constructor() { workers.push(this); }
    postMessage() {}
    terminate() { this.stops = (this.stops ?? 0) + 1; }
  }
  for (const [key, value] of Object.entries({ navigator: { serviceWorker: sw }, Worker: FakeWorker })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else delete globalThis[key];
    });
  }
  const server = new StreamServer({ base: 'https://example.org/' });
  t.after(() => server.close());
  function request() {
    const events = [];
    const port = { postMessage: ({ type }) => events.push(type), close: () => events.push('close') };
    const data = { type: 'tp-stream', method: 'GET', url: server.audioUrl(1) };
    sw.dispatchEvent(Object.assign(new Event('message'), { data, ports: [port] }));
    return events;
  }
  await server.listen();
  await server.listen();
  server.register({ id: 1, file: {} });
  const first = request();
  const second = request();
  workers[0].onmessage({ data: { done: true } });
  assert.deepEqual(first, ['head', 'end', 'close']);
  assert.deepEqual(second, ['head']);
  server.unregister(1);
  assert.deepEqual(second, ['head', 'end', 'close']);
  assert.deepEqual(workers.map((worker) => worker.stops), [1, 1]);
  await server.close();
  assert.deepEqual(request(), []);
});

test('cancelling a full audio queue releases the pending converter POST', { timeout: 3000 }, async (t) => {
  const scope = 'https://example.org/';
  const token = 'a'.repeat(32);
  const conversion = 'b'.repeat(16);
  const page = {
    type: 'window',
    postMessage(_, [port]) {
      t.after(() => port.close());
      port.postMessage({ type: 'head', status: 200, body: true, conversion });
    },
  };
  let handle;
  const original = Object.getOwnPropertyDescriptor(globalThis, 'self');
  globalThis.self = {
    registration: { scope },
    clients: { get: async () => page },
    addEventListener(name, callback) { if (name === 'fetch') handle = callback; },
  };
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'self', original);
    else delete globalThis.self;
  });
  await import('../src/web/sw.js');
  function send(request) {
    let response;
    handle({ request, clientId: 'player', respondWith(value) { response = value; } });
    return response;
  }
  const audio = await send(new Request(scope + 'a/' + token + '/1'));
  const push = () => send(new Request(scope + 'p/' + token + '/' + conversion, { method: 'POST', body: 'x' }));
  for (let i = 0; i < 6; i++) assert.equal((await push()).status, 200);
  const pending = push();
  await new Promise((resolve) => setImmediate(resolve));
  await audio.body.cancel();
  assert.equal((await pending).status, 410);
});
