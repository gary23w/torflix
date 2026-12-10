// SPDX-License-Identifier: MIT OR Apache-2.0

import test from 'node:test';
import assert from 'node:assert/strict';
import { urgentToRelay } from '../src/web/relay.js';

const bits = (have) => ({
  have: [...have],
  get(i) {
    return this.have[i];
  },
  set(i, v) {
    this.have[i] = v;
  },
});

/** A peer as the engine keeps one: what it has, what it was asked for, how fast it sends. */
function peer(speed, have, requests = []) {
  const w = {
    type: 'webrtc',
    peerChoking: false,
    peerPieces: bits(have),
    requests: requests.map(([piece, offset]) => ({ piece, offset, length: 16384 })),
    cancelled: [],
    speed,
    downloadSpeed: () => w.speed,
    cancel(piece, offset) {
      w.cancelled.push([piece, offset]);
      w.requests = w.requests.filter((r) => !(r.piece === piece && r.offset === offset));
    },
  };
  return w;
}

/** `critical` marks the pieces ahead of a reader: one focus (pieces.js) from the first to the last of them. */
function swarm(wires, { critical, held = [] }) {
  const from = critical.indexOf(true);
  const focus = { from, to: critical.lastIndexOf(true), offset: 0, isStreamSelection: true };
  const relay = { type: 'webSeed', peerPieces: bits([false, false, false, false]), requests: [], downloadSpeed: () => 0 };
  const torrent = { wires: [relay, ...wires], _selections: [{ from: 0, to: 3, offset: 0 }, focus], bitfield: { get: (i) => held.includes(i) }, updates: 0, _update: () => (torrent.updates += 1) };
  return { torrent, relay };
}

test('a piece a player waits for is taken from a slow peer and asked of the relay', () => {
  // Piece 1 is waited for. The slow peer was asked for two of its blocks and one of piece 2.
  const slow = peer(50_000, [true, true, true, true], [[1, 0], [1, 16384], [2, 0]]);
  const { torrent, relay } = swarm([slow], { critical: [false, true] });
  assert.equal(urgentToRelay(torrent, relay), 1);
  // Its blocks of that piece are free again, and it is not asked for the piece any more.
  assert.deepEqual(slow.cancelled, [[1, 0], [1, 16384]]);
  assert.deepEqual(slow.requests.map((r) => r.piece), [2]);
  assert.deepEqual(slow.peerPieces.have, [true, false, true, true]);
  // The relay is asked for it, whatever its share was; the engine is told to choose again.
  assert.deepEqual(relay.peerPieces.have, [false, true, false, false]);
  assert.ok(torrent.updates > 0);
});

test('a slow peer that says again it has the piece is kept from it again', () => {
  const slow = peer(0, [true, true, true, true]);
  const { torrent, relay } = swarm([slow], { critical: [false, true] });
  urgentToRelay(torrent, relay);
  slow.peerPieces.set(1, true);
  urgentToRelay(torrent, relay);
  assert.equal(slow.peerPieces.get(1), false);
});

test('a peer that keeps up keeps the piece, and the relay is left out of it', () => {
  const fast = peer(900_000, [true, true, true, true], [[1, 0]]);
  const { torrent, relay } = swarm([fast], { critical: [false, true] });
  assert.equal(urgentToRelay(torrent, relay), 0);
  assert.deepEqual(fast.cancelled, []);
  assert.equal(fast.peerPieces.get(1), true);
  assert.equal(relay.peerPieces.get(1), false);
});

test('the peer gets the piece back once it keeps up, or once nobody waits for it', () => {
  const slow = peer(10_000, [true, true, true, true]);
  const { torrent, relay } = swarm([slow], { critical: [false, true, true] });
  urgentToRelay(torrent, relay);
  assert.deepEqual(slow.peerPieces.have, [true, false, false, true]);
  // Piece 1 arrived: it is no longer waited for, piece 2 still is.
  torrent.bitfield.get = (i) => i === 1;
  urgentToRelay(torrent, relay);
  assert.deepEqual(slow.peerPieces.have, [true, true, false, true]);
  // The peer speeds up: everything is its own again.
  slow.speed = 600_000;
  urgentToRelay(torrent, relay);
  assert.deepEqual(slow.peerPieces.have, [true, true, true, true]);
});

test('a relay that sends nothing does not keep peers from the pieces', () => {
  const slow = peer(10_000, [true, true, true, true]);
  const { torrent, relay } = swarm([slow], { critical: [false, true] });
  urgentToRelay(torrent, relay);
  assert.equal(slow.peerPieces.get(1), false);
  // The relay's allowance is used up, say: the slow peer is better than nothing.
  assert.equal(urgentToRelay(torrent, relay, { relayDelivers: false }), 0);
  assert.equal(slow.peerPieces.get(1), true);
});

test('peers that are each slow but keep a video playing between them keep their pieces', () => {
  const a = peer(180_000, [true, true, true, true], [[1, 0]]);
  const b = peer(190_000, [true, true, true, true]);
  const c = peer(150_000, [true, true, true, true]);
  const { torrent, relay } = swarm([a, b, c], { critical: [false, true] });
  assert.equal(urgentToRelay(torrent, relay), 0);
  assert.deepEqual(a.cancelled, []);
  assert.equal(relay.peerPieces.get(1), false);
});
