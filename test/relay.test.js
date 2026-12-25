// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Relay, leavePeersTheirs, relayShare, seedAddress } from '../src/web/relay.js';
import { Reach, onlyPlayable } from '../src/web/reach.js';
import { createRelay } from '../relay/relay.js';

const A = 'aa'.repeat(20);
const answer = (status, body) => ({ ok: status < 400, status, json: async () => body, arrayBuffer: async () => body });

test('the relay is asked whether it answers at most once a minute', async () => {
  let asked = 0;
  let at = 0;
  const social = { account: { address: 'Member', token: 's' }, signIn: async () => {} };
  const tickets = [];
  const relay = new Relay({
    address: 'https://relay.test/v1/relay',
    reach: null,
    social,
    now: () => at,
    fetchImpl: async (url) => {
      // Whether this member may use it: their ticket, asked for once and kept for hours.
      if (url.endsWith('/ticket')) return (tickets.push(url), answer(200, { ticket: 't', expires: at + 12 * 3600_000 }));
      asked++;
      assert.equal(url, 'https://relay.test/v1/relay/health');
      return answer(200, { ok: true });
    },
  });
  assert.equal(await relay.available(), true);
  assert.equal(await relay.available(), true);
  assert.equal(asked, 1);
  at = 61_000;
  await relay.available();
  assert.equal(asked, 2);
  assert.equal(tickets.length, 1, 'the ticket is kept');
  assert.equal(await new Relay({ address: '', reach: null }).available(), false);
  // Nobody without an account.
  assert.equal(await new Relay({ address: 'https://x', reach: null, social: { account: null }, fetchImpl: async () => answer(200, { ok: true }) }).available(), false);
  assert.equal(await new Relay({ address: 'https://x', reach: null, social, fetchImpl: async () => Promise.reject(new Error('down')) }).available(), false);
});

test('with the relay answering, the community lists leave nothing out', async () => {
  const social = { call: async () => ({ posts: [{ id: '1', infoHash: A }] }) };
  let up = true;
  onlyPlayable(social, new Reach({ trackers: [] }), { everything: async () => up });
  assert.equal((await social.call('feed')).posts.length, 1);
  up = false;
  assert.deepEqual(await social.call('feed'), { posts: [], unplayable: 1 });
});

test('a torrent nobody in reach has gets the relay as a source once its details are known', async () => {
  const engine = new EventEmitter();
  const seeds = [];
  const torrent = Object.assign(new EventEmitter(), { ready: false, destroyed: false, addWebSeed: (url) => seeds.push(url) });
  const calls = [];
  const social = { account: { address: 'Member' }, signIn: async () => (social.account.token = 'session') };
  const fetchImpl = async (url, init) => (calls.push([url, init.headers.Authorization]), answer(200, { ticket: 'TICKET', expires: Date.now() + 3600_000 }));
  const relay = new Relay({ address: 'https://relay.test/v1/relay', reach: { playable: async () => new Set() }, social, fetchImpl });
  relay.watch(engine);
  const entry = { infoHash: A, torrent, metadataKnown: true };
  engine.emit('added', entry);
  torrent.emit('ready');
  await new Promise((r) => setTimeout(r, 5));
  // No files known of this stand-in: asked as a torrent of one file, by a name after the slash.
  assert.deepEqual(seeds, [`https://relay.test/v1/relay/TICKET/${A}/file`]);
  // Signed in first, then one ticket, kept for the next torrent.
  assert.deepEqual(calls, [['https://relay.test/v1/relay/ticket', 'Bearer session']]);
  assert.equal(await relay.ticket(), 'TICKET');
  assert.equal(calls.length, 1);
  assert.equal(entry.relayed, true);
});

test('the relay is asked for a torrent of one file at an address that does not end in a slash', () => {
  // The relay's host does not pass on an address ending in a slash, and the engine asks a
  // torrent of one file at the very address it was given.
  assert.equal(seedAddress('https://relay.test/v1/relay', 'T', A, { files: [{}] }), `https://relay.test/v1/relay/T/${A}/file`);
  // Several files: the engine adds each file's path after the slash itself.
  assert.equal(seedAddress('https://relay.test/v1/relay', 'T', A, { files: [{}, {}] }), `https://relay.test/v1/relay/T/${A}/`);
});

test('a bridge that delivers takes over from the relay, and one that stalls gets it back', () => {
  // No bridge: the relay has the pieces no peer in reach has.
  assert.equal(relayShare({ bridged: false, delivered: true, helping: false }), 'rest');
  // A bridge said yes and nothing of it has arrived: the relay is still the start.
  assert.equal(relayShare({ bridged: true, delivered: false, helping: false }), 'rest');
  assert.equal(relayShare({ bridged: true, delivered: true, helping: false }), 'none');
  // It delivered once and now trickles: a video would stop, so the relay sends every piece.
  assert.equal(relayShare({ bridged: true, delivered: true, helping: true }), 'all');
});

/** A torrent client that has one torrent of two files, every piece held. */
function fakeClient() {
  const data = Buffer.from('0123456789abcdefghij');
  return {
    add(_id, opts) {
      const torrent = Object.assign(new EventEmitter(), {
        metadata: true, pieceLength: 8, destroyed: false, numPeers: 1, torrentFile: Buffer.from('d4:infoe'),
        files: [{ path: 'Film\\a.mp4', offset: 0, length: 12 }, { path: 'Film\\b.srt', offset: 12, length: 8 }],
        bitfield: { get: () => true }, select() {}, critical() {}, deselect() {}, destroy() { this.destroyed = true; },
      });
      torrent.store = new opts.store(8, { torrent });
      for (let i = 0; i < 3; i++) torrent.store.put(i, data.subarray(i * 8, i * 8 + 8));
      return torrent;
    },
  };
}

test('the relay answers a range of a file, and only to the pages it serves', async () => {
  const handle = createRelay({ origins: ['https://app.test'], makeClient: fakeClient });
  const get = (path, range, origin = 'https://app.test') => handle({ method: 'GET', path, range, origin });
  const details = await get(`${A}.torrent`);
  assert.equal(details.status, 200);
  assert.equal(details.body.toString(), 'd4:infoe');
  // Across two pieces of the first file, then the second file by its path.
  const part = await get(`${A}/Film/a.mp4`, 'bytes=6-11');
  assert.equal(part.status, 206);
  assert.equal(part.body.toString(), '6789ab');
  assert.equal(part.headers['Content-Range'], 'bytes 6-11/12');
  assert.equal((await get(`${A}/Film/b.srt`, 'bytes=0-99')).body.toString(), 'cdefghij');
  assert.equal((await get(`${A}/Film/a.mp4`, '')).status, 416);
  assert.equal((await get(`${A}/Film/none.mp4`, 'bytes=0-1')).status, 404);
  assert.equal((await get('nonsense/x', 'bytes=0-1')).status, 404);
  assert.equal((await get('health', '', 'https://other.test')).status, 403);
  assert.equal((await handle({ method: 'POST', path: 'health' })).status, 405);
});

test('the relay keeps fetching ahead of each reader, and starts on a torrent when its details are asked', async () => {
  const calls = [];
  const have = new Set([0, 1, 2, 3, 4, 5, 6, 8, 9]);
  const makeClient = () => ({
    add(_id, opts) {
      const torrent = Object.assign(new EventEmitter(), {
        metadata: true, pieceLength: 8, destroyed: false, numPeers: 1, torrentFile: Buffer.from('d4:infoe'),
        files: [{ path: 'a.srt', offset: 0, length: 8 }, { path: 'a.mp4', offset: 8, length: 72 }],
        bitfield: { get: (i) => have.has(i) }, critical() {}, destroy() {},
        select: (from, to, priority) => calls.push(['select', from, to, priority]),
        deselect: (from, to) => calls.push(['deselect', from, to]),
      });
      torrent.store = new opts.store(8, { torrent });
      for (let i = 0; i < 10; i++) torrent.store.put(i, Buffer.alloc(8, 48 + i));
      return torrent;
    },
  });
  const handle = createRelay({ makeClient, limits: { aheadBytes: 16, warmBytes: 16, warmTailBytes: 8, readers: 2 } });
  const piece = (i) => handle({ method: 'GET', path: `open/${A}/a.mp4`, range: `bytes=${(i - 1) * 8}-${i * 8 - 1}` });
  // Details asked: the film (the largest file, pieces 1 to 9) is started at its end and its beginning.
  await handle({ method: 'GET', path: `open/${A}.torrent` });
  assert.deepEqual(calls.splice(0), [['select', 8, 9, 6], ['select', 8, 9, 6], ['select', 1, 3, 5]]);
  // The piece that was fetched ahead: nothing to ask of the swarm, and nothing let go of.
  assert.equal((await piece(1)).body.toString(), '11111111');
  assert.deepEqual(calls.splice(0), []);
  // Reading on moves what is fetched ahead; it is never dropped between two requests.
  await piece(2);
  await piece(4);
  assert.deepEqual(calls.splice(0), [['deselect', 1, 3], ['select', 8, 9, 6], ['select', 2, 4, 5], ['deselect', 2, 4], ['select', 8, 9, 6], ['select', 4, 6, 5]]);
  // A piece not there yet is asked for before what is fetched ahead, and waited for.
  setTimeout(() => have.add(7), 30);
  assert.equal((await piece(7)).status, 206);
  assert.deepEqual(calls.splice(0), [['deselect', 4, 6], ['select', 8, 9, 6], ['select', 7, 9, 5], ['select', 7, 7, 9]]);
  // A request far from every reader is a reader of its own; the one longest unused goes, and
  // what another reader wanted of its range is selected again.
  await piece(1);
  assert.deepEqual(calls.splice(0), [['deselect', 8, 9], ['select', 7, 9, 5], ['select', 1, 3, 5]]);
});

test('past what the relay may hold, a piece fetched ahead for a reader is never the one dropped', async () => {
  let torrent;
  const makeClient = () => ({
    add(_id, opts) {
      torrent = Object.assign(new EventEmitter(), {
        metadata: true, pieceLength: 8, destroyed: false, numPeers: 1, torrentFile: Buffer.from('d4:infoe'),
        files: [{ path: 'a.mp4', offset: 0, length: 80 }], bitfield: { get: () => true },
        select() {}, deselect() {}, critical() {}, destroy() {}, _markUnverified() {},
      });
      torrent.store = new opts.store(8, { torrent });
      return torrent;
    },
  });
  const handle = createRelay({ makeClient, limits: { heldBytes: 24, aheadBytes: 16, warmBytes: 8, warmTailBytes: 0, readers: 2 } });
  // Readers at the start (pieces 0 and 1) and at the end (piece 9); three pieces may be held.
  await handle({ method: 'GET', path: `open/${A}.torrent` });
  for (const i of [5, 0, 1, 9, 6]) torrent.store.put(i, Buffer.alloc(8));
  assert.deepEqual([...torrent.store.pieces.keys()].sort(), [0, 1, 9]);
  assert.equal(JSON.parse((await handle({ method: 'GET', path: 'health' })).body).heldBytes, 24);
});

/** The community database, as far as the relay uses it. */
function fakeStore(values = {}, sets = {}) {
  return {
    values,
    async many(commands) {
      return commands.map(([name, key, arg, ...more]) => {
        const rest = arg === undefined ? more : [arg, ...more];
        if (name === 'GET') return values[key] ?? null;
        if (name === 'MGET') return [key, ...rest].map((k) => values[k] ?? null);
        if (name === 'SISMEMBER') return sets[key]?.includes(arg) ? 1 : 0;
        if (name === 'EXISTS') return key in values ? 1 : 0;
        if (name === 'INCRBY') return (values[key] = Number(values[key] ?? 0) + Number(arg));
        return 1;
      });
    },
  };
}

test('with a database the relay serves members only, within a daily allowance', async () => {
  const { createHash } = await import('node:crypto');
  const session = (t) => `sess:${createHash('sha256').update(t).digest('hex')}`;
  const B = 'bb'.repeat(20);
  let at = Date.UTC(2026, 0, 1);
  const store = fakeStore({ [session('good')]: 'Member', [session('bad')]: 'Banned' }, { 'relay:banned': ['Banned'], 'relay:blocked': [B] });
  const handle = createRelay({ makeClient: fakeClient, store, secret: 'k', now: () => at, limits: { memberDailyBytes: 10, dailyBytes: 1000, syncMs: 0 } });
  const ticketOf = (bearer) => handle({ method: 'POST', path: 'ticket', bearer });
  assert.equal((await ticketOf('')).status, 401);
  assert.equal((await ticketOf('unknown')).status, 401);
  assert.equal((await ticketOf('bad')).status, 403);
  // Banned by the community's moderators, which the relay honours.
  store.values[session('modbanned')] = 'Troll';
  store.values['ban:Troll'] = 'spam';
  assert.equal((await ticketOf('modbanned')).status, 403);
  const { ticket } = JSON.parse((await ticketOf('good')).body);
  const get = (path, range = '') => handle({ method: 'GET', path, range });

  // No ticket, a forged one, an expired one.
  assert.equal((await get(`${A}/Film/a.mp4`, 'bytes=0-3')).status, 401);
  assert.equal((await get(`${ticket.slice(0, -1)}${ticket.endsWith('0') ? '1' : '0'}/${A}/Film/a.mp4`, 'bytes=0-3')).status, 401);
  assert.equal((await get(`Other${ticket.slice(6)}/${A}/Film/a.mp4`, 'bytes=0-3')).status, 401);

  assert.equal((await get(`${ticket}/${A}.torrent`)).status, 200);
  assert.equal((await get(`${ticket}/${A}/Film/a.mp4`, 'bytes=0-5')).body.toString(), '012345');
  // Banned in the community after the ticket was given: refused from the next request on.
  store.values['ban:Member'] = 'spam';
  assert.equal((await get(`${ticket}/${A}/Film/a.mp4`, 'bytes=0-0')).status, 403);
  delete store.values['ban:Member'];
  // A torrent the operator blocked.
  assert.equal((await get(`${ticket}/${B}/Film/a.mp4`, 'bytes=0-0')).status, 451);
  // 6 + 1 bytes used of 10: the next 6 go over the member's allowance, and so does a new ticket.
  assert.equal((await get(`${ticket}/${A}/Film/a.mp4`, 'bytes=6-11')).status, 429);
  assert.equal((await ticketOf('good')).status, 429);
  // What was refused is in the member's count, not in everyone's (the next step puts it right).
  await get(`${ticket}/${A}.torrent`);
  assert.equal(store.values['relay:use:2026-01-01:all'], 6);
  // The next day it is fresh; half a day later the ticket has run out.
  at += 86_400_000;
  assert.equal((await ticketOf('good')).status, 200);
  assert.equal((await get(`${ticket}/${A}/Film/a.mp4`, 'bytes=0-1')).status, 401);
});

test('the relay stops at its 30-day budget, says when it is back, and does not count what it refused', async () => {
  const { createHash } = await import('node:crypto');
  let at = Date.UTC(2026, 0, 20, 12);
  const store = fakeStore({
    [`sess:${createHash('sha256').update('good').digest('hex')}`]: 'Member',
    // Out of the window (30 days back), then two days in it.
    'relay:use:2025-12-21:all': 500,
    'relay:use:2025-12-25:all': 6,
    'relay:use:2026-01-10:all': 8,
  });
  const handle = createRelay({ makeClient: fakeClient, store, secret: 'k', now: () => at, limits: { monthlyBytes: 20, syncMs: 0 } });
  const ask = async (bearer) => handle({ method: 'POST', path: 'ticket', bearer });
  const { ticket } = JSON.parse((await ask('good')).body);
  const get = (range) => handle({ method: 'GET', path: `${ticket}/${A}/Film/a.mp4`, range });
  // 14 of 20 before today: 5 more fit, the next 5 do not, however often they are asked for.
  assert.equal((await get('bytes=0-4')).status, 206);
  for (let i = 0; i < 4; i++) {
    const refused = await get('bytes=5-9');
    assert.equal(refused.status, 429);
    assert.deepEqual(JSON.parse(refused.body), { error: 'relayAllowance', resetsAt: Date.UTC(2026, 0, 24) });
  }
  assert.equal((await get('bytes=0-0')).status, 429, 'a request that would reach the budget is refused too');
  assert.ok(store.values['relay:use:2026-01-20:all'] <= 10, 'refused bytes do not pile up');
  // The day the oldest one leaves the window it serves again.
  store.values['relay:use:2026-01-20:all'] = 6;
  assert.deepEqual(JSON.parse((await ask('good')).body), { error: 'relayAllowance', resetsAt: Date.UTC(2026, 0, 24) });
  at = Date.UTC(2026, 0, 23, 23);
  assert.equal((await ask('good')).status, 429);
  at = Date.UTC(2026, 0, 24);
  assert.equal((await ask('good')).status, 200);
});

test('as a starter the relay gives a member the start of a torrent and no more', async () => {
  const { createHash } = await import('node:crypto');
  let at = Date.UTC(2026, 0, 1);
  const store = fakeStore({ [`sess:${createHash('sha256').update('good').digest('hex')}`]: 'Member' }, { 'relay:blocked': [] });
  const handle = createRelay({ makeClient: fakeClient, store, secret: 'k', now: () => at, limits: { starterBytes: 6, syncMs: 0 } });
  const { ticket } = JSON.parse((await handle({ method: 'POST', path: 'ticket', bearer: 'good' })).body);
  const get = (path, range = '') => handle({ method: 'GET', path, range });
  assert.equal((await get(`${ticket}/${A}/Film/a.mp4`, 'bytes=0-3')).status, 206);
  // 4 of 6 bytes had: 4 more are past the start. The details are always given.
  const over = await get(`${ticket}/${A}/Film/a.mp4`, 'bytes=4-7');
  assert.deepEqual([over.status, JSON.parse(over.body).error], [429, 'starter']);
  assert.equal((await get(`${ticket}/${A}/Film/a.mp4`, 'bytes=4-5')).status, 206);
  assert.equal((await get(`${ticket}/${A}.torrent`)).status, 200);
  // The next day the start is there again.
  at += 86_400_000;
  const again = JSON.parse((await handle({ method: 'POST', path: 'ticket', bearer: 'good' })).body).ticket;
  assert.equal((await get(`${again}/${A}/Film/a.mp4`, 'bytes=0-3')).status, 206);
});

test('the relay asks the database about a member in steps, not for every piece', async () => {
  const { createHash } = await import('node:crypto');
  let at = Date.UTC(2026, 0, 1);
  const store = fakeStore({ [`sess:${createHash('sha256').update('good').digest('hex')}`]: 'Member' }, { 'relay:blocked': [] });
  let asked = 0;
  const many = store.many;
  store.many = (commands) => (asked++, many(commands));
  const handle = createRelay({ makeClient: fakeClient, store, secret: 'k', now: () => at, limits: { syncMs: 60_000, syncBytes: 9 } });
  const { ticket } = JSON.parse((await handle({ method: 'POST', path: 'ticket', bearer: 'good' })).body);
  const get = (range) => handle({ method: 'GET', path: `${ticket}/${A}/Film/a.mp4`, range });
  asked = 0;
  for (const range of ['bytes=0-2', 'bytes=3-5', 'bytes=6-8']) assert.equal((await get(range)).status, 206);
  // Once for the first request of this torrent; 9 bytes fetched, 3 of them written down so far.
  assert.equal(asked, 1);
  assert.equal(store.values['relay:use:2026-01-01:Member'], 3);
  // Past the step in bytes: written down with what is asked now.
  await get('bytes=9-11');
  assert.equal(asked, 2);
  assert.equal(store.values['relay:use:2026-01-01:Member'], 12);
  // A block shows at the next step in time.
  store.many = (commands) => (asked++, many(commands).then((out) => (commands[0][1] === 'relay:blocked' ? [1, ...out.slice(1)] : out)));
  assert.equal((await get('bytes=0-0')).status, 206);
  at += 60_000;
  assert.equal((await get('bytes=0-0')).status, 451);
});

test('the relay is left only the pieces no connected peer has', () => {
  const bits = (have) => ({ have: [...have], get(i) { return this.have[i]; }, set(i, v) { this.have[i] = v; } });
  const relay = { type: 'webSeed', peerPieces: bits([true, true, true, true]) };
  const early = { type: 'webrtc', peerChoking: false, peerPieces: bits([true, true, false, false]) };
  const choking = { type: 'webrtc', peerChoking: true, peerPieces: bits([true, true, true, true]) };
  const torrent = { pieces: [0, 0, 0, 0], wires: [relay, early, choking] };
  assert.equal(leavePeersTheirs(torrent, relay), 2);
  assert.deepEqual(relay.peerPieces.have, [false, false, true, true]);
  // The peer leaves: everything is the relay's again. And when peers do not deliver.
  torrent.wires = [relay];
  assert.equal(leavePeersTheirs(torrent, relay), 4);
  torrent.wires = [relay, early];
  assert.equal(leavePeersTheirs(torrent, relay, { all: true }), 4);
  // A bridge delivers: nothing is the relay's any more.
  assert.equal(leavePeersTheirs(torrent, relay, { none: true }), 0);
  assert.deepEqual(relay.peerPieces.have, [false, false, false, false]);
});
