// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSocial, readMagnet } from '../src/shared/social/service.js';
import { MemoryStore } from '../src/shared/social/store.js';
import { encode58, decode58, isAddress } from '../src/shared/social/base58.js';
import { rank, score } from '../src/shared/social/rank.js';

const HOUR = 3_600_000;
const magnet = (n) => `magnet:?xt=urn:btih:${String(n).padStart(40, '0')}&tr=${encodeURIComponent('udp://tracker.example:1337/announce')}&tr=javascript:alert(1)`;

/** A service with a clock that can be moved, and members who sign in with real keys. */
function setup() {
  const clock = { at: Date.UTC(2026, 11, 9, 12) };
  const store = new MemoryStore({ now: () => clock.at });
  const handle = createSocial({ store, now: () => clock.at, adminToken: 'moderator' });
  const member = async () => {
    const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    const address = encode58(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
    const { body } = await handle({ method: 'GET', path: '/challenge', query: new URLSearchParams({ address }) });
    const signature = encode58(new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, pair.privateKey, new TextEncoder().encode(body.message))));
    const session = await handle({ method: 'POST', path: '/session', body: { address, signature } });
    assert.equal(session.status, 200);
    const call = (method, path, body = null, query = {}) => handle({ method, path, body, query: new URLSearchParams(query), token: session.body.token });
    return { address, call, pair };
  };
  return { clock, store, handle, member };
}

test('base58 round-trips keys and knows an address', () => {
  const bytes = Uint8Array.from([0, 0, 1, 2, 3, 255, 254]);
  assert.deepEqual(decode58(encode58(bytes)), bytes);
  assert.equal(decode58('0OIl'), null);
  assert.equal(isAddress('11111111111111111111111111111111'), true);
  assert.equal(isAddress('abc'), false);
});

test('a magnet link is read to its info hash and a clean copy', () => {
  const m = readMagnet(magnet(7), 'Sintel (2010)');
  assert.equal(m.infoHash, '0000000000000000000000000000000000000007');
  assert.equal(m.magnet, `magnet:?xt=urn:btih:${m.infoHash}&dn=Sintel%20(2010)&tr=udp%3A%2F%2Ftracker.example%3A1337%2Fannounce`);
  assert.equal(readMagnet('magnet:?xt=urn:btih:MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U', 'x').infoHash, '6162636465666768696a6b6c6d6e6f7071727374');
  assert.equal(readMagnet('https://example.org/a.torrent', 'x'), null);
  assert.equal(readMagnet('magnet:?xt=urn:btih:zz', 'x'), null);
});

test('signing in needs the wallet to sign the challenge, once', async () => {
  const { handle, member } = setup();
  assert.equal((await handle({ method: 'GET', path: '/feed' })).status, 401);
  const a = await member();
  assert.equal((await a.call('GET', '/me')).body.user.address, a.address);
  // Another wallet's signature, and a challenge that was used, are refused.
  const { body } = await handle({ method: 'GET', path: '/challenge', query: new URLSearchParams({ address: a.address }) });
  const other = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const forged = encode58(new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, other.privateKey, new TextEncoder().encode(body.message))));
  assert.equal((await handle({ method: 'POST', path: '/session', body: { address: a.address, signature: forged } })).status, 401);
  const good = encode58(new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, a.pair.privateKey, new TextEncoder().encode(body.message))));
  assert.equal((await handle({ method: 'POST', path: '/session', body: { address: a.address, signature: good } })).status, 200);
  assert.equal((await handle({ method: 'POST', path: '/session', body: { address: a.address, signature: good } })).status, 401);
  assert.equal((await a.call('DELETE', '/session')).status, 200);
  assert.equal((await a.call('GET', '/me')).status, 401);
});

test('names are unique and checked', async () => {
  const { member } = setup();
  const [a, b] = [await member(), await member()];
  assert.equal((await a.call('PUT', '/me', { name: 'Film_Fan', bio: 'westerns' })).body.user.name, 'Film_Fan');
  assert.equal((await b.call('PUT', '/me', { name: 'film_fan' })).status, 409);
  assert.equal((await b.call('PUT', '/me', { name: 'no spaces' })).status, 400);
  assert.equal((await a.call('PUT', '/me', { name: 'Other' })).status, 200);
  assert.equal((await b.call('PUT', '/me', { name: 'film_fan' })).status, 200);
});

test('posting, reposting, rating, commenting and playing', async () => {
  const { member, clock } = setup();
  const [a, b] = [await member(), await member()];
  assert.equal((await a.call('POST', '/posts', { magnet: 'nope', title: 'Sintel' })).status, 400);
  assert.equal((await a.call('POST', '/posts', { magnet: magnet(1), title: 'Some XXX thing' })).status, 400);
  const made = await a.call('POST', '/posts', { magnet: magnet(1), title: 'Sintel (2010) 1080p', note: 'Open film' });
  assert.equal(made.status, 201);
  const id = made.body.post.id;
  assert.equal(made.body.post.mine, true);
  // The same torrent again points at the post there is.
  const again = await b.call('POST', '/posts', { magnet: magnet(1), title: 'Sintel again' });
  assert.deepEqual([again.status, again.body.id], [409, id]);

  assert.equal((await a.call('POST', `/posts/${id}/repost`)).status, 400);
  assert.equal((await b.call('POST', `/posts/${id}/repost`, { note: 'watch this' })).status, 201);
  assert.equal((await b.call('POST', `/posts/${id}/repost`)).status, 409);

  assert.equal((await b.call('POST', `/posts/${id}/rate`, { stars: 6 })).status, 400);
  await b.call('POST', `/posts/${id}/rate`, { stars: 5 });
  const rated = await b.call('POST', `/posts/${id}/rate`, { stars: 3 });
  assert.deepEqual([rated.body.post.stars, rated.body.post.ratings, rated.body.post.myRating], [3, 1, 3]);

  const thread = await b.call('POST', `/posts/${id}/comments`, { text: '  good  one\n' });
  assert.deepEqual(thread.body.comments.map((c) => c.text), ['good one']);

  await b.call('POST', `/posts/${id}/play`);
  await b.call('POST', `/posts/${id}/play`);
  clock.at += 24 * HOUR;
  await b.call('POST', `/posts/${id}/play`);
  const seen = (await a.call('GET', `/posts/${id}`)).body.post;
  assert.deepEqual([seen.plays, seen.comments, seen.reposts], [2, 1, 1]);

  // The reposter's profile shows the post under their name.
  const profile = (await a.call('GET', `/users/${b.address}`)).body;
  assert.equal(profile.posts[0].id, id);
  assert.equal(profile.posts[0].repost.by, b.address);
  assert.equal(profile.posts[0].repost.note, 'watch this');
});

test('feeds: latest, following, and the watching row', async () => {
  const { member, clock } = setup();
  const [a, b, c] = [await member(), await member(), await member()];
  const first = (await a.call('POST', '/posts', { magnet: magnet(1), title: 'First' })).body.post.id;
  clock.at += HOUR;
  const second = (await b.call('POST', '/posts', { magnet: magnet(2), title: 'Second' })).body.post.id;
  assert.deepEqual((await c.call('GET', '/feed', null, { tab: 'latest' })).body.posts.map((p) => p.id), [second, first]);
  assert.deepEqual((await c.call('GET', '/feed', null, { tab: 'following' })).body.posts, []);
  await c.call('POST', `/users/${a.address}/follow`);
  await c.call('POST', `/users/${a.address}/follow`);
  assert.deepEqual((await c.call('GET', '/feed', null, { tab: 'following' })).body.posts.map((p) => p.id), [first]);
  assert.equal((await c.call('GET', `/users/${a.address}`)).body.user.followers, 1);
  await c.call('DELETE', `/users/${a.address}/follow`);
  assert.equal((await c.call('GET', `/users/${a.address}`)).body.following, false);

  // Nobody played anything: the newest posts fill the row. A play puts its post first.
  assert.deepEqual((await c.call('GET', '/watching')).body.posts.map((p) => [p.id, p.watched]), [[second, false], [first, false]]);
  await c.call('POST', `/posts/${first}/play`);
  assert.deepEqual((await c.call('GET', '/watching')).body.posts.map((p) => [p.id, p.watched]), [[first, true], [second, false]]);
});

test('the top list holds the newest hundred, first in first out', async () => {
  const { member, clock, store } = setup();
  const ids = [];
  // More members than one member's daily limit allows posts.
  for (let m = 0; m < 11; m++) {
    const who = await member();
    for (let i = 0; i < 10 && ids.length < 103; i++) {
      clock.at += 1000;
      ids.push((await who.call('POST', '/posts', { magnet: magnet(ids.length + 1), title: `Video ${ids.length + 1}` })).body.post.id);
    }
    if (m === 0) assert.equal((await who.call('POST', '/posts', { magnet: magnet(9999), title: 'One too many' })).status, 429);
  }
  const viewer = await member();
  const top = (await viewer.call('GET', '/top')).body.posts.map((p) => p.id);
  assert.equal(top.length, 100);
  assert.equal(top[0], ids[102]);
  assert.equal(top.includes(ids[2]), false);
  assert.equal(await store.run('ZCARD', 'top'), 100);
});

test('removing and reporting', async () => {
  const { member, handle } = setup();
  const a = await member();
  const id = (await a.call('POST', '/posts', { magnet: magnet(1), title: 'Mine' })).body.post.id;
  const b = await member();
  assert.equal((await b.call('DELETE', `/posts/${id}`)).status, 403);
  for (let i = 0; i < 5; i++) await (await member()).call('POST', `/posts/${id}/report`);
  assert.deepEqual((await b.call('GET', '/feed', null, { tab: 'latest' })).body.posts, []);
  assert.equal((await handle({ method: 'DELETE', path: `/posts/${id}`, token: 'moderator' })).status, 200);
  assert.equal((await a.call('GET', `/posts/${id}`)).status, 404);
  // Its torrent can be posted again.
  assert.equal((await b.call('POST', '/posts', { magnet: magnet(1), title: 'Again' })).status, 201);
});

test('ranking: engagement, age, who you follow, and not one member only', () => {
  const now = 100 * HOUR;
  const post = (over) => ({ author: 'x', createdAt: now, plays: 0, stars: 0, ratings: 0, comments: 0, reposts: 0, ...over });
  assert.ok(score(post({ comments: 1 }), { now }) > score(post({ reposts: 1 }), { now }));
  assert.ok(score(post({ reposts: 1 }), { now }) > score(post({ plays: 1 }), { now }));
  assert.ok(score(post({ ratings: 2, stars: 10 }), { now }) > score(post(), { now }));
  assert.ok(score(post({ ratings: 2, stars: 2 }), { now }) < score(post(), { now }));
  assert.equal(score(post({ createdAt: now - 12 * HOUR }), { now }), 0.5);
  assert.equal(score(post({ author: 'f' }), { now, following: new Set(['f']) }), 1.5);
  const order = rank([post({ id: 1, author: 'a', comments: 3 }), post({ id: 2, author: 'a', comments: 2.9 }), post({ id: 3, author: 'b', comments: 2 })], { now }).map((p) => p.id);
  assert.deepEqual(order, [1, 3, 2]);
});
