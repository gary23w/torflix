// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Torflix's community service: members post torrents, and rate, comment on, repost and play
// each other's posts. This file is the whole service as one function of a request and a store
// (store.js); social/api/social.js puts it on Vercel, tools/social.mjs --serve on this computer.
//
// An account is a Solana wallet address, which is an Ed25519 public key: to sign in, the app
// asks for a challenge, signs it with the wallet's key, and gets a session token back. No
// password, no e-mail address, and nothing here touches the blockchain. Everything but
// signing in needs a session: the community is for members.
//
//   GET    /challenge?address=      the text to sign
//   POST   /session                 { address, signature } -> { token, user }
//   DELETE /session
//   GET    /me                      PUT /me { name, bio }
//   GET    /users/<address>         a profile and its posts
//   POST   /users/<address>/follow  DELETE the same
//   POST   /posts                   { magnet, title, note }
//   GET    /posts/<id>              with its comments
//   DELETE /posts/<id>              its author's (or the moderator's)
//   POST   /posts/<id>/repost | rate { stars } | comments { text } | play | report
//   GET    /feed?tab=foryou|following|latest
//   GET    /top                     the top 100: for now the newest hundred posts, first in
//                                   first out
//   GET    /watching                what members played today and yesterday
//
// What is kept (Redis keys):  u:<address> profile · name:<name> -> address · sess:<hash> ->
// address · p:<id> post · p:<id>:r ratings by member · p:<id>:c its comments · c:<id> comment ·
// ih:<info hash> -> post · tl:latest, tl:u:<address>, top, watch:<day> ordered lists ·
// fo:<address> follows · fr:<address> followers.

import { decode58, encode58, isAddress } from './base58.js';
import { rank } from './rank.js';

const CHALLENGE_SECS = 300;
const SESSION_SECS = 30 * 86400;
const TOP_SIZE = 100;
const FEED_SIZE = 50;
const CANDIDATES = 200;
const COMMENTS_SHOWN = 100;
const WATCHING_SIZE = 24;
/** A post reported by this many members leaves the lists until the moderator looks. */
const REPORTS_TO_HIDE = 5;
const LIMITS = { challenge: [20, 600], post: [10, 86400], comment: [60, 3600], action: [600, 3600] };
const NAME = /^[A-Za-z0-9_]{3,20}$/;
const TRACKER = /^(udp|https?|wss?):\/\/[^\s"<>]{4,200}$/i;
/** Titles this community does not list. */
const UNLISTED = /\b(xxx|porn|porno|hentai|onlyfans|brazzers|jav)\b/i;

const text = (v, max) => (typeof v === 'string' ? v.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max) : '');
const answer = (status, body) => ({ status, body });
const refuse = (status, error, message) => answer(status, { error, message });
const day = (ms) => new Date(ms).toISOString().slice(0, 10);

/** The text a wallet signs to sign in. */
export function challengeText(address, nonce) {
  return `Torflix sign-in\nAddress: ${address}\nNonce: ${nonce}`;
}

/** A magnet link's info hash (hex) and a clean copy of the link, or null. */
export function readMagnet(link, title) {
  if (typeof link !== 'string' || link.length > 4096 || !/^magnet:\?/i.test(link)) return null;
  let params;
  try {
    params = new URL(link).searchParams;
  } catch {
    return null;
  }
  const xt = params.getAll('xt').map((v) => /^urn:btih:([0-9a-f]{40}|[a-z2-7]{32})$/i.exec(v)?.[1]).find(Boolean);
  if (!xt) return null;
  const infoHash = xt.length === 40 ? xt.toLowerCase() : base32Hex(xt);
  const trackers = [...new Set(params.getAll('tr').filter((t) => TRACKER.test(t)))].slice(0, 8);
  const magnet = `magnet:?xt=urn:btih:${infoHash}&dn=${encodeURIComponent(title)}${trackers.map((t) => `&tr=${encodeURIComponent(t)}`).join('')}`;
  return { infoHash, magnet };
}

function base32Hex(value) {
  let bits = '';
  for (const ch of value.toUpperCase()) bits += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(ch).toString(2).padStart(5, '0');
  let hex = '';
  for (let i = 0; i + 4 <= bits.length; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  return hex.slice(0, 40);
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function signedBy(address, message, signature) {
  const key = decode58(address);
  const sig = decode58(signature);
  if (key?.length !== 32 || sig?.length !== 64) return false;
  try {
    const publicKey = await crypto.subtle.importKey('raw', key, { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'Ed25519' }, publicKey, sig, new TextEncoder().encode(message));
  } catch {
    return false;
  }
}

/**
 * The service over a store.
 * @param {object} opts
 * @param {{run: Function, many: Function}} opts.store
 * @param {() => number} [opts.now]
 * @param {string|null} [opts.adminToken] the moderator's token (may remove any post)
 */
export function createSocial({ store, now = Date.now, adminToken = null }) {
  const token = () => encode58(crypto.getRandomValues(new Uint8Array(24)));

  /** Counts one more of a member's actions of a kind; true when over its limit. */
  async function over(kind, who) {
    const [max, secs] = LIMITS[kind];
    const key = `rl:${kind}:${who}`;
    const n = await store.run('INCR', key);
    if (n === 1) await store.run('EXPIRE', key, secs);
    return n > max;
  }

  const userOf = (address, u) => ({
    address,
    name: u.name || `${address.slice(0, 4)}…${address.slice(-4)}`,
    bio: u.bio ?? '',
    createdAt: Number(u.createdAt ?? 0),
    posts: Number(u.posts ?? 0),
    followers: Number(u.followers ?? 0),
    following: Number(u.following ?? 0),
  });

  /** Posts by id, in the order given, as a reader sees them; removed and hidden ones left out. */
  async function posts(ids, viewer, { hidden = false } = {}) {
    if (ids.length === 0) return [];
    const rows = await store.many(ids.map((id) => ['HGETALL', `p:${id}`]));
    const originalIds = [...new Set(rows.map((r) => r.repostOf).filter(Boolean))].filter((id) => !ids.includes(id));
    const originals = await store.many(originalIds.map((id) => ['HGETALL', `p:${id}`]));
    const byId = new Map([...ids.map((id, i) => [id, rows[i]]), ...originalIds.map((id, i) => [id, originals[i]])]);
    const shown = [...byId.values()].filter((p) => p.id);
    const authors = [...new Set(shown.map((p) => p.author))];
    const targets = [...new Set(shown.map((p) => p.repostOf || p.id))];
    const [names, mine, reposted] = await Promise.all([
      store.many(authors.map((a) => ['HGET', `u:${a}`, 'name'])),
      store.many(targets.map((id) => ['HGET', `p:${id}:r`, viewer])),
      store.many(targets.map((id) => ['GET', `rp:${id}:${viewer}`])),
    ]);
    const nameOf = new Map(authors.map((a, i) => [a, names[i] || `${a.slice(0, 4)}…${a.slice(-4)}`]));
    const one = (p) => {
      const i = targets.indexOf(p.id);
      return {
        id: p.id,
        author: p.author,
        authorName: nameOf.get(p.author),
        title: p.title,
        note: p.note ?? '',
        magnet: p.magnet,
        infoHash: p.infoHash,
        createdAt: Number(p.createdAt),
        plays: Number(p.plays ?? 0),
        stars: Number(p.stars ?? 0),
        ratings: Number(p.ratings ?? 0),
        comments: Number(p.comments ?? 0),
        reposts: Number(p.reposts ?? 0),
        myRating: Number(mine[i] ?? 0),
        reposted: Boolean(reposted[i]),
        mine: p.author === viewer,
      };
    };
    const usable = (p) => p?.id && !p.deleted && (hidden || !p.hidden);
    const out = [];
    for (const id of ids) {
      const p = byId.get(id);
      if (!usable(p)) continue;
      if (!p.repostOf) out.push(one(p));
      else if (usable(byId.get(p.repostOf))) out.push({ ...one(byId.get(p.repostOf)), repost: { id: p.id, by: p.author, byName: nameOf.get(p.author), note: p.note ?? '', createdAt: Number(p.createdAt), mine: p.author === viewer } });
    }
    return out;
  }

  /** An original post that can still be acted on, or null. */
  async function original(id) {
    if (!/^[0-9a-z]{1,12}$/.test(id)) return null;
    const p = await store.run('HGETALL', `p:${id}`);
    return p.id && !p.deleted && !p.repostOf ? p : null;
  }

  async function nextId(kind) {
    return (await store.run('INCR', `seq:${kind}`)).toString(36);
  }

  async function removePost(p) {
    await store.many([
      ['HSET', `p:${p.id}`, 'deleted', '1'],
      ['ZREM', 'tl:latest', p.id],
      ['ZREM', 'top', p.id],
      ['ZREM', `tl:u:${p.author}`, p.id],
      ['HINCRBY', `u:${p.author}`, 'posts', -1],
      ...(p.repostOf ? [['DEL', `rp:${p.repostOf}:${p.author}`], ['HINCRBY', `p:${p.repostOf}`, 'reposts', -1]] : [['DEL', `ih:${p.infoHash}`]]),
    ]);
  }

  const routes = {
    async 'GET /me'({ me }) {
      return answer(200, { user: userOf(me, await store.run('HGETALL', `u:${me}`)) });
    },

    async 'PUT /me'({ me, body }) {
      const u = await store.run('HGETALL', `u:${me}`);
      const name = typeof body.name === 'string' ? body.name.trim() : u.name ?? '';
      if (name && !NAME.test(name)) return refuse(400, 'name', 'A name is 3 to 20 letters, digits or underscores.');
      if (name && name.toLowerCase() !== (u.name ?? '').toLowerCase()) {
        if (!(await store.run('SET', `name:${name.toLowerCase()}`, me, 'NX'))) return refuse(409, 'nameTaken', 'That name is taken.');
        if (u.name) await store.run('DEL', `name:${u.name.toLowerCase()}`);
      }
      await store.run('HSET', `u:${me}`, 'name', name, 'bio', text(body.bio ?? u.bio, 160));
      return routes['GET /me']({ me });
    },

    async 'GET /users/:id'({ me, id }) {
      if (!isAddress(id)) return refuse(404, 'unknown', 'No such member.');
      const u = await store.run('HGETALL', `u:${id}`);
      if (!u.createdAt) return refuse(404, 'unknown', 'No such member.');
      const [ids, following] = await Promise.all([store.run('ZREVRANGE', `tl:u:${id}`, 0, FEED_SIZE - 1), store.run('SISMEMBER', `fo:${me}`, id)]);
      return answer(200, { user: userOf(id, u), following: Boolean(following), mine: id === me, posts: await posts(ids, me) });
    },

    async 'POST /users/:id/follow'({ me, id }) {
      if (!isAddress(id) || id === me || !(await store.run('HGET', `u:${id}`, 'createdAt'))) return refuse(404, 'unknown', 'No such member.');
      if (await store.run('SADD', `fo:${me}`, id)) await store.many([['SADD', `fr:${id}`, me], ['HINCRBY', `u:${me}`, 'following', 1], ['HINCRBY', `u:${id}`, 'followers', 1]]);
      return answer(200, { following: true });
    },

    async 'DELETE /users/:id/follow'({ me, id }) {
      if (!isAddress(id)) return refuse(404, 'unknown', 'No such member.');
      if (await store.run('SREM', `fo:${me}`, id)) await store.many([['SREM', `fr:${id}`, me], ['HINCRBY', `u:${me}`, 'following', -1], ['HINCRBY', `u:${id}`, 'followers', -1]]);
      return answer(200, { following: false });
    },

    async 'POST /posts'({ me, body }) {
      const title = text(body.title, 150);
      if (title.length < 2) return refuse(400, 'title', 'Give the video a title.');
      if (UNLISTED.test(title) || UNLISTED.test(text(body.note, 500))) return refuse(400, 'unlisted', 'This community does not list adult videos.');
      const m = readMagnet(body.magnet, title);
      if (!m) return refuse(400, 'magnet', 'That is not a magnet link with a BitTorrent info hash.');
      if (await over('post', me)) return refuse(429, 'slowDown', 'That is enough posts for one day.');
      const id = await nextId('post');
      // A torrent is posted once; whoever comes after reposts it.
      if (!(await store.run('SET', `ih:${m.infoHash}`, id, 'NX'))) {
        return answer(409, { error: 'posted', message: 'That torrent is already posted. You can repost it.', id: await store.run('GET', `ih:${m.infoHash}`) });
      }
      const at = now();
      await store.many([
        ['HSET', `p:${id}`, 'id', id, 'author', me, 'title', title, 'note', text(body.note, 500), 'magnet', m.magnet, 'infoHash', m.infoHash, 'createdAt', at],
        ['ZADD', 'tl:latest', at, id],
        ['ZADD', `tl:u:${me}`, at, id],
        ['ZADD', 'top', at, id],
        // First in, first out: the hundred-and-first post pushes the oldest off the list.
        ['ZREMRANGEBYRANK', 'top', 0, -(TOP_SIZE + 1)],
        ['HINCRBY', `u:${me}`, 'posts', 1],
      ]);
      return answer(201, { post: (await posts([id], me))[0] });
    },

    async 'GET /posts/:id'({ me, id }) {
      const p = await original(id);
      if (!p) return refuse(404, 'unknown', 'No such post.');
      const ids = await store.run('ZREVRANGE', `p:${id}:c`, 0, COMMENTS_SHOWN - 1);
      const rows = (await store.many(ids.map((c) => ['HGETALL', `c:${c}`]))).filter((c) => c.id);
      const names = await store.many(rows.map((c) => ['HGET', `u:${c.author}`, 'name']));
      const comments = rows.map((c, i) => ({ id: c.id, author: c.author, authorName: names[i] || `${c.author.slice(0, 4)}…${c.author.slice(-4)}`, text: c.text, createdAt: Number(c.createdAt) })).reverse();
      return answer(200, { post: (await posts([id], me, { hidden: true }))[0], comments });
    },

    async 'DELETE /posts/:id'({ me, id, admin }) {
      const p = /^[0-9a-z]{1,12}$/.test(id) ? await store.run('HGETALL', `p:${id}`) : {};
      if (!p.id || p.deleted) return refuse(404, 'unknown', 'No such post.');
      if (p.author !== me && !admin) return refuse(403, 'notYours', 'Only its author can remove a post.');
      await removePost(p);
      return answer(200, { removed: true });
    },

    async 'POST /posts/:id/repost'({ me, id, body }) {
      const p = await original(id);
      if (!p || p.hidden) return refuse(404, 'unknown', 'No such post.');
      if (p.author === me) return refuse(400, 'own', 'That post is already yours.');
      if (await over('post', me)) return refuse(429, 'slowDown', 'That is enough posts for one day.');
      const rid = await nextId('post');
      if (!(await store.run('SET', `rp:${id}:${me}`, rid, 'NX'))) return refuse(409, 'reposted', 'You have reposted this already.');
      const at = now();
      await store.many([
        ['HSET', `p:${rid}`, 'id', rid, 'author', me, 'repostOf', id, 'note', text(body.note, 500), 'createdAt', at],
        ['ZADD', `tl:u:${me}`, at, rid],
        ['HINCRBY', `p:${id}`, 'reposts', 1],
        ['HINCRBY', `u:${me}`, 'posts', 1],
      ]);
      return answer(201, { post: (await posts([rid], me))[0] });
    },

    async 'POST /posts/:id/rate'({ me, id, body }) {
      const stars = Number(body.stars);
      if (!Number.isInteger(stars) || stars < 1 || stars > 5) return refuse(400, 'stars', 'A rating is 1 to 5 stars.');
      if (!(await original(id))) return refuse(404, 'unknown', 'No such post.');
      if (await over('action', me)) return refuse(429, 'slowDown', 'Slow down a little.');
      const before = Number((await store.run('HGET', `p:${id}:r`, me)) ?? 0);
      await store.many([['HSET', `p:${id}:r`, me, stars], ['HINCRBY', `p:${id}`, 'stars', stars - before], ...(before ? [] : [['HINCRBY', `p:${id}`, 'ratings', 1]])]);
      return answer(200, { post: (await posts([id], me, { hidden: true }))[0] });
    },

    async 'POST /posts/:id/comments'({ me, id, body }) {
      const said = text(body.text, 500);
      if (!said) return refuse(400, 'text', 'Write something first.');
      if (!(await original(id))) return refuse(404, 'unknown', 'No such post.');
      if (await over('comment', me)) return refuse(429, 'slowDown', 'Slow down a little.');
      const cid = await nextId('comment');
      const at = now();
      await store.many([['HSET', `c:${cid}`, 'id', cid, 'post', id, 'author', me, 'text', said, 'createdAt', at], ['ZADD', `p:${id}:c`, at, cid], ['HINCRBY', `p:${id}`, 'comments', 1]]);
      return routes['GET /posts/:id']({ me, id });
    },

    async 'POST /posts/:id/play'({ me, id }) {
      if (!(await original(id))) return refuse(404, 'unknown', 'No such post.');
      const today = day(now());
      // A member's play of a post counts once a day.
      if (await store.run('SET', `pl:${id}:${me}:${today}`, '1', 'NX', 'EX', 2 * 86400)) {
        await store.many([['HINCRBY', `p:${id}`, 'plays', 1], ['ZINCRBY', `watch:${today}`, 1, id], ['EXPIRE', `watch:${today}`, 3 * 86400]]);
      }
      return answer(200, { counted: true });
    },

    async 'POST /posts/:id/report'({ me, id }) {
      const p = await original(id);
      if (!p) return refuse(404, 'unknown', 'No such post.');
      await store.run('SADD', `p:${id}:rep`, me);
      if ((await store.run('SCARD', `p:${id}:rep`)) >= REPORTS_TO_HIDE && !p.hidden) {
        await store.many([['HSET', `p:${id}`, 'hidden', '1'], ['ZREM', 'tl:latest', id], ['ZREM', 'top', id]]);
      }
      return answer(200, { reported: true });
    },

    async 'GET /feed'({ me, query }) {
      const tab = query.get('tab') ?? 'foryou';
      if (tab === 'latest') return answer(200, { tab, posts: await posts(await store.run('ZREVRANGE', 'tl:latest', 0, FEED_SIZE - 1), me) });
      const following = await store.run('SMEMBERS', `fo:${me}`);
      if (tab === 'following') {
        const lists = await store.many(following.slice(0, 200).map((a) => ['ZREVRANGE', `tl:u:${a}`, 0, 9]));
        const list = await posts([...new Set(lists.flat())], me);
        return answer(200, { tab, posts: list.sort((a, b) => (b.repost?.createdAt ?? b.createdAt) - (a.repost?.createdAt ?? a.createdAt)).slice(0, FEED_SIZE) });
      }
      const candidates = await posts(await store.run('ZREVRANGE', 'tl:latest', 0, CANDIDATES - 1), me);
      return answer(200, { tab: 'foryou', posts: rank(candidates, { now: now(), following: new Set(following) }).slice(0, FEED_SIZE) });
    },

    async 'GET /top'({ me }) {
      return answer(200, { posts: await posts(await store.run('ZREVRANGE', 'top', 0, TOP_SIZE - 1), me) });
    },

    async 'GET /watching'({ me }) {
      const [today, yesterday, top] = await store.many([
        ['ZREVRANGE', `watch:${day(now())}`, 0, WATCHING_SIZE - 1],
        ['ZREVRANGE', `watch:${day(now() - 86400_000)}`, 0, WATCHING_SIZE - 1],
        ['ZREVRANGE', 'top', 0, WATCHING_SIZE - 1],
      ]);
      // What was played, today's first; while that is short, the newest posts fill the row.
      const played = [...new Set([...today, ...yesterday])];
      const ids = [...new Set([...played, ...top])].slice(0, WATCHING_SIZE);
      return answer(200, { posts: (await posts(ids, me)).map((p) => ({ ...p, watched: played.includes(p.id) })) });
    },
  };

  /**
   * Answers one request.
   * @param {{method: string, path: string, query?: URLSearchParams, body?: any, token?: string|null}} req
   *   `path` is what follows /v1/social
   * @returns {Promise<{status: number, body: object}>}
   */
  return async function handle({ method, path, query = new URLSearchParams(), body = null, token: bearer = null }) {
    body = body && typeof body === 'object' ? body : {};

    if (method === 'GET' && path === '/challenge') {
      const address = query.get('address');
      if (!isAddress(address)) return refuse(400, 'address', 'That is not a Solana address.');
      if (await over('challenge', address)) return refuse(429, 'slowDown', 'Too many sign-in attempts. Try again later.');
      const nonce = token();
      await store.run('SET', `ch:${address}`, nonce, 'EX', CHALLENGE_SECS);
      return answer(200, { message: challengeText(address, nonce) });
    }

    if (method === 'POST' && path === '/session') {
      const { address, signature } = body;
      const nonce = isAddress(address) ? await store.run('GET', `ch:${address}`) : null;
      if (!nonce || !(await signedBy(address, challengeText(address, nonce), signature))) return refuse(401, 'signature', 'The sign-in was not signed by that wallet.');
      const session = token();
      await store.many([['DEL', `ch:${address}`], ['SET', `sess:${await sha256Hex(session)}`, address, 'EX', SESSION_SECS]]);
      if (!(await store.run('HGET', `u:${address}`, 'createdAt'))) await store.run('HSET', `u:${address}`, 'createdAt', now());
      return answer(200, { token: session, user: userOf(address, await store.run('HGETALL', `u:${address}`)) });
    }

    const me = bearer ? await store.run('GET', `sess:${await sha256Hex(bearer)}`) : null;
    const admin = Boolean(adminToken) && bearer === adminToken;
    if (!me && !admin) return refuse(401, 'signIn', 'Sign in to Torflix to see the community.');

    if (method === 'DELETE' && path === '/session') {
      await store.run('DEL', `sess:${await sha256Hex(bearer)}`);
      return answer(200, { signedOut: true });
    }

    const parts = path.split('/').filter(Boolean);
    const pattern = parts.length >= 2 && (parts[0] === 'users' || parts[0] === 'posts') ? `/${parts[0]}/:id${parts.length > 2 ? `/${parts.slice(2).join('/')}` : ''}` : path;
    const route = Object.hasOwn(routes, `${method} ${pattern}`) ? routes[`${method} ${pattern}`] : null;
    if (!route) return refuse(404, 'unknownPath', 'No such address.');
    return route({ me: me ?? '', admin, id: parts[1] ?? '', query, body });
  };
}
