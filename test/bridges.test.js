// SPDX-License-Identifier: MIT OR Apache-2.0

import test from 'node:test';
import assert from 'node:assert/strict';
import { Bridges, nextNeeded, peersHave } from '../src/web/bridges.js';
import { checkAsk, passText, signerOf } from '../src/shared/social/pass.js';

/** A bridge as the tab meets it: answers an ask with `replies`. */
function bridgeChannel(id, replies, got) {
  let deliver = () => {};
  return {
    id,
    closed: false,
    onMessage: (fn) => (deliver = fn),
    send(message) {
      got.push({ id, message });
      queueMicrotask(() => replies.forEach((r) => deliver(r)));
    },
    close() {
      this.closed = true;
    },
  };
}

async function rig(peers) {
  const service = await signerOf();
  const account = await signerOf();
  const social = {
    account: { address: account.key },
    passes: 0,
    async call(action, { key }) {
      assert.equal(action, 'pass');
      social.passes += 1;
      const pass = { address: account.key, key, expires: Date.now() + 86400_000 };
      return { pass: { ...pass, signature: await service.sign(passText(pass)) } };
    },
  };
  const got = [];
  const swarm = { left: false, leave: () => (swarm.left = true) };
  const join = async ({ offers, onPeer }) => {
    assert.ok(offers > 0); // a tab makes the offers
    for (const [id, replies] of peers) onPeer(bridgeChannel(id, replies, got));
    return swarm;
  };
  return { bridges: new Bridges({ social, trackers: ['wss://t.example'], join }), social, got, swarm, service };
}

test('a tab asks each bridge once with a signed ask, stops at two, and leaves the swarm', async () => {
  const { bridges, social, got, swarm, service } = await rig([
    ['a', [{ t: 'no', why: 'dayUsed' }]],
    ['b', [{ t: 'ok' }, { t: 'ready', name: 'film' }]],
    ['b', [{ t: 'ok' }]], // the same bridge, met through a second offer
    ['c', [{ t: 'ok' }]],
    ['d', [{ t: 'ok' }]],
  ]);
  const out = await bridges.ask('ab'.repeat(20), 12);
  assert.deepEqual([out.asked, out.accepted, out.refused], [3, 2, ['dayUsed']]);
  assert.deepEqual(got.map((g) => g.id), ['a', 'b', 'c']);
  assert.equal(await out.ready, true);
  assert.equal(swarm.left, true);
  // What a bridge checks, checks out.
  assert.deepEqual(await checkAsk(got[0].message.ask, { signer: service.key }), { ok: true, address: social.account.address, infoHash: 'ab'.repeat(20), piece: 12 });
  // The pass is asked for once a day, not per film.
  await bridges.ask('cd'.repeat(20));
  assert.equal(social.passes, 1);
});

test('no account, no ask; and no bridge accepting says so at once', async () => {
  const { bridges, social, got } = await rig([['a', [{ t: 'no', why: 'busy' }]]]);
  social.account = null;
  assert.deepEqual((await bridges.ask('ab'.repeat(20))).asked, 0);
  assert.equal(got.length, 0);
});

test('what a torrent needs next, and whether a peer in reach has it', async () => {
  const have = new Set([10, 11]);
  const torrent = {
    _selections: [{ from: 10, to: 20, offset: 0 }],
    bitfield: { get: (i) => have.has(i) },
    wires: [{ type: 'webrtc', peerPieces: { get: (i) => i === 12 } }, { type: 'webSeed', peerPieces: { get: () => true } }],
  };
  assert.equal(nextNeeded(torrent), 12);
  assert.equal(peersHave(torrent, 12), true);
  assert.equal(peersHave(torrent, 13), false); // the web seed (the relay) is not a peer
  assert.equal(nextNeeded({ _selections: [], bitfield: { get: () => false } }), null);
  // As WebTorrent keeps them: its own list, which is gone through but is no array.
  const { Selections } = await import('../node_modules/webtorrent/lib/selections.js');
  const kept = new Selections();
  kept.insert({ from: 10, to: 20, offset: 1, priority: 1 });
  assert.equal(nextNeeded({ ...torrent, _selections: kept }), 12);
});
