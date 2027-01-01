// SPDX-License-Identifier: MIT OR Apache-2.0

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Bridge, rangeFor, MAX_SESSIONS, IDLE_MS, ASKS_AN_HOUR } from '../src/main/bridge.js';
import { blocklistText, makeAsk, passText, sha256Hex, signerOf } from '../src/shared/social/pass.js';

const GB = 1024 ** 3;
const hash = (n) => String(n).padStart(40, '0');

/** A torrent as the bridge uses one: two files, the second a video of 90 pieces. */
function torrent(infoHash) {
  const t = {
    infoHash,
    name: `film ${infoHash.slice(-2)}`,
    pieceLength: 1000,
    pieces: Array.from({ length: 100 }),
    length: 100_000,
    progress: 0,
    downloaded: 0,
    destroyed: false,
    wires: [],
    selected: [],
    criticals: [],
    files: [
      { name: 'sample.txt', path: 'film/sample.txt', length: 10_000, offset: 0, _startPiece: 0, _endPiece: 9 },
      { name: 'film.mkv', path: 'film/film.mkv', length: 90_000, offset: 10_000, _startPiece: 10, _endPiece: 99 },
    ],
    select: (a, b) => t.selected.push([a, b]),
    deselect: (a, b) => (t.selected = t.selected.filter(([x, y]) => x !== a || y !== b)),
    critical: (a, b) => t.criticals.push([a, b]),
  };
  return t;
}

async function rig({ limits = {}, blocked = [], known = () => true, webrtc = true, extra = {} } = {}) {
  const clock = { at: Date.UTC(2026, 11, 9, 12) };
  const now = () => clock.at;
  const service = await signerOf();
  const settings = Object.assign(new EventEmitter(), { settings: { bridge: { enabled: true, dailyGb: 20, memberGb: 4, diskGb: 20, ...limits } } });
  const engine = {
    webrtc,
    entries: new Map(),
    removed: [],
    byInfoHash: (h) => [...engine.entries.values()].find((e) => e.infoHash === h) ?? null,
    async add(source, { origin, infoHash }) {
      if (!known(infoHash)) throw new Error('no peers');
      const had = engine.byInfoHash(infoHash);
      if (had) return had;
      const entry = { id: engine.entries.size + 1, infoHash, origin, torrent: torrent(infoHash), wake() {} };
      engine.entries.set(entry.id, entry);
      return entry;
    },
    async remove(entry, opts) {
      engine.entries.delete(entry.id);
      engine.removed.push([entry.infoHash, opts]);
    },
  };
  const list = { issued: clock.at, hashes: (await Promise.all(blocked.map((h) => sha256Hex(h)))).sort() };
  const answers = { '/signer': { key: service.key }, '/blocklist': { ...list, signature: await service.sign(blocklistText(list)) } };
  const fetchImpl = async (url) => {
    const path = url.slice(url.indexOf('/v1/social') + '/v1/social'.length);
    return { ok: path in answers, status: path in answers ? 200 : 404, json: async () => answers[path] };
  };
  const saved = [];
  const store = { loadSync: () => ({}), save: (v) => saved.push(structuredClone(v)) };
  let onPeer = null;
  const swarm = { left: false, leave: () => (swarm.left = true) };
  const join = async (opts) => {
    onPeer = opts.onPeer;
    assert.equal(opts.offers, 0); // a bridge answers; it makes no offers
    return swarm;
  };
  const bridge = new Bridge({ engine, settings, store, serviceOf: () => 'https://social.example', trackers: ['wss://t.example'], join, fetchImpl, now, ...extra });
  bridge.start();
  await new Promise((r) => setTimeout(r, 5));
  /** A member: an address, a key of the tab's, and the service's pass for both. */
  const member = async () => {
    const [account, key] = [await signerOf(), await signerOf()];
    const pass = { address: account.key, key: key.key, expires: clock.at + 86400_000 };
    pass.signature = await service.sign(passText(pass));
    return { address: account.key, ask: (infoHash, piece = null) => makeAsk({ infoHash, piece, pass, signer: key, now }) };
  };
  /** What a tab gets back for one ask over one connection. */
  const connect = (ask) =>
    new Promise((resolve) => {
      const replies = [];
      const ch = { send: (m) => replies.push(m), onMessage: (fn) => (ch.deliver = fn), onClose() {}, close: () => resolve(replies) };
      onPeer(ch);
      Promise.resolve(ch.deliver({ t: 'ask', ask })).then(() => resolve(replies));
    });
  return { bridge, engine, settings, clock, member, connect, saved, swarm, service, started: () => onPeer !== null };
}

test('what an ask is for: the largest video, or from a piece to the end of its file', () => {
  const t = torrent(hash(1));
  assert.deepEqual(rangeFor(t, null), { start: 10, end: 99 });
  assert.deepEqual(rangeFor(t, 60), { start: 60, end: 99 });
  assert.deepEqual(rangeFor(t, 3), { start: 3, end: 9 });
  assert.deepEqual(rangeFor(t, 5000), { start: 10, end: 99 }); // no such piece: the whole video
});

test('a member asks, the bridge fetches the video and says when its details are known', async () => {
  const { bridge, engine, member, connect, clock } = await rig();
  // Nothing is fetched before the blocklist is read.
  bridge.blocklist.hashes = null;
  assert.equal((await bridge.consider({})).why, 'notReady');
  bridge.blocklist.asked = -Infinity;
  await bridge.refresh();
  const m = await member();
  assert.deepEqual(await connect(await m.ask(hash(1))), [{ t: 'ok' }, { t: 'ready', name: 'film 01' }]);
  const entry = engine.byInfoHash(hash(1));
  assert.equal(entry.origin, 'bridge');
  assert.equal(entry.bridging, true);
  assert.deepEqual(entry.torrent.selected, [[10, 99]]);
  assert.deepEqual(entry.torrent.criticals, [[10, 17], [99, 99]]);
  // The tab seeks far ahead and asks again: from there on, the earlier part no longer wanted.
  await connect(await m.ask(hash(1), 70));
  assert.deepEqual(entry.torrent.selected, [[70, 99]]);
  // A tab is connected: it goes on. Nobody for a while: it stops fetching, and keeps what it has.
  entry.torrent.wires = [{ type: 'webrtc', peerInterested: true }];
  clock.at += IDLE_MS + 1000;
  await bridge.tick();
  assert.equal(entry.bridging, true);
  entry.torrent.wires = [{ type: 'tcpIncoming', peerInterested: true }, { type: 'webrtc', peerInterested: false }];
  clock.at += IDLE_MS + 1000;
  await bridge.tick();
  assert.equal(entry.bridging, false);
  assert.deepEqual(entry.torrent.selected, []);
  assert.equal(engine.entries.size, 1);
});

test('who is refused: not a member, a blocked torrent, a torrent nobody has', async () => {
  const { bridge, member, connect, engine } = await rig({ blocked: [hash(9)], known: (h) => h !== hash(8) });
  await bridge.refresh();
  const m = await member();
  // A pass signed by somebody else's key.
  const forger = await signerOf();
  const fake = { address: m.address, key: forger.key, expires: Date.UTC(2026, 11, 10), signature: await forger.sign('anything') };
  const forged = await makeAsk({ infoHash: hash(1), pass: fake, signer: forger, now: () => Date.UTC(2026, 11, 9, 12) });
  assert.deepEqual(await connect(forged), [{ t: 'no', why: 'notMember' }]);
  assert.deepEqual(await connect(await m.ask(hash(9))), [{ t: 'no', why: 'blocked' }]);
  assert.deepEqual(await connect(await m.ask(hash(8))), [{ t: 'ok' }, { t: 'no', why: 'notFound' }]);
  assert.equal(engine.entries.size, 0);
  assert.equal(bridge.sessions.size, 0);
});

test('the allowances: so many at once, so much a day, so much for one member, so many asks', async () => {
  const { bridge, engine, member, connect, clock } = await rig({ limits: { dailyGb: 2, memberGb: 1 } });
  await bridge.refresh();
  const [a, b] = [await member(), await member()];
  for (let n = 1; n <= MAX_SESSIONS; n++) assert.equal((await connect(await a.ask(hash(n))))[0].t, 'ok');
  assert.deepEqual(await connect(await a.ask(hash(50))), [{ t: 'no', why: 'busy' }]);
  // One of them fetches a gigabyte for member a: a has had their share, b has not.
  engine.byInfoHash(hash(1)).torrent.downloaded = 1 * GB;
  await bridge.tick();
  assert.deepEqual(await connect(await a.ask(hash(1))), [{ t: 'no', why: 'memberUsed' }]);
  assert.equal((await connect(await b.ask(hash(1))))[0].t, 'ok');
  // Another gigabyte, now shared by both: the day is used up, for everyone, and fetching stops.
  engine.byInfoHash(hash(1)).torrent.downloaded = 2 * GB;
  await bridge.tick();
  assert.deepEqual(await connect(await b.ask(hash(2))), [{ t: 'no', why: 'dayUsed' }]);
  assert.equal(bridge.sessions.size, 0);
  // Tomorrow it serves again.
  clock.at += 24 * 3600_000;
  await bridge.refresh();
  assert.equal((await connect(await b.ask(hash(2))))[0].t, 'ok');
  const c = await member();
  let last;
  for (let n = 0; n <= ASKS_AN_HOUR; n++) last = await bridge.consider(await c.ask(hash(2)));
  assert.equal(last.why, 'slowDown');
});

test('disk: what was fetched for others is kept up to the allowance, the one unused longest going first', async () => {
  const { bridge, engine, member, connect, clock } = await rig({ limits: { diskGb: 1 } });
  await bridge.refresh();
  const m = await member();
  for (const n of [1, 2, 3]) {
    await connect(await m.ask(hash(n)));
    Object.assign(engine.byInfoHash(hash(n)).torrent, { length: 0.4 * GB, progress: 1 });
    clock.at += 60_000;
    await bridge.tick();
  }
  // Its owner opened the second one: it is theirs, and not the bridge's to delete.
  engine.byInfoHash(hash(2)).origin = 'user';
  clock.at += IDLE_MS + 1000;
  await bridge.tick();
  assert.equal(engine.entries.size, 3); // 0.8 GB of the bridge's own: within the allowance
  await connect(await m.ask(hash(4)));
  Object.assign(engine.byInfoHash(hash(4)).torrent, { length: 0.4 * GB, progress: 1 });
  clock.at += IDLE_MS + 1000;
  await bridge.tick();
  assert.deepEqual(engine.removed, [[hash(1), { destroyStore: true }]]);
  assert.ok(engine.byInfoHash(hash(2)));
});

test('disk cleanup spares a torrent opened by its owner during an earlier removal', async () => {
  const { bridge, engine } = await rig({ limits: { diskGb: 1 } });
  const entries = [];
  for (const n of [1, 2]) {
    const entry = await engine.add('', { origin: 'bridge', infoHash: hash(n) });
    Object.assign(entry.torrent, { length: 2 * GB, progress: 1 });
    entries.push(entry);
  }
  const remove = engine.remove;
  engine.remove = async (entry, options) => {
    await remove(entry, options);
    entries[1].origin = 'user';
  };
  await bridge.tick();
  assert.deepEqual(engine.removed, [[hash(1), { destroyStore: true }]]);
  assert.equal(engine.byInfoHash(hash(2)), entries[1]);
  await bridge.stop();
});

test('switched off: it leaves the swarm, stops fetching and refuses', async () => {
  const { bridge, engine, settings, member, connect, swarm, started } = await rig();
  assert.equal(started(), true);
  await bridge.refresh();
  const m = await member();
  await connect(await m.ask(hash(1)));
  settings.settings.bridge.enabled = false;
  settings.emit('change');
  assert.equal(swarm.left, true);
  assert.equal(bridge.timer, null);
  assert.equal(engine.byInfoHash(hash(1)).bridging, false);
  assert.equal((await bridge.consider(await m.ask(hash(1)))).why, 'off');
  await bridge.stop();
});

test('re-enabling the bridge resumes an interrupted restore without duplicating entries', async (t) => {
  const { bridge, settings, engine } = await rig({ limits: { enabled: false } });
  t.after(() => bridge.stop());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const toggle = (enabled) => {
    settings.settings.bridge.enabled = enabled;
    settings.emit('change');
  };
  bridge.state.torrents = { [hash(1)]: 1, [hash(2)]: 2 };
  const pending = Promise.withResolvers();
  const added = [];
  const add = engine.add;
  engine.add = (source, opts) => {
    added.push(opts.infoHash);
    const entry = add(source, opts);
    return added.length === 1 ? pending.promise : entry;
  };
  toggle(true);
  t.mock.timers.tick(20_000);
  assert.deepEqual(added, [hash(1)]);
  toggle(false);
  assert.equal(bridge.restoreTimer, null);
  toggle(true);
  pending.resolve(engine.byInfoHash(hash(1)));
  await Promise.resolve();
  assert.deepEqual(added, [hash(1)]);
  t.mock.timers.tick(20_000);
  assert.deepEqual(added, [hash(1), hash(2)]);
});

test('a late swarm join cannot revive a stopped bridge', async () => {
  const pending = Promise.withResolvers();
  const { bridge, settings, swarm } = await rig({ extra: { join: () => pending.promise } });
  bridge.start();
  assert.equal(settings.listenerCount('change'), 1);
  const joining = bridge.joining;
  await bridge.stop();
  assert.equal(settings.listenerCount('change'), 0);
  assert.equal(bridge.restoreTimer, null);
  settings.emit('change');
  pending.resolve(swarm);
  await joining;
  assert.equal(swarm.left, true);
  assert.equal(bridge.status().waiting, false);
  assert.equal(bridge.timer, null);
  assert.equal((await bridge.consider({})).why, 'off');
});

test('a failed add from before a restart leaves the new session alone', async () => {
  const { bridge, engine, settings } = await rig();
  const pending = Promise.withResolvers();
  const add = engine.add;
  engine.add = () => pending.promise;
  const request = { address: 'a', infoHash: hash(1) };
  const old = bridge.serve(request);
  settings.settings.bridge.enabled = false;
  settings.emit('change');
  settings.settings.bridge.enabled = true;
  settings.emit('change');
  engine.add = add;
  const entry = await bridge.serve(request);
  pending.reject(new Error('old add failed'));
  await assert.rejects(old, /old add failed/);
  assert.equal(bridge.status().fetching, 1);
  await bridge.stop();
  assert.equal(entry.bridging, false);
});

test('where a connection can carry the torrent, the tab is offered it and takes it over', async () => {
  const opened = [];
  const pipes = { ports: new Set(), open: (far) => opened.push(far), has: (w) => w.piped === true };
  const { bridge, member, clock, engine } = await rig({ extra: { pipes } });
  const a = await member();
  const sent = [];
  const ch = { send: (m) => sent.push(m), onMessage: (fn) => (ch.deliver = fn), onClose() {}, close: () => (ch.closed = true), raw: () => 'the stream' };
  bridge.take(ch, { becomes: true });
  await ch.deliver({ t: 'ask', ask: await a.ask(hash(1)) });
  assert.deepEqual(sent, [{ t: 'ok' }, { t: 'ready', name: 'film 01', pipe: true }]);
  await ch.deliver({ t: 'pipe' });
  assert.deepEqual(opened, ['the stream']);
  // A connection that cannot (the bridge swarm's, where the engine has WebRTC): no offer.
  const plain = [];
  const other = { send: (m) => plain.push(m), onMessage: (fn) => (other.deliver = fn), onClose() {}, close() {} };
  bridge.take(other);
  await other.deliver({ t: 'ask', ask: await a.ask(hash(1)) });
  assert.deepEqual(plain, [{ t: 'ok' }, { t: 'ready', name: 'film 01' }]);
  // A tab that takes pieces through a pipe keeps the torrent fetched, as one over WebRTC does.
  const torrent = engine.byInfoHash(hash(1)).torrent;
  torrent.wires = [{ type: 'tcpIncoming', piped: true, peerInterested: true }];
  clock.at += IDLE_MS + 1000;
  await bridge.tick();
  assert.equal(bridge.status().fetching, 1);
  torrent.wires = [{ type: 'tcpIncoming', piped: false, peerInterested: true }];
  clock.at += IDLE_MS + 1000;
  await bridge.tick();
  assert.equal(bridge.status().fetching, 0);
});

test('without WebRTC there is no bridge: it joins no swarm and waits for no ask', async () => {
  const { bridge, started } = await rig({ webrtc: false });
  assert.equal(started(), false);
  assert.equal(bridge.status().on, false);
  assert.equal(bridge.status().waiting, false);
});
