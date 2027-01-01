// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The app's side of the community (the service is src/shared/social/service.js): the member's
// account and the requests made in its name.
//
// An account is a Solana wallet. Torflix can make one here (an Ed25519 key kept in
// account.json, which the member can copy out and import into a wallet app, or into Torflix
// on another device), or, in a browser with a wallet extension, use that wallet, which then
// signs the sign-in itself and gives Torflix no key. The key signs one thing, the sign-in
// text; what the service hands back is a session token, sent with every request after.
//
// Nothing is asked of the service until the member has an account: someone who never opens
// Community sends it nothing.

import { decode58, encode58 } from '../shared/social/base58.js';

/** The fixed start of an Ed25519 private key in PKCS #8, before its 32 bytes. */
const PKCS8 = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);
const TIMEOUT_MS = 15_000;

export class SocialError extends Error {
  constructor(kind, message, extra = {}) {
    super(message);
    this.kind = kind;
    Object.assign(this, extra);
  }
}

/** Lists kept for a minute, and the requests that change nothing (so do not end that). */
const LISTS = ['feed', 'top', 'watching'];
const READS = ['status', 'me', 'profile', 'getPost', 'torrent', 'title', 'places', 'pass', 'bridges', 'exportKey', 'modQueue', 'moderators', 'modLog'];
const LIST_KEEP_MS = 60_000;

export class Social {
  /**
   * @param {object} opts
   * @param {{loadSync: () => any, save: (v: any) => any}} opts.store where the account is kept
   * @param {() => string} opts.serviceOf the service's address from Settings ('' when off)
   * @param {{available: () => boolean, connect: () => Promise<string>, sign: (bytes: Uint8Array) => Promise<Uint8Array>}|null} [opts.wallet]
   *   a browser wallet, where there is one
   * @param {typeof fetch} [opts.fetchImpl]
   */
  constructor({ store, serviceOf, wallet = null, fetchImpl = (...a) => fetch(...a) }) {
    /** Answers to the lists, kept a minute (see `call`). */
    this.lists = new Map();
    this.store = store;
    this.serviceOf = serviceOf;
    this.wallet = wallet;
    this.fetch = fetchImpl;
    const saved = store.loadSync();
    /** `{ address, secret (base58 seed, absent for a browser wallet), token, name }` or null. */
    this.account = saved && typeof saved.address === 'string' ? saved : null;
  }

  #save() {
    return this.store.save(this.account ?? {});
  }

  /** What the page may know of the account: never the key. */
  status() {
    return {
      available: Boolean(this.serviceOf()),
      walletAvailable: Boolean(this.wallet?.available()),
      account: this.account ? { address: this.account.address, name: this.account.name ?? null, role: this.account.role ?? 'member', wallet: !this.account.secret, signedIn: Boolean(this.account.token) } : null,
    };
  }

  /** Makes a wallet key here and signs in with it. */
  async create() {
    if (this.account) throw new SocialError('exists', 'This Torflix already has an account.');
    const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    const secret = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).slice(-32);
    const address = encode58(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
    return this.#begin({ address, secret: encode58(secret) });
  }

  /** Uses a key copied from a wallet app or another Torflix: 64 bytes (key and address) or the first 32, in base58. */
  async importKey(text) {
    if (this.account) throw new SocialError('exists', 'This Torflix already has an account.');
    const bytes = decode58(String(text ?? '').trim());
    if (bytes?.length !== 64 && bytes?.length !== 32) throw new SocialError('key', 'That is not a wallet key: it should be the long base58 text a wallet shows as its private key.');
    const seed = bytes.slice(0, 32);
    const address = await addressOf(seed);
    if (bytes.length === 64 && encode58(bytes.slice(32)) !== address) throw new SocialError('key', 'That key is damaged: its two halves do not belong together.');
    return this.#begin({ address, secret: encode58(seed) });
  }

  /** Uses the browser's wallet extension. */
  async connectWallet() {
    if (this.account) throw new SocialError('exists', 'This Torflix already has an account.');
    if (!this.wallet?.available()) throw new SocialError('noWallet', 'No Solana wallet was found in this browser.');
    return this.#begin({ address: await this.wallet.connect() });
  }

  async #begin(account) {
    // Creating, importing and connecting all await work before reaching this point.
    if (this.account) throw new SocialError('exists', 'This Torflix already has an account.');
    this.account = account;
    try {
      await this.#signIn();
    } catch (err) {
      // An account that could not sign in is kept only when its key was made or typed here.
      if (this.account !== account) throw err;
      if (!account.secret) this.account = null;
      await this.#save();
      throw err;
    }
    return this.status();
  }

  /** The key as wallet apps take it (64 bytes, base58). Only for the member to copy. */
  async exportKey() {
    if (!this.account?.secret) throw new SocialError('noKey', 'This account uses a browser wallet; its key is in the wallet.');
    const seed = decode58(this.account.secret);
    return encode58(Uint8Array.from([...seed, ...decode58(this.account.address)]));
  }

  /** Ends the session; with `forget`, removes the account (and its key) from this device. */
  async signOut({ forget = false } = {}) {
    const account = this.account;
    if (account?.token) await this.#request('DELETE', '/session', null, { retry: false }).catch(() => {});
    if (this.account !== account) return this.status();
    // A new object invalidates pending requests even when keeping the same key.
    this.account = forget || !account ? null : { ...account };
    if (this.account) delete this.account.token;
    this.lists = new Map();
    await this.#save();
    return this.status();
  }

  async signIn() {
    if (!this.account) throw new SocialError('noAccount', 'Create an account first.');
    await this.#signIn();
    return this.status();
  }

  #checkAccount(account) {
    if (account !== this.account) throw new SocialError('changed', 'The community account changed.');
  }

  async #signIn() {
    const account = this.account;
    const { address, secret } = account;
    const { message } = await this.#request('GET', `/challenge?address=${address}`, null, { auth: false });
    this.#checkAccount(account);
    const bytes = new TextEncoder().encode(message);
    // The text must be the sign-in for this address and nothing else: a service cannot have
    // the key sign something of its own choosing.
    if (!message.startsWith(`Torflix sign-in\nAddress: ${address}\nNonce: `) || message.length > 200) throw new SocialError('service', 'The community service sent an unexpected sign-in text.');
    let signature;
    if (secret) {
      const key = await crypto.subtle.importKey('pkcs8', Uint8Array.from([...PKCS8, ...decode58(secret)]), { name: 'Ed25519' }, false, ['sign']);
      signature = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, key, bytes));
    } else {
      if (!this.wallet?.available()) throw new SocialError('noWallet', 'The wallet this account uses was not found in this browser.');
      signature = await this.wallet.sign(bytes);
    }
    this.#checkAccount(account);
    const session = await this.#request('POST', '/session', { address, signature: encode58(signature) }, { auth: false });
    this.#checkAccount(account);
    this.account.token = session.token;
    this.account.name = session.user.name;
    this.account.role = session.user.role ?? 'member';
    await this.#save();
  }

  #service() {
    const service = String(this.serviceOf() ?? '').replace(/\/+$/, '');
    if (!service) throw new SocialError('off', 'The community is turned off (Settings).');
    return service;
  }

  async #request(method, path, body = null, { auth = true, retry = true } = {}) {
    const account = this.account;
    const service = this.#service();
    if (auth && !this.account) throw new SocialError('noAccount', 'Create an account to see the community.');
    if (auth && !account.token) {
      await this.#signIn();
      this.#checkAccount(account);
      if (this.#service() !== service) {
        throw new SocialError('changed', 'The community settings changed. Try again.');
      }
    }
    let res;
    try {
      res = await this.fetch(`${service}/v1/social${path}`, {
        method,
        headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(auth ? { Authorization: `Bearer ${this.account.token}` } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      throw new SocialError('unreachable', `The community service could not be reached (${err?.name === 'TimeoutError' ? 'it took too long' : err?.message ?? err}).`);
    }
    const answer = await res.json().catch(() => null);
    if (auth) this.#checkAccount(account);
    if (res.status === 401 && auth && retry) {
      // The session ran out: sign in again, once.
      delete this.account.token;
      return this.#request(method, path, body, { auth, retry: false });
    }
    if (!res.ok) throw new SocialError(answer?.error ?? 'service', answer?.message ?? `The community service answered ${res.status}.`, { postId: answer?.id ?? null });
    return answer;
  }

  /**
   * One request of the page's, by name. The page says what it wants; the addresses and the
   * session stay here.
   */
  async call(action, a = {}) {
    // The lists (feeds, the top hundred, the watching row) are asked for at most once a
    // minute; doing anything in the community asks afresh. The service's database counts
    // every question.
    if (LISTS.includes(action)) {
      const service = this.#service();
      const key = `${service}|${this.account?.address}|${action}|${a.tab ?? ''}`;
      const lists = this.lists;
      const hit = lists.get(key);
      if (hit && Date.now() - hit.at < LIST_KEEP_MS) return hit.answer;
      const answer = await this.#do(action, a);
      lists.set(key, { at: Date.now(), answer });
      return answer;
    }
    if (READS.includes(action)) return this.#do(action, a);
    // Discard reads launched both before and during a mutation, including late replies.
    this.lists = new Map();
    const result = await this.#do(action, a);
    this.lists = new Map();
    return result;
  }

  async #do(action, a = {}) {
    const id = (v) => {
      if (typeof v !== 'string' || !/^[0-9a-zA-Z]{1,44}$/.test(v)) throw new SocialError('bad', 'That is not something the community has.');
      return v;
    };
    const kind = (v) => {
      if (!['post', 'comment', 'review'].includes(v ?? 'post')) throw new SocialError('bad', 'That is not something the community has.');
      return `${v ?? 'post'}s`;
    };
    switch (action) {
      case 'status':
        return this.status();
      case 'create':
        return this.create();
      case 'importKey':
        return this.importKey(a.key);
      case 'connectWallet':
        return this.connectWallet();
      case 'exportKey':
        return this.exportKey();
      case 'signOut':
        return this.signOut({ forget: a.forget === true });
      case 'me': {
        // Who the service says this member is now: a name, and whether they moderate.
        const out = await this.#request('GET', '/me');
        if (out.user.name !== this.account.name || out.user.role !== this.account.role) {
          this.account.name = out.user.name;
          this.account.role = out.user.role;
          await this.#save();
        }
        return out;
      }
      case 'setProfile': {
        const out = await this.#request('PUT', '/me', { name: a.name, bio: a.bio });
        this.account.name = out.user.name;
        await this.#save();
        return out;
      }
      case 'profile':
        return this.#request('GET', `/users/${id(a.address)}`);
      case 'follow':
        return this.#request(a.on === false ? 'DELETE' : 'POST', `/users/${id(a.address)}/follow`);
      case 'feed':
        return this.#request('GET', `/feed?tab=${['following', 'latest'].includes(a.tab) ? a.tab : 'foryou'}`);
      case 'top':
        return this.#request('GET', '/top');
      case 'watching':
        return this.#request('GET', '/watching');
      case 'post':
        return this.#request('POST', '/posts', { magnet: a.magnet, title: a.title, note: a.note });
      case 'getPost':
        return this.#request('GET', `/posts/${id(a.id)}`);
      case 'remove':
        return this.#request('DELETE', `/posts/${id(a.id)}`);
      case 'repost':
        return this.#request('POST', `/posts/${id(a.id)}/repost`, { note: a.note ?? '' });
      case 'rate':
        return this.#request('POST', `/posts/${id(a.id)}/rate`, { stars: a.stars });
      case 'comment':
        return this.#request('POST', `/posts/${id(a.id)}/comments`, { text: a.text });
      case 'play':
        return this.#request('POST', `/posts/${id(a.id)}/play`);
      case 'like':
        return this.#request(a.on === false ? 'DELETE' : 'POST', `/${kind(a.kind)}/${id(a.id)}/like`);
      case 'report':
        return this.#request('POST', `/${kind(a.kind)}/${id(a.id)}/report`, { reason: a.reason, text: a.text ?? '' });
      case 'removeComment':
        return this.#request('DELETE', `/comments/${id(a.id)}`);
      case 'removeReview':
        return this.#request('DELETE', `/reviews/${id(a.id)}`);
      case 'torrent':
        if (typeof a.infoHash !== 'string' || !/^[0-9a-f]{40}$/i.test(a.infoHash)) throw new SocialError('bad', 'That is not a torrent.');
        return this.#request('GET', `/torrents/${a.infoHash.toLowerCase()}`);
      case 'title':
        return this.#request('GET', `/title?key=${encodeURIComponent(String(a.key ?? ''))}`);
      case 'review':
        return this.#request('PUT', '/title/review', { key: a.key, name: a.name, stars: a.stars, text: a.text ?? '' });
      case 'bridges':
        // Bridges that listen for tabs over QUIC (main/quic.js).
        return this.#request('GET', '/bridges');
      case 'pass':
        // The member's pass for Torflix bridges (shared/social/pass.js), for a key made here.
        return this.#request('POST', '/pass', { key: a.key });
      case 'places':
        return this.#request('GET', '/places');
      case 'modQueue':
        return this.#request('GET', '/mod/queue');
      case 'modResolve':
        return this.#request('POST', '/mod/resolve', { kind: a.kind, id: a.id, action: a.action });
      case 'modBan':
        return this.#request('POST', a.on === false ? '/mod/unban' : '/mod/ban', { address: a.address, reason: a.reason ?? '', removePosts: a.removePosts === true });
      case 'modFeature':
        return this.#request('POST', '/mod/feature', { id: a.id, days: a.days });
      case 'moderators':
        return this.#request('GET', '/mod/moderators');
      case 'setModerator':
        return this.#request('POST', '/mod/moderators', { address: a.address, on: a.on !== false });
      case 'modLog':
        return this.#request('GET', '/mod/log');
      default:
        throw new SocialError('bad', 'No such community action.');
    }
  }
}

/** The address (public key, base58) of a 32-byte Ed25519 seed. */
async function addressOf(seed) {
  const key = await crypto.subtle.importKey('pkcs8', Uint8Array.from([...PKCS8, ...seed]), { name: 'Ed25519' }, true, ['sign']);
  // The public half is the `x` of the key written as a JWK.
  const jwk = await crypto.subtle.exportKey('jwk', key);
  return encode58(Uint8Array.from(atob(jwk.x.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)));
}
