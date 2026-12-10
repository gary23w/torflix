// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkAsk, makeAsk, readBlocklist, sha256Hex, signerOf } from '../src/shared/social/pass.js';
import { createSocial, readMagnet, KEEP_SECS, ACCOUNT_SECS } from '../src/shared/social/service.js';
import { MemoryStore } from '../src/shared/social/store.js';
import { encode58, decode58, isAddress } from '../src/shared/social/base58.js';
import { rank, score } from '../src/shared/social/rank.js';

const HOUR = 3_600_000;
const magnet = (n) => `magnet:?xt=urn:btih:${String(n).padStart(40, '0')}&tr=${encodeURIComponent('udp://tracker.example:1337/announce')}&tr=javascript:alert(1)`;

/** A service with a clock that can be moved, and members who sign in with real keys. */
function setup(keep = {}, extra = {}) {
  const clock = { at: Date.UTC(2026, 11, 9, 12) };
  const store = new MemoryStore({ now: () => clock.at });
  const owners = [];
  const handle = createSocial({ store, now: () => clock.at, adminToken: 'tools', owners, keep, ...extra });
  const member = async () => {
    const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    const address = encode58(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
    return signIn(pair, address);
  };
  /** A member whose address the service is configured with as an owner. */
  const owner = async () => {
    const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    const address = encode58(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
    owners.push(address);
    return signIn(pair, address);
  };
  const signIn = async (pair, address) => {
    const { body } = await handle({ method: 'GET', path: '/challenge', query: new URLSearchParams({ address }) });
    const signature = encode58(new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, pair.privateKey, new TextEncoder().encode(body.message))));
    const session = await handle({ method: 'POST', path: '/session', body: { address, signature } });
    assert.equal(session.status, 200);
    const call = (method, path, body = null, query = {}) => handle({ method, path, body, query: new URLSearchParams(query), token: session.body.token });
    return { address, call, pair };
  };
  return { clock, store, handle, member, owner };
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
  // Web seeds over HTTPS are kept, two at most; anything else is dropped.
  assert.equal(readMagnet(`${magnet(7)}&ws=https%3A%2F%2Fexample.org%2Ff.mp4&ws=http%3A%2F%2Fexample.org%2Fg.mp4`, 'x').magnet.split('&ws=').length, 2);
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

test('reports remove nothing: they fill a queue that a moderator settles', async () => {
  const { member, handle, owner } = setup();
  const a = await member();
  const id = (await a.call('POST', '/posts', { magnet: magnet(1), title: 'Mine' })).body.post.id;
  const b = await member();
  assert.equal((await b.call('DELETE', `/posts/${id}`)).status, 403);
  // Twenty members report it, one of them twice: it stays where it was.
  for (let i = 0; i < 20; i++) await (await member()).call('POST', `/posts/${id}/report`, { reason: 'spam', text: 'seen it everywhere' });
  await b.call('POST', `/posts/${id}/report`, { reason: 'wrong' });
  await b.call('POST', `/posts/${id}/report`, { reason: 'wrong' });
  assert.equal((await b.call('GET', '/feed', null, { tab: 'latest' })).body.posts.length, 1);
  assert.equal((await b.call('GET', '/top')).body.posts.length, 1);
  // Members do not see the queue; the owner does, with what was said.
  assert.equal((await b.call('GET', '/mod/queue')).status, 403);
  const boss = await owner();
  const queue = (await boss.call('GET', '/mod/queue')).body.items;
  assert.equal(queue.length, 1);
  assert.deepEqual([queue[0].kind, queue[0].reports, queue[0].reasons], ['post', 21, { spam: 20, wrong: 1 }]);
  assert.equal(queue[0].item.title, 'Mine');
  // Kept: out of the queue, still listed.
  assert.equal((await boss.call('POST', '/mod/resolve', { kind: 'post', id, action: 'keep' })).status, 200);
  assert.deepEqual((await boss.call('GET', '/mod/queue')).body.items, []);
  assert.equal((await b.call('GET', '/feed', null, { tab: 'latest' })).body.posts.length, 1);
  // Reported again and removed: gone, and its torrent can be posted again.
  await b.call('POST', `/posts/${id}/report`, { reason: 'harmful' });
  assert.equal((await boss.call('POST', '/mod/resolve', { kind: 'post', id, action: 'remove' })).status, 200);
  assert.equal((await a.call('GET', `/posts/${id}`)).status, 404);
  assert.equal((await b.call('POST', '/posts', { magnet: magnet(1), title: 'Again' })).status, 201);
  assert.deepEqual((await boss.call('GET', '/mod/log')).body.entries.map((e) => e.action), ['remove', 'keep']);
  // The tools' token acts as an owner.
  assert.equal((await handle({ method: 'GET', path: '/mod/queue', token: 'tools' })).status, 200);
});

test('owners name moderators; a moderator removes, bans and gives places', async () => {
  const { member, owner } = setup();
  const boss = await owner();
  const mod = await member();
  const troll = await member();
  const a = await member();
  assert.equal((await mod.call('POST', '/mod/moderators', { address: mod.address })).status, 403);
  assert.equal((await boss.call('POST', '/mod/moderators', { address: mod.address })).status, 200);
  assert.equal((await mod.call('GET', '/me')).body.user.role, 'moderator');
  assert.equal((await mod.call('POST', '/mod/moderators', { address: a.address })).status, 403);

  const bad = (await troll.call('POST', '/posts', { magnet: magnet(1), title: 'Junk one' })).body.post.id;
  await troll.call('POST', '/posts', { magnet: magnet(2), title: 'Junk two' });
  const good = (await a.call('POST', '/posts', { magnet: magnet(3), title: 'Good film' })).body.post.id;
  const comment = (await troll.call('POST', `/posts/${good}/comments`, { text: 'rude' })).body.comments[0].id;
  assert.equal((await a.call('DELETE', `/comments/${comment}`)).status, 403);
  await a.call('POST', `/comments/${comment}/report`, { reason: 'abuse' });
  assert.equal((await mod.call('GET', '/mod/queue')).body.items[0].item.text, 'rude');
  assert.equal((await mod.call('POST', '/mod/resolve', { kind: 'comment', id: comment, action: 'remove' })).status, 200);
  assert.equal((await a.call('GET', `/posts/${good}`)).body.post.comments, 0);
  assert.equal((await mod.call('DELETE', `/posts/${bad}`)).status, 200);

  // A ban stops writing, not reading; with removePosts the member's posts go too.
  assert.equal((await mod.call('POST', '/mod/ban', { address: boss.address })).status, 403);
  assert.equal((await mod.call('POST', '/mod/ban', { address: troll.address, reason: 'spam', removePosts: true })).status, 200);
  assert.equal((await troll.call('GET', '/feed', null, { tab: 'latest' })).body.posts.length, 1);
  assert.equal((await troll.call('POST', `/posts/${good}/comments`, { text: 'again' })).status, 403);
  assert.equal((await troll.call('GET', '/me')).body.user.banned, true);
  assert.equal((await mod.call('POST', '/mod/unban', { address: troll.address })).status, 200);
  assert.equal((await troll.call('POST', `/posts/${good}/comments`, { text: 'sorry' })).status, 200);

  // A place: the post leads the top list while it lasts.
  const newer = (await mod.call('POST', '/posts', { magnet: magnet(4), title: 'Newer' })).body.post.id;
  assert.deepEqual((await a.call('GET', '/top')).body.posts.map((p) => p.id), [newer, good]);
  assert.equal((await a.call('POST', '/mod/feature', { id: good, days: 7 })).status, 403);
  assert.equal((await mod.call('POST', '/mod/feature', { id: good, days: 7 })).body.post.featured, true);
  assert.deepEqual((await a.call('GET', '/top')).body.posts.map((p) => p.id), [good, newer]);
  assert.equal((await mod.call('POST', '/mod/feature', { id: good, days: 0 })).body.post.featured, false);
  assert.deepEqual((await a.call('GET', '/places')).body, { paid: false, size: 100, offers: [] });
});

test('a place runs out by itself', async () => {
  const { member, owner, clock } = setup();
  const boss = await owner();
  const a = await member();
  const old = (await a.call('POST', '/posts', { magnet: magnet(1), title: 'Old' })).body.post.id;
  clock.at += HOUR;
  const fresh = (await a.call('POST', '/posts', { magnet: magnet(2), title: 'Fresh' })).body.post.id;
  await boss.call('POST', '/mod/feature', { id: old, days: 1 });
  assert.deepEqual((await a.call('GET', '/top')).body.posts.map((p) => p.id), [old, fresh]);
  clock.at += 25 * HOUR;
  assert.deepEqual((await a.call('GET', '/top')).body.posts.map((p) => p.id), [fresh, old]);
});

test('likes on posts and comments count once a member, and come off', async () => {
  const { member } = setup();
  const a = await member();
  const b = await member();
  const id = (await a.call('POST', '/posts', { magnet: magnet(1), title: 'Liked' })).body.post.id;
  assert.deepEqual((await b.call('POST', `/posts/${id}/like`)).body, { liked: true, likes: 1 });
  assert.deepEqual((await b.call('POST', `/posts/${id}/like`)).body, { liked: true, likes: 1 });
  assert.deepEqual([(await b.call('GET', `/posts/${id}`)).body.post.liked, (await a.call('GET', `/posts/${id}`)).body.post.liked], [true, false]);
  const c = (await a.call('POST', `/posts/${id}/comments`, { text: 'hello' })).body.comments[0];
  assert.deepEqual([c.likes, c.mine], [0, true]);
  await b.call('POST', `/comments/${c.id}/like`);
  assert.deepEqual((await b.call('GET', `/posts/${id}`)).body.comments.map((x) => [x.likes, x.liked, x.mine]), [[1, true, false]]);
  assert.deepEqual((await b.call('DELETE', `/posts/${id}/like`)).body, { liked: false, likes: 0 });
  // Its author takes a comment back.
  assert.equal((await a.call('DELETE', `/comments/${c.id}`)).status, 200);
  assert.deepEqual((await a.call('GET', `/posts/${id}`)).body.comments, []);
});

test('a torrent is found by its info hash, with its comments', async () => {
  const { member } = setup();
  const a = await member();
  const hash = '0'.repeat(39) + '1';
  assert.deepEqual((await a.call('GET', `/torrents/${hash}`)).body, { post: null, comments: [] });
  const id = (await a.call('POST', '/posts', { magnet: magnet(1), title: 'Found' })).body.post.id;
  await a.call('POST', `/posts/${id}/comments`, { text: 'here' });
  const found = (await a.call('GET', `/torrents/${hash}`)).body;
  assert.deepEqual([found.post.id, found.comments.length], [id, 1]);
  assert.equal((await a.call('GET', '/torrents/nothex')).status, 400);
});

test('reviews: one a member a title, averaged, liked, edited and removed', async () => {
  const { member, owner } = setup();
  const a = await member();
  const b = await member();
  const key = 'sintel';
  assert.deepEqual((await a.call('GET', '/title', null, { key })).body, { title: { key, name: '', stars: 0, ratings: 0 }, mine: null, reviews: [] });
  assert.equal((await a.call('PUT', '/title/review', { key: 'Not A Key!', stars: 5 })).status, 400);
  assert.equal((await a.call('PUT', '/title/review', { key, stars: 6 })).status, 400);
  await a.call('PUT', '/title/review', { key, name: 'Sintel', stars: 5, text: 'A short film that earns its ending.' });
  // Stars alone count in the average, and are not listed as a review to read.
  const page = (await b.call('PUT', '/title/review', { key, name: 'Sintel', stars: 2 })).body;
  assert.deepEqual(page.title, { key, name: 'Sintel', stars: 7, ratings: 2 });
  assert.deepEqual(page.reviews.map((r) => [r.stars, r.mine]), [[5, false]]);
  assert.equal(page.mine.stars, 2);
  // Writing again changes the member's review.
  const again = (await b.call('PUT', '/title/review', { key, stars: 4, text: 'Better the second time.' })).body;
  assert.deepEqual([again.title.stars, again.title.ratings, again.reviews.length], [9, 2, 2]);
  // A liked review leads.
  const mine = again.reviews.find((r) => r.mine);
  await a.call('POST', `/reviews/${mine.id}/like`);
  assert.equal((await a.call('GET', '/title', null, { key })).body.reviews[0].id, mine.id);
  // A member's reviews are on their profile.
  assert.deepEqual((await a.call('GET', `/users/${b.address}`)).body.reviews.map((r) => r.name), ['Sintel']);
  // Reported, then removed by the owner: the average follows.
  await a.call('POST', `/reviews/${mine.id}/report`, { reason: 'abuse' });
  const boss = await owner();
  assert.equal((await boss.call('GET', '/mod/queue')).body.items[0].kind, 'review');
  assert.equal((await boss.call('DELETE', `/reviews/${mine.id}`)).status, 200);
  assert.deepEqual((await boss.call('GET', '/mod/queue')).body.items, []);
  assert.deepEqual((await a.call('GET', '/title', null, { key })).body.title, { key, name: 'Sintel', stars: 5, ratings: 1 });
});

test('rotation: one post more than is kept deletes the oldest, with everything on it', async () => {
  const { member, store, clock } = setup({ posts: 3 });
  const a = await member();
  const b = await member();
  const first = (await a.call('POST', '/posts', { magnet: magnet(1), title: 'First' })).body.post.id;
  const comment = (await b.call('POST', `/posts/${first}/comments`, { text: 'soon gone' })).body.comments[0].id;
  await b.call('POST', `/comments/${comment}/like`);
  await b.call('POST', `/posts/${first}/like`);
  await b.call('POST', `/posts/${first}/rate`, { stars: 4 });
  await b.call('POST', `/posts/${first}/report`, { reason: 'spam' });
  clock.at += 1000;
  const repost = (await b.call('POST', `/posts/${first}/repost`)).body.post.repost.id;
  const ids = [];
  for (let n = 2; n <= 4; n++) {
    clock.at += 1000;
    ids.push((await a.call('POST', '/posts', { magnet: magnet(n), title: `Post ${n}` })).body.post.id);
  }
  // Kept: the newest three rows. The first post and the repost of it are gone, with their keys.
  assert.deepEqual((await a.call('GET', '/feed', null, { tab: 'latest' })).body.posts.map((p) => p.id), ids.reverse());
  assert.equal((await a.call('GET', `/posts/${first}`)).status, 404);
  for (const key of [`p:${first}`, `p:${first}:c`, `p:${first}:r`, `p:${first}:l`, `p:${first}:rp`, `rep:post:${first}`, `c:${comment}`, `c:${comment}:l`, `p:${repost}`, `ih:${'0'.repeat(39)}1`]) {
    assert.equal(await store.run('TTL', key), -2, key);
  }
  assert.equal(await store.run('ZCARD', 'all'), 3);
  assert.deepEqual((await a.call('GET', '/mod/queue', null)).status, 403);
  assert.equal(await store.run('ZCARD', 'mod:queue'), 0);
  assert.equal((await b.call('GET', `/users/${b.address}`)).body.user.posts, 0);
  assert.equal((await a.call('GET', '/me')).body.user.posts, 3);
  // Its torrent can be posted again.
  assert.equal((await b.call('POST', '/posts', { magnet: magnet(1), title: 'First again' })).status, 201);
});

test('rotation: a post holds its newest comments, a title its newest reviews', async () => {
  const { member, store, clock } = setup({ comments: 2, reviews: 2 });
  const a = await member();
  const id = (await a.call('POST', '/posts', { magnet: magnet(1), title: 'Busy' })).body.post.id;
  let view;
  for (const said of ['one', 'two', 'three']) {
    clock.at += 1000;
    view = (await a.call('POST', `/posts/${id}/comments`, { text: said })).body;
  }
  assert.deepEqual(view.comments.map((c) => c.text), ['two', 'three']);
  assert.equal(view.post.comments, 2);
  assert.equal(await store.run('TTL', 'c:1'), -2);
  let page;
  for (const stars of [1, 5, 5]) {
    clock.at += 1000;
    page = (await (await member()).call('PUT', '/title/review', { key: 'sintel', name: 'Sintel', stars, text: `${stars} stars` })).body;
  }
  assert.deepEqual(page.title, { key: 'sintel', name: 'Sintel', stars: 10, ratings: 2 });
  assert.equal(await store.run('TTL', 'r:1'), -2);
});

test('everything lapses: content after KEEP_SECS without a write, an account after ACCOUNT_SECS away', async () => {
  const { member, store, clock } = setup();
  const a = await member();
  const b = await member();
  await a.call('PUT', '/me', { name: 'keeper' });
  await a.call('POST', `/users/${b.address}/follow`);
  const id = (await a.call('POST', '/posts', { magnet: magnet(1), title: 'Quiet' })).body.post.id;
  const busy = (await a.call('POST', '/posts', { magnet: magnet(2), title: 'Busy' })).body.post.id;
  await a.call('POST', `/posts/${id}/comments`, { text: 'hello' });
  await b.call('PUT', '/title/review', { key: 'sintel', stars: 4, text: 'fine' });
  for (const key of [`p:${id}`, `p:${id}:c`, 'c:1', `ih:${'0'.repeat(39)}1`, 'r:1', 't:sintel', 't:sintel:r', 't:sintel:by']) assert.equal(await store.run('TTL', key), KEEP_SECS, key);
  for (const key of [`u:${a.address}`, 'name:keeper', `fo:${a.address}`, `fr:${b.address}`, `tl:u:${a.address}`, `rv:u:${b.address}`]) assert.ok((await store.run('TTL', key)) > 0 && (await store.run('TTL', key)) <= ACCOUNT_SECS, key);
  // A write to a post puts its end off; the quiet one goes.
  clock.at += (KEEP_SECS - 10) * 1000;
  const c = await member();
  await c.call('POST', `/posts/${busy}/like`);
  clock.at += 20 * 1000;
  assert.deepEqual((await c.call('GET', '/feed', null, { tab: 'latest' })).body.posts.map((p) => p.id), [busy]);
  assert.equal((await c.call('GET', '/title', null, { key: 'sintel' })).body.title.ratings, 0);
  // The account that stayed away lapses, and its name is free again.
  clock.at += (ACCOUNT_SECS - KEEP_SECS) * 1000;
  assert.equal(await store.run('TTL', `u:${a.address}`), -2);
  const d = await member();
  assert.equal((await d.call('PUT', '/me', { name: 'keeper' })).status, 200);
});

test('bridges: a member gets a pass a bridge can check offline; a banned member gets none', async () => {
  const signer = await signerOf();
  const { member, owner, handle, store, clock } = setup({}, { signer });
  const a = await member();
  const boss = await owner();
  assert.deepEqual((await handle({ method: 'GET', path: '/signer' })).body, { key: signer.key });
  const mine = await signerOf();
  const { status, body } = await a.call('POST', '/pass', { key: mine.key });
  assert.equal(status, 200);
  assert.equal(body.pass.address, a.address);
  const ask = await makeAsk({ infoHash: '0'.repeat(39) + '1', piece: 7, pass: body.pass, signer: mine, now: () => clock.at });
  assert.deepEqual(await checkAsk(ask, { signer: signer.key, now: () => clock.at }), { ok: true, address: a.address, infoHash: '0'.repeat(39) + '1', piece: 7 });
  // Changed on the way, signed by someone else, another service's pass, or too old: refused.
  assert.equal((await checkAsk({ ...ask, infoHash: '0'.repeat(39) + '2' }, { signer: signer.key, now: () => clock.at })).why, 'signature');
  assert.equal((await checkAsk({ ...ask, pass: { ...ask.pass, address: boss.address } }, { signer: signer.key, now: () => clock.at })).why, 'notMember');
  assert.equal((await checkAsk(ask, { signer: (await signerOf()).key, now: () => clock.at })).why, 'notMember');
  assert.equal((await checkAsk(ask, { signer: signer.key, now: () => clock.at + 6 * 60_000 })).why, 'expired');
  assert.equal((await checkAsk(await makeAsk({ infoHash: '0'.repeat(39) + '1', pass: body.pass, signer: mine, now: () => clock.at + 25 * 3600_000 }), { signer: signer.key, now: () => clock.at + 25 * 3600_000 })).why, 'passExpired');
  assert.equal((await a.call('POST', '/pass', { key: 'short' })).status, 400);
  await boss.call('POST', '/mod/ban', { address: a.address, reason: 'spam' });
  assert.equal((await a.call('POST', '/pass', { key: mine.key })).status, 403);
  // The blocklist: signed, and hashes of hashes.
  await store.run('SADD', 'relay:blocked', 'ab'.repeat(20));
  const list = (await handle({ method: 'GET', path: '/blocklist' })).body;
  const blocked = await readBlocklist(list, signer.key);
  assert.ok(blocked.has(await sha256Hex('ab'.repeat(20))));
  assert.equal(JSON.stringify(list).includes('ab'.repeat(20)), false);
  assert.equal(await readBlocklist({ ...list, hashes: [] }, signer.key), null);
  // A service with no signer says so.
  assert.equal((await setup().handle({ method: 'GET', path: '/signer' })).status, 404);
});

test('new accounts are limited a day over the whole community', async () => {
  const { member, store, handle, clock } = setup();
  await member();
  await store.run('SET', `new:${new Date(clock.at).toISOString().slice(0, 10)}`, '500');
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const address = encode58(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
  const { body } = await handle({ method: 'GET', path: '/challenge', query: new URLSearchParams({ address }) });
  const signature = encode58(new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, pair.privateKey, new TextEncoder().encode(body.message))));
  assert.equal((await handle({ method: 'POST', path: '/session', body: { address, signature } })).status, 429);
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

test('bridges that listen over QUIC say where, under the address they came from, and members are given a few', async () => {
  const { member, handle, clock } = setup();
  const a = await member();
  const hash = 'ab'.repeat(32);
  const say = (ip, body) => handle({ method: 'POST', path: '/bridges', body, ip });
  const good = { port: 46881, hash, expires: clock.at + 9 * 86_400_000 };
  assert.equal((await say('203.0.113.7', good)).status, 200);
  assert.equal((await say('2001:db8::7', { ...good, port: 5000 })).status, 200);
  // Said again: still one entry. Not a bridge's words, or from nowhere: refused.
  assert.equal((await say('203.0.113.7', good)).status, 200);
  assert.equal((await say('203.0.113.7', { ...good, port: 80 })).status, 400);
  assert.equal((await say('203.0.113.7', { ...good, hash: 'zz' })).status, 400);
  assert.equal((await say('203.0.113.7', { ...good, expires: clock.at + 30 * 86_400_000 })).status, 400);
  assert.equal((await say('', good)).status, 400);
  // For members only.
  assert.equal((await handle({ method: 'GET', path: '/bridges' })).status, 401);
  const { body } = await a.call('GET', '/bridges');
  assert.deepEqual(body.bridges.map((b) => `${b.host}|${b.port}`).sort(), ['2001:db8::7|5000', '203.0.113.7|46881']);
  assert.equal(body.bridges[0].hash, hash);
  // A bridge that stopped saying so is gone within the half hour.
  clock.at += 26 * 60_000;
  assert.deepEqual((await a.call('GET', '/bridges')).body.bridges, []);
});
