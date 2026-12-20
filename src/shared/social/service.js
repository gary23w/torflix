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
//   DELETE /posts/<id>              its author's (or a moderator's)
//   POST   /posts/<id>/repost | rate { stars } | comments { text } | play
//   POST   /posts/<id>/like         DELETE the same; also /comments/<id>/like, /reviews/<id>/like
//   DELETE /comments/<id>           DELETE /reviews/<id>: their author's (or a moderator's)
//   POST   /posts|comments|reviews/<id>/report { reason, text }
//   GET    /torrents/<info hash>    the post of a torrent, with its comments, or none
//   GET    /title?key=              members' reviews of a film or series
//   PUT    /title/review            { key, name, stars, text }: one review a member a title
//   GET    /feed?tab=foryou|following|latest
//   GET    /top                     the top 100: places a moderator gave first (later: places
//                                   paid for), then the newest posts, first in first out
//   GET    /watching                what members played today and yesterday
//   GET    /places                  what a place in the top list costs: nothing is sold yet
//
// Nothing is kept for good. The database is small, so everything rotates: the newest
// POSTS_KEPT posts (reposts included) are kept and the oldest is deleted, with its comments,
// ratings and likes, when one more arrives; a post holds its newest COMMENTS_KEPT comments, a
// title its newest REVIEWS_KEPT reviews; and every key expires by itself KEEP_SECS after it
// was last written to (an account, ACCOUNT_SECS after its last sign-in). Removing something
// deletes it. The limits are the constants below.
//
// Moderation. A report removes nothing, however many there are: it puts the post, comment or
// review in a queue that moderators read, and a moderator keeps it or removes it. Moderators
// are members the owners name; owners are the addresses in the service's configuration.
//
//   GET    /mod/queue               what was reported, most reported first
//   POST   /mod/resolve             { kind, id, action: keep | remove }
//   POST   /mod/ban                 { address, reason, removePosts }   POST /mod/unban { address }
//   POST   /mod/feature             { id, days }: a place at the head of the top list
//   GET    /mod/moderators          POST { address, on } (owners only)
//   GET    /mod/log                 what moderators did
//
// What is kept (Redis keys):  u:<address> profile · name:<name> -> address · sess:<hash> ->
// address · p:<id> post · p:<id>:r ratings by member · p:<id>:c its comments · c:<id> comment ·
// ih:<info hash> -> post · tl:latest, tl:u:<address>, top, watch:<day> ordered lists ·
// fo:<address> follows · fr:<address> followers · <thing>:l who liked it · t:<key> a title's
// reviews · r:<id> review · rep:<kind>:<id> its reports · mod:queue, mod:log · mods · ban:<address>
// · featured.

import { decode58, encode58, isAddress } from './base58.js';
import { BLOCKLIST_MAX, PASS_SECS, blocklistText, passText, sha256Hex as sha256 } from './pass.js';
import { rank } from './rank.js';

const CHALLENGE_SECS = 300;
const SESSION_SECS = 30 * 86400;
const TOP_SIZE = 100;
const FEED_SIZE = 50;
const CANDIDATES = 200;
const COMMENTS_SHOWN = 100;
const WATCHING_SIZE = 24;
const QUEUE_SHOWN = 50;

// ----- how much is kept, and for how long (raise these when the database can hold more) -----
/** Posts and reposts kept, newest first; one more deletes the oldest. */
export const POSTS_KEPT = 2000;
/** Comments kept on one post. */
export const COMMENTS_KEPT = 200;
/** Reviews kept of one title (all of them are read to show the title, so keep this small). */
export const REVIEWS_KEPT = 100;
/** Posts and reposts listed on one profile; reviews listed on one profile. */
export const PROFILE_KEPT = 200;
/** Reported things waiting, and lines of the moderators' log. */
export const QUEUE_KEPT = 500;
export const LOG_KEPT = 500;
/** A post, comment or review lapses this long after it was last written to. */
export const KEEP_SECS = 90 * 86400;
/** An account (profile, name, follows) lapses this long after its last sign-in. */
export const ACCOUNT_SECS = 180 * 86400;
/** New accounts a day, over the whole community: an address costs nothing to make. */
export const NEW_ACCOUNTS_A_DAY = 500;
const REVIEWS_SHOWN = REVIEWS_KEPT;
/** A bridge is listed this long after it last said where it listens, and so many are kept and given. */
const BRIDGE_SECS = 25 * 60;
const BRIDGES_KEPT = 500;
const BRIDGES_GIVEN = 6;
const IP = /^(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-f:]{2,39})$/i;
const LIMITS = { bridge: [30, 3600], pass: [48, 86400], challenge: [20, 600], post: [10, 86400], comment: [60, 3600], action: [600, 3600], review: [30, 86400], report: [30, 86400] };
/** Why a member reports something. */
export const REASONS = ['spam', 'wrong', 'harmful', 'abuse', 'other'];
/** What can be liked, reported and removed, and where each is kept. */
const KINDS = { post: 'p', comment: 'c', review: 'r' };
/** A film or series, as src/shared/release.js keys its title. */
const TITLE_KEY = /^[\p{L}\p{N}]{1,80}$/u;
const ID = /^[0-9a-z]{1,12}$/;
const NAME = /^[A-Za-z0-9_]{3,20}$/;
const TRACKER = /^(udp|https?|wss?):\/\/[^\s"<>]{4,200}$/i;
/** Titles this community does not list. */
const UNLISTED = /\b(xxx|porn|porno|hentai|onlyfans|brazzers|jav)\b/i;

const text = (v, max) => (typeof v === 'string' ? v.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max) : '');
const answer = (status, body) => ({ status, body });
const refuse = (status, error, message) => answer(status, { error, message });
const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const COLLECTIONS = ['users', 'posts', 'comments', 'reviews', 'torrents'];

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
  // Web seeds (the file over HTTPS) let a browser start a torrent no WebRTC peer has.
  const seeds = [...new Set(params.getAll('ws').filter((t) => /^https:\/\//i.test(t) && TRACKER.test(t)))].slice(0, 2);
  const magnet = `magnet:?xt=urn:btih:${infoHash}&dn=${encodeURIComponent(title)}${trackers.map((t) => `&tr=${encodeURIComponent(t)}`).join('')}${seeds.map((t) => `&ws=${encodeURIComponent(t)}`).join('')}`;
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
 * @param {string|null} [opts.adminToken] a token that acts as an owner, for tools
 * @param {string[]} [opts.owners] the addresses of the members who run the community
 * @param {{posts?: number, comments?: number, reviews?: number}} [opts.keep] other limits than
 *   POSTS_KEPT, COMMENTS_KEPT and REVIEWS_KEPT (tests use small ones)
 * @param {{key: string, sign: (message: string) => Promise<string>}|null} [opts.signer] the
 *   service's signing key (pass.js): with it, members get passes that Torflix bridges accept,
 *   and the blocklist is signed
 */
export function createSocial({ store, now = Date.now, adminToken = null, owners = [], keep = {}, signer = null }) {
  /** The signed blocklist, worked out at most every five minutes. */
  let blocklist = { at: -Infinity, body: null };
  const kept = { posts: POSTS_KEPT, comments: COMMENTS_KEPT, reviews: REVIEWS_KEPT, ...keep };
  const token = () => encode58(crypto.getRandomValues(new Uint8Array(24)));
  const short = (address) => `${address.slice(0, 4)}…${address.slice(-4)}`;

  /** owner, moderator or member. */
  async function roleOf(address) {
    if (owners.includes(address)) return 'owner';
    return (await store.run('SISMEMBER', 'mods', address)) ? 'moderator' : 'member';
  }

  /** Writes one line of what a moderator did. */
  async function log(by, action, what, note = '') {
    await store.many([
      ['ZADD', 'mod:log', now(), JSON.stringify({ at: now(), by, action, what, note })],
      ['ZREMRANGEBYRANK', 'mod:log', 0, -(LOG_KEPT + 1)],
      ['EXPIRE', 'mod:log', ACCOUNT_SECS],
    ]);
  }

  /** Counts one more of a member's actions of a kind; true when over its limit. */
  async function over(kind, who) {
    const [max, secs] = LIMITS[kind];
    const key = `rl:${kind}:${who}`;
    const n = await store.run('INCR', key);
    if (n === 1) await store.run('EXPIRE', key, secs);
    return n > max;
  }

  /** A member as others see them. The counts are read from the lists: no counter can drift. */
  async function userOf(address, known = null) {
    const [u, posts, followers, following] = await store.many([['HGETALL', `u:${address}`], ['ZCARD', `tl:u:${address}`], ['SCARD', `fr:${address}`], ['SCARD', `fo:${address}`]]);
    const row = known ?? u;
    return { address, name: row.name || short(address), bio: row.bio ?? '', createdAt: Number(row.createdAt ?? 0), posts: Number(posts), followers: Number(followers), following: Number(following) };
  }

  /** Puts off the day a post and what hangs on it lapse: it was written to. */
  async function touch(id) {
    const infoHash = await store.run('HGET', `p:${id}`, 'infoHash');
    await store.many([...[`p:${id}`, `p:${id}:r`, `p:${id}:c`, `p:${id}:l`, `p:${id}:rp`].map((k) => ['EXPIRE', k, KEEP_SECS]), ...(infoHash ? [['EXPIRE', `ih:${infoHash}`, KEEP_SECS]] : [])]);
  }

  /** Deletes the posts that fell off the end of what is kept. */
  async function rotate() {
    for (const id of await store.run('ZRANGE', 'all', 0, -(kept.posts + 1))) {
      const p = await store.run('HGETALL', `p:${id}`);
      if (p.id) await removePost(p);
      else await store.run('ZREM', 'all', id);
    }
    await store.run('ZREMRANGEBYRANK', 'tl:latest', 0, -(kept.posts + 1));
  }

  /** Posts by id, in the order given, as a reader sees them; removed ones left out. */
  async function posts(ids, viewer) {
    if (ids.length === 0) return [];
    const rows = await store.many(ids.map((id) => ['HGETALL', `p:${id}`]));
    const originalIds = [...new Set(rows.map((r) => r.repostOf).filter(Boolean))].filter((id) => !ids.includes(id));
    const originals = await store.many(originalIds.map((id) => ['HGETALL', `p:${id}`]));
    const byId = new Map([...ids.map((id, i) => [id, rows[i]]), ...originalIds.map((id, i) => [id, originals[i]])]);
    const shown = [...byId.values()].filter((p) => p.id);
    const authors = [...new Set(shown.map((p) => p.author))];
    const targets = [...new Set(shown.map((p) => p.repostOf || p.id))];
    const [names, mine, reposted, liked] = await Promise.all([
      store.many(authors.map((a) => ['HGET', `u:${a}`, 'name'])),
      store.many(targets.map((id) => ['HGET', `p:${id}:r`, viewer])),
      store.many(targets.map((id) => ['HGET', `p:${id}:rp`, viewer])),
      store.many(targets.map((id) => ['SISMEMBER', `p:${id}:l`, viewer])),
    ]);
    const nameOf = new Map(authors.map((a, i) => [a, names[i] || short(a)]));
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
        likes: Math.max(0, Number(p.likes ?? 0)),
        liked: Boolean(liked[i]),
        myRating: Number(mine[i] ?? 0),
        reposted: Boolean(reposted[i]),
        mine: p.author === viewer,
        featured: Number(p.featuredUntil ?? 0) > now(),
      };
    };
    const usable = (p) => p?.id && !p.deleted;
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
    if (!ID.test(id)) return null;
    const p = await store.run('HGETALL', `p:${id}`);
    return p.id && !p.deleted && !p.repostOf ? p : null;
  }

  /** A post's comments as a reader sees them, oldest first. */
  async function commentsOf(id, viewer) {
    const ids = await store.run('ZREVRANGE', `p:${id}:c`, 0, COMMENTS_SHOWN - 1);
    const rows = (await store.many(ids.map((c) => ['HGETALL', `c:${c}`]))).filter((c) => c.id && !c.deleted);
    const [names, liked] = await Promise.all([store.many(rows.map((c) => ['HGET', `u:${c.author}`, 'name'])), store.many(rows.map((c) => ['SISMEMBER', `c:${c.id}:l`, viewer]))]);
    return rows.map((c, i) => ({ id: c.id, author: c.author, authorName: names[i] || short(c.author), text: c.text, createdAt: Number(c.createdAt), likes: Math.max(0, Number(c.likes ?? 0)), liked: Boolean(liked[i]), mine: c.author === viewer })).reverse();
  }

  /** Reviews by id as a reader sees them. */
  async function reviews(ids, viewer) {
    const rows = (await store.many(ids.map((r) => ['HGETALL', `r:${r}`]))).filter((r) => r.id && !r.deleted);
    const [names, liked] = await Promise.all([store.many(rows.map((r) => ['HGET', `u:${r.author}`, 'name'])), store.many(rows.map((r) => ['SISMEMBER', `r:${r.id}:l`, viewer]))]);
    return rows.map((r, i) => ({ id: r.id, key: r.key, name: r.name, author: r.author, authorName: names[i] || short(r.author), stars: Number(r.stars), text: r.text ?? '', createdAt: Number(r.createdAt), likes: Math.max(0, Number(r.likes ?? 0)), liked: Boolean(liked[i]), mine: r.author === viewer }));
  }

  /** A post, comment or review that is still there, or null. */
  async function thing(kind, id) {
    if (!Object.hasOwn(KINDS, kind) || !ID.test(id)) return null;
    const row = await store.run('HGETALL', `${KINDS[kind]}:${id}`);
    return row.id && !row.deleted ? row : null;
  }

  async function like(kind, id, me, on) {
    const row = await thing(kind, id);
    if (!row || row.repostOf) return refuse(404, 'unknown', 'That is no longer there.');
    if (await over('action', me)) return refuse(429, 'slowDown', 'Slow down a little.');
    const key = `${KINDS[kind]}:${id}`;
    const changed = await store.run(on ? 'SADD' : 'SREM', `${key}:l`, me);
    if (kind === 'post') await touch(id);
    else await store.run('EXPIRE', `${key}:l`, KEEP_SECS);
    const likes = changed ? await store.run('HINCRBY', key, 'likes', on ? 1 : -1) : Number(row.likes ?? 0);
    return answer(200, { liked: on, likes: Math.max(0, Number(likes)) });
  }

  /** A report goes to the moderators' queue. It hides nothing: only a moderator removes. */
  async function report(kind, id, me, body) {
    const row = await thing(kind, id);
    if (!row || row.repostOf) return refuse(404, 'unknown', 'That is no longer there.');
    if (await over('report', me)) return refuse(429, 'slowDown', 'That is enough reports for one day.');
    const reason = REASONS.includes(body.reason) ? body.reason : 'other';
    const key = `rep:${kind}:${id}`;
    const first = (await store.run('HGET', key, me)) === null;
    await store.run('HSET', key, me, JSON.stringify({ reason, text: text(body.text, 200), at: now() }));
    if (first) await store.run('ZINCRBY', 'mod:queue', 1, `${kind}:${id}`);
    // A full queue drops what was reported least.
    await store.many([['EXPIRE', key, KEEP_SECS], ['ZREMRANGEBYRANK', 'mod:queue', 0, -(QUEUE_KEPT + 1)], ['EXPIRE', 'mod:queue', KEEP_SECS]]);
    return answer(200, { reported: true });
  }

  /** Deletes a comment, with its likes and reports. */
  async function removeComment(c) {
    const post = await store.run('HGET', `p:${c.post}`, 'id');
    await store.many([['DEL', `c:${c.id}`, `c:${c.id}:l`, `rep:comment:${c.id}`], ['ZREM', `p:${c.post}:c`, c.id], ['ZREM', 'mod:queue', `comment:${c.id}`], ...(post ? [['HINCRBY', `p:${c.post}`, 'comments', -1]] : [])]);
  }

  /** Deletes a review, with its likes and reports. */
  async function removeReview(r) {
    await store.many([['DEL', `r:${r.id}`, `r:${r.id}:l`, `rep:review:${r.id}`], ['ZREM', `t:${r.key}:r`, r.id], ['ZREM', `rv:u:${r.author}`, r.id], ['ZREM', 'mod:queue', `review:${r.id}`], ['HDEL', `t:${r.key}:by`, r.author]]);
  }

  /** Takes a reported thing out of the queue. */
  async function settle(kind, id) {
    await store.many([['ZREM', 'mod:queue', `${kind}:${id}`], ['DEL', `rep:${kind}:${id}`]]);
  }

  /**
   * Gives a post a place at the head of the top list until `until`. A moderator does this
   * today; a paid place will call the same thing once its payment is seen (source 'paid').
   */
  async function place(id, until, source) {
    if (until > now()) await store.many([['HSET', `p:${id}`, 'featuredUntil', until, 'featuredBy', source], ['ZADD', 'featured', until, id]]);
    else await store.many([['HSET', `p:${id}`, 'featuredUntil', 0], ['ZREM', 'featured', id]]);
  }

  async function nextId(kind) {
    return (await store.run('INCR', `seq:${kind}`)).toString(36);
  }

  /**
   * Deletes a post and everything that hangs on it: its comments, ratings, likes, reports and
   * the reposts of it. (A repost: only itself.) Removal by its author or a moderator and
   * rotation both end here, so nothing of a post that is gone stays in the database.
   */
  async function removePost(p) {
    if (p.repostOf) {
      const there = await store.run('HGET', `p:${p.repostOf}`, 'id');
      await store.many([['DEL', `p:${p.id}`], ['ZREM', 'all', p.id], ['ZREM', `tl:u:${p.author}`, p.id], ['HDEL', `p:${p.repostOf}:rp`, p.author], ...(there ? [['HINCRBY', `p:${p.repostOf}`, 'reposts', -1]] : [])]);
      return;
    }
    const [commentIds, reposts, held] = await store.many([['ZRANGE', `p:${p.id}:c`, 0, -1], ['HGETALL', `p:${p.id}:rp`], ['GET', `ih:${p.infoHash}`]]);
    await store.many([
      ['DEL', `p:${p.id}`, `p:${p.id}:r`, `p:${p.id}:c`, `p:${p.id}:l`, `p:${p.id}:rp`, `rep:post:${p.id}`, ...commentIds.flatMap((c) => [`c:${c}`, `c:${c}:l`, `rep:comment:${c}`]), ...Object.values(reposts).map((rid) => `p:${rid}`), ...(held === p.id ? [`ih:${p.infoHash}`] : [])],
      ...['all', 'tl:latest', 'top', 'featured', `tl:u:${p.author}`].map((list) => ['ZREM', list, p.id]),
      ['ZREM', 'mod:queue', `post:${p.id}`],
      ...Object.entries(reposts).flatMap(([author, rid]) => [['ZREM', 'all', rid], ['ZREM', `tl:u:${author}`, rid]]),
    ]);
  }

  const routes = {
    async 'GET /me'({ me, role, banned }) {
      return answer(200, { user: { ...(await userOf(me)), role, banned } });
    },

    /**
     * A member's pass for Torflix bridges: this service's word, for a day, that the address
     * is a member in good standing and that `key` (made in the app) speaks for it. A banned
     * member gets none: writing is refused before this is reached.
     */
    /** A few bridges a tab can reach over QUIC, of those that said so lately. */
    async 'GET /bridges'({ me }) {
      if (!me) return refuse(400, 'account', 'Bridges are for members.');
      const ids = (await store.run('ZREVRANGE', 'bridges', 0, 99)) ?? [];
      for (let i = ids.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [ids[i], ids[j]] = [ids[j], ids[i]];
      }
      const picked = ids.slice(0, BRIDGES_GIVEN);
      const found = picked.length ? await store.many(picked.map((id) => ['GET', `bridge:${id}`])) : [];
      const gone = picked.filter((_, i) => found[i] === null || found[i] === undefined);
      if (gone.length) await store.run('ZREM', 'bridges', ...gone);
      const bridges = found.filter(Boolean).map((text) => JSON.parse(text)).filter((b) => b.expires > now());
      return answer(200, { bridges });
    },

    async 'POST /pass'({ me, body }) {
      if (!signer) return refuse(404, 'noSigner', 'This service signs no passes.');
      if (!me) return refuse(400, 'account', 'A pass is for a member.');
      if (decode58(String(body.key ?? ''))?.length !== 32) return refuse(400, 'key', 'A pass needs the key it is for.');
      if (await over('pass', me)) return refuse(429, 'slowDown', 'Too many passes today. Try again tomorrow.');
      const pass = { address: me, key: body.key, expires: now() + PASS_SECS * 1000 };
      return answer(200, { pass: { ...pass, signature: await signer.sign(passText(pass)) } });
    },

    async 'PUT /me'({ me, body }) {
      const u = await store.run('HGETALL', `u:${me}`);
      const name = typeof body.name === 'string' ? body.name.trim() : u.name ?? '';
      if (name && !NAME.test(name)) return refuse(400, 'name', 'A name is 3 to 20 letters, digits or underscores.');
      if (name && name.toLowerCase() !== (u.name ?? '').toLowerCase()) {
        if (!(await store.run('SET', `name:${name.toLowerCase()}`, me, 'NX', 'EX', ACCOUNT_SECS))) return refuse(409, 'nameTaken', 'That name is taken.');
        if (u.name) await store.run('DEL', `name:${u.name.toLowerCase()}`);
      }
      await store.run('HSET', `u:${me}`, 'name', name, 'bio', text(body.bio ?? u.bio, 160));
      return routes['GET /me']({ me, role: await roleOf(me), banned: false });
    },

    async 'GET /users/:id'({ me, id }) {
      if (!isAddress(id)) return refuse(404, 'unknown', 'No such member.');
      const u = await store.run('HGETALL', `u:${id}`);
      if (!u.createdAt) return refuse(404, 'unknown', 'No such member.');
      const [ids, following, reviewIds, role, banned] = await Promise.all([
        store.run('ZREVRANGE', `tl:u:${id}`, 0, FEED_SIZE - 1),
        store.run('SISMEMBER', `fo:${me}`, id),
        store.run('ZREVRANGE', `rv:u:${id}`, 0, 19),
        roleOf(id),
        store.run('GET', `ban:${id}`),
      ]);
      return answer(200, { user: { ...(await userOf(id, u)), role, banned: banned !== null }, following: Boolean(following), mine: id === me, posts: await posts(ids, me), reviews: await reviews(reviewIds, me) });
    },

    async 'POST /users/:id/follow'({ me, id }) {
      if (!isAddress(id) || id === me || !(await store.run('HGET', `u:${id}`, 'createdAt'))) return refuse(404, 'unknown', 'No such member.');
      await store.many([['SADD', `fo:${me}`, id], ['SADD', `fr:${id}`, me], ['EXPIRE', `fo:${me}`, ACCOUNT_SECS], ['EXPIRE', `fr:${id}`, ACCOUNT_SECS]]);
      return answer(200, { following: true });
    },

    async 'DELETE /users/:id/follow'({ me, id }) {
      if (!isAddress(id)) return refuse(404, 'unknown', 'No such member.');
      await store.many([['SREM', `fo:${me}`, id], ['SREM', `fr:${id}`, me]]);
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
      if (!(await store.run('SET', `ih:${m.infoHash}`, id, 'NX', 'EX', KEEP_SECS))) {
        const held = await store.run('GET', `ih:${m.infoHash}`);
        if (held && (await original(held))) return answer(409, { error: 'posted', message: 'That torrent is already posted. You can repost it.', id: held });
        // The post that had this torrent has rotated out.
        await store.run('SET', `ih:${m.infoHash}`, id, 'EX', KEEP_SECS);
      }
      const at = now();
      await store.many([
        ['HSET', `p:${id}`, 'id', id, 'author', me, 'title', title, 'note', text(body.note, 500), 'magnet', m.magnet, 'infoHash', m.infoHash, 'createdAt', at],
        ['ZADD', 'tl:latest', at, id],
        ['ZADD', `tl:u:${me}`, at, id],
        ['ZADD', 'top', at, id],
        // First in, first out: the hundred-and-first post pushes the oldest off the list.
        ['ZREMRANGEBYRANK', 'top', 0, -(TOP_SIZE + 1)],
        ['ZADD', 'all', at, id],
        ['EXPIRE', `p:${id}`, KEEP_SECS],
        ['ZREMRANGEBYRANK', `tl:u:${me}`, 0, -(PROFILE_KEPT + 1)],
        ['EXPIRE', `tl:u:${me}`, ACCOUNT_SECS],
      ]);
      await rotate();
      return answer(201, { post: (await posts([id], me))[0] });
    },

    async 'GET /posts/:id'({ me, id }) {
      const p = await original(id);
      if (!p) return refuse(404, 'unknown', 'No such post.');
      return answer(200, { post: (await posts([id], me))[0], comments: await commentsOf(id, me) });
    },

    async 'GET /torrents/:id'({ me, id }) {
      if (!/^[0-9a-f]{40}$/.test(id)) return refuse(400, 'infoHash', 'That is not an info hash.');
      const pid = await store.run('GET', `ih:${id}`);
      const p = pid ? await original(pid) : null;
      if (!p) return answer(200, { post: null, comments: [] });
      return routes['GET /posts/:id']({ me, id: pid });
    },

    async 'DELETE /posts/:id'({ me, id, role }) {
      const p = await thing('post', id);
      if (!p) return refuse(404, 'unknown', 'No such post.');
      if (p.author !== me && role === 'member') return refuse(403, 'notYours', 'Only its author can remove a post.');
      await removePost(p);
      if (p.author !== me) await Promise.all([log(me, 'remove', `post:${id}`, p.title ?? ''), settle('post', id)]);
      return answer(200, { removed: true });
    },

    'POST /posts/:id/like': ({ me, id }) => like('post', id, me, true),
    'DELETE /posts/:id/like': ({ me, id }) => like('post', id, me, false),
    'POST /comments/:id/like': ({ me, id }) => like('comment', id, me, true),
    'DELETE /comments/:id/like': ({ me, id }) => like('comment', id, me, false),
    'POST /reviews/:id/like': ({ me, id }) => like('review', id, me, true),
    'DELETE /reviews/:id/like': ({ me, id }) => like('review', id, me, false),
    'POST /posts/:id/report': ({ me, id, body }) => report('post', id, me, body),
    'POST /comments/:id/report': ({ me, id, body }) => report('comment', id, me, body),
    'POST /reviews/:id/report': ({ me, id, body }) => report('review', id, me, body),

    async 'DELETE /comments/:id'({ me, id, role }) {
      const c = await thing('comment', id);
      if (!c) return refuse(404, 'unknown', 'No such comment.');
      if (c.author !== me && role === 'member') return refuse(403, 'notYours', 'Only its author can remove a comment.');
      await removeComment(c);
      if (c.author !== me) await Promise.all([log(me, 'remove', `comment:${id}`, c.text), settle('comment', id)]);
      return answer(200, { removed: true });
    },

    async 'DELETE /reviews/:id'({ me, id, role }) {
      const r = await thing('review', id);
      if (!r) return refuse(404, 'unknown', 'No such review.');
      if (r.author !== me && role === 'member') return refuse(403, 'notYours', 'Only its author can remove a review.');
      await removeReview(r);
      if (r.author !== me) await Promise.all([log(me, 'remove', `review:${id}`, r.text ?? ''), settle('review', id)]);
      return answer(200, { removed: true });
    },

    async 'GET /title'({ me, query }) {
      const key = query.get('key') ?? '';
      if (!TITLE_KEY.test(key)) return refuse(400, 'title', 'That is not a title.');
      const [t, ids, mine] = await store.many([['HGETALL', `t:${key}`], ['ZREVRANGE', `t:${key}:r`, 0, REVIEWS_SHOWN - 1], ['HGET', `t:${key}:by`, me]]);
      const list = await reviews(ids, me);
      // The reviews members found useful first, then the newest.
      list.sort((a, b) => b.likes - a.likes || b.createdAt - a.createdAt);
      return answer(200, {
        // Counted from the reviews that are kept, so a review that lapsed stops counting.
        title: { key, name: t.name ?? '', stars: list.reduce((sum, r) => sum + r.stars, 0), ratings: list.length },
        mine: mine ? ((await reviews([mine], me))[0] ?? null) : null,
        reviews: list.filter((r) => r.text),
      });
    },

    async 'PUT /title/review'({ me, body }) {
      const key = typeof body.key === 'string' ? body.key : '';
      const stars = Number(body.stars);
      if (!TITLE_KEY.test(key)) return refuse(400, 'title', 'That is not a title.');
      if (!Number.isInteger(stars) || stars < 1 || stars > 5) return refuse(400, 'stars', 'A review has 1 to 5 stars.');
      const said = text(body.text, 2000);
      if (UNLISTED.test(said)) return refuse(400, 'unlisted', 'This community does not list adult videos.');
      if (await over('review', me)) return refuse(429, 'slowDown', 'That is enough reviews for one day.');
      const name = text(body.name, 150) || key;
      const at = now();
      const had = await store.run('HGET', `t:${key}:by`, me);
      const before = had ? await thing('review', had) : null;
      if (before) {
        await store.run('HSET', `r:${before.id}`, 'stars', stars, 'text', said, 'editedAt', at);
      } else {
        const rid = await nextId('review');
        await store.many([
          ['HSET', `r:${rid}`, 'id', rid, 'key', key, 'name', name, 'author', me, 'stars', stars, 'text', said, 'createdAt', at],
          ['HSET', `t:${key}:by`, me, rid],
          ['HSET', `t:${key}`, 'name', name],
          ['ZADD', `t:${key}:r`, at, rid],
          ['ZADD', `rv:u:${me}`, at, rid],
          ['ZREMRANGEBYRANK', `rv:u:${me}`, 0, -(PROFILE_KEPT + 1)],
          ['EXPIRE', `rv:u:${me}`, ACCOUNT_SECS],
        ]);
        // One more than a title holds: its oldest review goes.
        for (const old of await store.run('ZRANGE', `t:${key}:r`, 0, -(kept.reviews + 1))) {
          const r = await store.run('HGETALL', `r:${old}`);
          await (r.id ? removeReview(r) : store.run('ZREM', `t:${key}:r`, old));
        }
      }
      await store.many([`r:${before?.id ?? (await store.run('HGET', `t:${key}:by`, me))}`, `t:${key}`, `t:${key}:r`, `t:${key}:by`].map((k) => ['EXPIRE', k, KEEP_SECS]));
      return routes['GET /title']({ me, query: new URLSearchParams({ key }) });
    },

    async 'GET /places'() {
      // Nothing is sold yet. When places are, this says the price and where to pay, and a
      // payment seen on the chain calls place(id, until, 'paid').
      return answer(200, { paid: false, size: TOP_SIZE, offers: [] });
    },

    async 'GET /mod/queue'({ me }) {
      const keys = await store.run('ZREVRANGE', 'mod:queue', 0, QUEUE_SHOWN - 1);
      const items = [];
      for (const entry of keys) {
        const [kind, id] = entry.split(':');
        const row = await thing(kind, id);
        if (!row) {
          await settle(kind, id);
          continue;
        }
        const reports = Object.values(await store.run('HGETALL', `rep:${kind}:${id}`)).map((r) => JSON.parse(r));
        const reasons = {};
        for (const r of reports) reasons[r.reason] = (reasons[r.reason] ?? 0) + 1;
        const item = kind === 'post' ? (await posts([id], me))[0] : kind === 'comment' ? { id, author: row.author, authorName: (await store.run('HGET', `u:${row.author}`, 'name')) || short(row.author), text: row.text, createdAt: Number(row.createdAt), post: row.post } : (await reviews([id], me))[0];
        if (item) items.push({ kind, id, reports: reports.length, reasons, notes: reports.map((r) => r.text).filter(Boolean).slice(0, 5), item });
      }
      return answer(200, { items });
    },

    async 'POST /mod/resolve'({ me, body }) {
      const { kind, id, action } = body;
      const row = await thing(kind, String(id ?? ''));
      if (!row) return refuse(404, 'unknown', 'That is no longer there.');
      if (action !== 'keep' && action !== 'remove') return refuse(400, 'action', 'Keep it or remove it.');
      if (action === 'remove') await (kind === 'post' ? removePost(row) : kind === 'comment' ? removeComment(row) : removeReview(row));
      await Promise.all([settle(kind, id), log(me, action, `${kind}:${id}`, row.title ?? row.text ?? '')]);
      return answer(200, { resolved: true });
    },

    async 'POST /mod/ban'({ me, body }) {
      const address = body.address;
      if (!isAddress(address) || !(await store.run('HGET', `u:${address}`, 'createdAt'))) return refuse(404, 'unknown', 'No such member.');
      if ((await roleOf(address)) !== 'member') return refuse(403, 'moderator', 'A moderator cannot be banned; an owner removes them first.');
      await store.run('SET', `ban:${address}`, text(body.reason, 200) || 'banned', 'EX', ACCOUNT_SECS);
      if (body.removePosts === true) {
        for (const pid of await store.run('ZREVRANGE', `tl:u:${address}`, 0, 499)) {
          const p = await thing('post', pid);
          if (p) await removePost(p);
        }
      }
      await log(me, body.removePosts === true ? 'ban+remove' : 'ban', `member:${address}`, text(body.reason, 200));
      return answer(200, { banned: true });
    },

    async 'POST /mod/unban'({ me, body }) {
      if (!isAddress(body.address)) return refuse(404, 'unknown', 'No such member.');
      await Promise.all([store.run('DEL', `ban:${body.address}`), log(me, 'unban', `member:${body.address}`)]);
      return answer(200, { banned: false });
    },

    async 'POST /mod/feature'({ me, body }) {
      const p = await original(String(body.id ?? ''));
      const days = Number(body.days);
      if (!p) return refuse(404, 'unknown', 'No such post.');
      if (!(days >= 0 && days <= 90)) return refuse(400, 'days', 'A place lasts up to 90 days.');
      await Promise.all([place(p.id, days > 0 ? now() + days * 86400_000 : 0, 'moderator'), log(me, days > 0 ? 'feature' : 'unfeature', `post:${p.id}`, p.title)]);
      return answer(200, { post: (await posts([p.id], me))[0] });
    },

    async 'GET /mod/moderators'() {
      const list = await store.run('SMEMBERS', 'mods');
      const names = await store.many([...owners, ...list].map((a) => ['HGET', `u:${a}`, 'name']));
      return answer(200, { members: [...owners, ...list].map((address, i) => ({ address, name: names[i] || short(address), role: i < owners.length ? 'owner' : 'moderator' })) });
    },

    async 'POST /mod/moderators'({ me, role, body }) {
      if (role !== 'owner') return refuse(403, 'owner', 'Only an owner names moderators.');
      if (!isAddress(body.address) || !(await store.run('HGET', `u:${body.address}`, 'createdAt'))) return refuse(404, 'unknown', 'No such member.');
      const on = body.on !== false;
      await Promise.all([store.run(on ? 'SADD' : 'SREM', 'mods', body.address), log(me, on ? 'moderator' : 'unmoderator', `member:${body.address}`)]);
      return routes['GET /mod/moderators']();
    },

    async 'GET /mod/log'() {
      return answer(200, { entries: (await store.run('ZREVRANGE', 'mod:log', 0, 99)).map((line) => JSON.parse(line)) });
    },

    async 'POST /posts/:id/repost'({ me, id, body }) {
      const p = await original(id);
      if (!p) return refuse(404, 'unknown', 'No such post.');
      if (p.author === me) return refuse(400, 'own', 'That post is already yours.');
      if (await over('post', me)) return refuse(429, 'slowDown', 'That is enough posts for one day.');
      const rid = await nextId('post');
      if (!(await store.run('HSETNX', `p:${id}:rp`, me, rid))) return refuse(409, 'reposted', 'You have reposted this already.');
      const at = now();
      await store.many([
        ['HSET', `p:${rid}`, 'id', rid, 'author', me, 'repostOf', id, 'note', text(body.note, 500), 'createdAt', at],
        ['ZADD', `tl:u:${me}`, at, rid],
        ['HINCRBY', `p:${id}`, 'reposts', 1],
        ['ZADD', 'all', at, rid],
        ['EXPIRE', `p:${rid}`, KEEP_SECS],
        ['ZREMRANGEBYRANK', `tl:u:${me}`, 0, -(PROFILE_KEPT + 1)],
        ['EXPIRE', `tl:u:${me}`, ACCOUNT_SECS],
      ]);
      await touch(id);
      await rotate();
      return answer(201, { post: (await posts([rid], me))[0] });
    },

    async 'POST /posts/:id/rate'({ me, id, body }) {
      const stars = Number(body.stars);
      if (!Number.isInteger(stars) || stars < 1 || stars > 5) return refuse(400, 'stars', 'A rating is 1 to 5 stars.');
      if (!(await original(id))) return refuse(404, 'unknown', 'No such post.');
      if (await over('action', me)) return refuse(429, 'slowDown', 'Slow down a little.');
      const before = Number((await store.run('HGET', `p:${id}:r`, me)) ?? 0);
      await store.many([['HSET', `p:${id}:r`, me, stars], ['HINCRBY', `p:${id}`, 'stars', stars - before], ...(before ? [] : [['HINCRBY', `p:${id}`, 'ratings', 1]])]);
      await touch(id);
      return answer(200, { post: (await posts([id], me))[0] });
    },

    async 'POST /posts/:id/comments'({ me, id, body }) {
      const said = text(body.text, 500);
      if (!said) return refuse(400, 'text', 'Write something first.');
      if (!(await original(id))) return refuse(404, 'unknown', 'No such post.');
      if (await over('comment', me)) return refuse(429, 'slowDown', 'Slow down a little.');
      const cid = await nextId('comment');
      const at = now();
      await store.many([['HSET', `c:${cid}`, 'id', cid, 'post', id, 'author', me, 'text', said, 'createdAt', at], ['EXPIRE', `c:${cid}`, KEEP_SECS], ['ZADD', `p:${id}:c`, at, cid], ['HINCRBY', `p:${id}`, 'comments', 1]]);
      // One more than a post holds: its oldest comment goes.
      for (const old of await store.run('ZRANGE', `p:${id}:c`, 0, -(kept.comments + 1))) await removeComment({ id: old, post: id });
      await touch(id);
      return routes['GET /posts/:id']({ me, id });
    },

    async 'POST /posts/:id/play'({ me, id }) {
      if (!(await original(id))) return refuse(404, 'unknown', 'No such post.');
      const today = day(now());
      // A member's play of a post counts once a day.
      if (await store.run('SET', `pl:${id}:${me}:${today}`, '1', 'NX', 'EX', 2 * 86400)) {
        await store.many([['HINCRBY', `p:${id}`, 'plays', 1], ['ZINCRBY', `watch:${today}`, 1, id], ['EXPIRE', `watch:${today}`, 3 * 86400]]);
        await touch(id);
      }
      return answer(200, { counted: true });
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
      const [featured, newest] = await store.many([['ZREVRANGE', 'featured', 0, TOP_SIZE - 1], ['ZREVRANGE', 'top', 0, TOP_SIZE - 1]]);
      // Places given (or, later, paid for) lead while they last; the rest is first in, first out.
      const head = (await posts(featured, me)).filter((p) => p.featured);
      const tail = (await posts(newest.filter((id) => !head.some((p) => p.id === id)), me));
      return answer(200, { posts: [...head, ...tail].slice(0, TOP_SIZE) });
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
  return async function handle({ method, path, query = new URLSearchParams(), body = null, token: bearer = null, ip = '' }) {
    body = body && typeof body === 'object' ? body : {};

    // A bridge that can be reached over QUIC says where it listens (main/quic.js). It has no
    // account. Its address is the one the request came from, so it can name no one else's;
    // it is kept while the bridge keeps saying so, and given to members who ask for bridges.
    if (method === 'POST' && path === '/bridges') {
      const { port, hash, expires } = body;
      if (!IP.test(ip)) return refuse(400, 'address', 'The address this came from is not known.');
      if (!(Number.isInteger(port) && port >= 1024 && port <= 65535) || !/^[0-9a-f]{64}$/.test(String(hash)) || !(Number.isFinite(expires) && expires > now() && expires < now() + 15 * 86_400_000)) {
        return refuse(400, 'bridge', 'A bridge says its port, its certificate hash and when that runs out.');
      }
      if (await over('bridge', ip)) return refuse(429, 'slowDown', 'Too many announcements. Try again later.');
      const id = `${ip}|${port}`;
      await store.many([
        ['SET', `bridge:${id}`, JSON.stringify({ host: ip, port, hash, expires }), 'EX', BRIDGE_SECS],
        ['ZADD', 'bridges', now(), id],
        ['ZREMRANGEBYRANK', 'bridges', 0, -(BRIDGES_KEPT + 1)],
      ]);
      return answer(200, { listed: true, secs: BRIDGE_SECS });
    }

    // What bridges read: they have no account, and neither answer is anyone's secret.
    if (method === 'GET' && path === '/signer') {
      return signer ? answer(200, { key: signer.key }) : refuse(404, 'noSigner', 'This service signs no passes.');
    }
    if (method === 'GET' && path === '/blocklist') {
      if (!signer) return refuse(404, 'noSigner', 'This service signs no blocklist.');
      if (now() - blocklist.at > 5 * 60_000) {
        // The torrents taken down (the relay's list, kept in this database), each as the
        // SHA-256 of its hash: a bridge can check a torrent against it, and nobody can read it.
        const blocked = (await store.run('SMEMBERS', 'relay:blocked')) ?? [];
        const hashes = (await Promise.all(blocked.slice(0, BLOCKLIST_MAX).map((h) => sha256(String(h).toLowerCase())))).sort();
        const body = { issued: now(), hashes };
        blocklist = { at: now(), body: { ...body, signature: await signer.sign(blocklistText(body)) } };
      }
      return answer(200, blocklist.body);
    }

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
      const [createdAt, name] = await store.many([['HGET', `u:${address}`, 'createdAt'], ['HGET', `u:${address}`, 'name']]);
      if (!createdAt) {
        // An address costs nothing to make, so the community takes only so many new ones a day.
        const made = await store.run('INCR', `new:${day(now())}`);
        if (made === 1) await store.run('EXPIRE', `new:${day(now())}`, 2 * 86400);
        if (made > NEW_ACCOUNTS_A_DAY) return refuse(429, 'full', 'The community has taken all the new members it can today. Try again tomorrow.');
        await store.run('HSET', `u:${address}`, 'createdAt', now());
      }
      const session = token();
      await store.many([
        ['DEL', `ch:${address}`],
        ['SET', `sess:${await sha256Hex(session)}`, address, 'EX', SESSION_SECS],
        // Signing in keeps an account: one that stays away lapses.
        ...[`u:${address}`, `fo:${address}`, `fr:${address}`, `tl:u:${address}`, `rv:u:${address}`, `ban:${address}`, ...(name ? [`name:${name.toLowerCase()}`] : [])].map((k) => ['EXPIRE', k, ACCOUNT_SECS]),
      ]);
      return answer(200, { token: session, user: { ...(await userOf(address)), role: await roleOf(address) } });
    }

    const me = bearer ? await store.run('GET', `sess:${await sha256Hex(bearer)}`) : null;
    const admin = Boolean(adminToken) && bearer === adminToken;
    if (!me && !admin) return refuse(401, 'signIn', 'Sign in to Torflix to see the community.');
    const role = admin ? 'owner' : await roleOf(me);
    const banned = me ? (await store.run('GET', `ban:${me}`)) !== null : false;

    if (method === 'DELETE' && path === '/session') {
      await store.run('DEL', `sess:${await sha256Hex(bearer)}`);
      return answer(200, { signedOut: true });
    }

    const parts = path.split('/').filter(Boolean);
    const pattern = parts.length >= 2 && COLLECTIONS.includes(parts[0]) ? `/${parts[0]}/:id${parts.length > 2 ? `/${parts.slice(2).join('/')}` : ''}` : path;
    const route = Object.hasOwn(routes, `${method} ${pattern}`) ? routes[`${method} ${pattern}`] : null;
    if (!route) return refuse(404, 'unknownPath', 'No such address.');
    if (parts[0] === 'mod' && role === 'member') return refuse(403, 'moderators', 'That is for moderators.');
    // A banned member still reads, and writes nothing.
    if (banned && method !== 'GET') return refuse(403, 'banned', 'This account can no longer post, rate or comment here.');
    return route({ me: me ?? '', role, banned, id: parts[1] ?? '', query, body });
  };
}
