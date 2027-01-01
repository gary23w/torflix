// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { Social } from '../src/main/social.js';

function client(fetchImpl, opts = {}) {
  return new Social({
    store: { loadSync: () => ({ address: 'alice', token: 'session' }), save() {} },
    serviceOf: () => 'https://example.invalid',
    fetchImpl,
    ...opts,
  });
}

test('a delayed wallet connection cannot replace a newly connected account', async () => {
  const first = Promise.withResolvers();
  let connects = 0;
  const saved = [];
  const social = client(async (url) => {
    const address = new URL(url).searchParams.get('address');
    return address
      ? Response.json({ message: `Torflix sign-in\nAddress: ${address}\nNonce: test` })
      : Response.json({ token: 'session', user: { name: 'Alice' } });
  }, {
    store: { loadSync: () => null, save: (account) => saved.push(account.address) },
    wallet: {
      available: () => true,
      connect: () => ++connects === 1 ? first.promise : Promise.resolve('alice'),
      sign: async () => new Uint8Array(64),
    },
  });
  const late = social.connectWallet();
  await social.connectWallet();
  first.resolve('bob');
  await assert.rejects(late, { kind: 'exists' });
  assert.equal(social.status().account.address, 'alice');
  assert.deepEqual(saved, ['alice']);
});

test('a late session cannot sign the member back in after sign-out', async () => {
  const pending = Promise.withResolvers();
  const requested = Promise.withResolvers();
  const social = client(async (url, { method }) => {
    if (method === 'DELETE') return Response.json({});
    if (method === 'GET') return Response.json({ message: 'Torflix sign-in\nAddress: alice\nNonce: test' });
    requested.resolve();
    return pending.promise;
  }, { wallet: { available: () => true, sign: async () => new Uint8Array(64) } });
  const login = social.signIn();
  await requested.promise;
  await social.signOut();
  pending.resolve(Response.json({ token: 'late', user: { name: 'Alice' } }));
  await assert.rejects(login, { kind: 'changed' });
  assert.equal(social.status().account.signedIn, false);
});

test('disabled Social does not serve cached lists', async () => {
  let service = 'https://example.invalid';
  const social = client(async () => Response.json({ posts: [] }), { serviceOf: () => service });
  await social.call('watching');
  service = '';
  await assert.rejects(social.call('watching'), { kind: 'off' });
});

test('disabling Social during sign-in cancels the queued feed request', async () => {
  let service = 'https://example.invalid';
  const requested = Promise.withResolvers();
  const session = Promise.withResolvers();
  const paths = [];
  const social = client(async (url) => {
    const path = new URL(url).pathname;
    paths.push(path);
    if (path.endsWith('/challenge')) return Response.json({ message: 'Torflix sign-in\nAddress: alice\nNonce: test' });
    requested.resolve();
    return session.promise;
  }, {
    serviceOf: () => service,
    store: { loadSync: () => ({ address: 'alice' }), save() {} },
    wallet: { available: () => true, sign: async () => new Uint8Array(64) },
  });
  const feed = social.call('feed');
  await requested.promise;
  service = '';
  session.resolve(Response.json({ token: 'late', user: { name: 'Alice' } }));
  await assert.rejects(feed, { kind: 'off' });
  assert.deepEqual(paths, ['/v1/social/challenge', '/v1/social/session']);
});

test('delayed feed replies cannot overwrite the cache after a like', async () => {
  const pending = Promise.withResolvers();
  let reads = 0;
  const social = client(async (url, { method }) => {
    if (method === 'POST') return Response.json({ liked: true });
    return ++reads === 1 ? pending.promise : Response.json({ liked: true });
  });
  const old = social.call('feed');
  await social.call('like', { id: '123' });
  pending.resolve(Response.json({ liked: false }));
  await old;
  assert.equal((await social.call('feed')).liked, true);
  assert.equal((await social.call('feed')).liked, true);
  assert.equal(reads, 2);
});
