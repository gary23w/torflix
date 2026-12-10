// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Where the community service (service.js) keeps everything: a Redis database, spoken to
// with the few commands below. Two stores answer them the same way:
//
//   UpstashStore   a Redis database over HTTPS (Upstash's REST interface), for the deployed
//                  service, which has no connection to keep open between requests
//   MemoryStore    the same commands over Maps, for tests and for trying the service on this
//                  computer (tools/social.mjs --serve)
//
// `run(...command)` answers one command; `many(commands)` sends several in one round trip.
// HGETALL answers an object; the range commands answer members, highest score first.

export class UpstashStore {
  /** @param {{url: string, token: string, fetchImpl?: typeof fetch}} opts */
  constructor({ url, token, fetchImpl = fetch }) {
    this.url = url.replace(/\/+$/, '');
    this.token = token;
    this.fetch = fetchImpl;
  }

  async run(...command) {
    return (await this.many([command]))[0];
  }

  async many(commands) {
    if (commands.length === 0) return [];
    const res = await this.fetch(`${this.url}/pipeline`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(commands.map((c) => c.map((part) => (typeof part === 'number' ? String(part) : part)))),
    });
    if (!res.ok) throw new Error(`the database answered ${res.status}`);
    const answers = await res.json();
    return answers.map((a, i) => {
      if (a.error) throw new Error(`the database refused ${commands[i][0]}: ${a.error}`);
      return shape(commands[i][0], a.result);
    });
  }
}

/** Redis's answer in the shape the service reads. */
function shape(name, result) {
  if (name === 'HGETALL') {
    const out = {};
    for (let i = 0; i + 1 < (result?.length ?? 0); i += 2) out[result[i]] = result[i + 1];
    return out;
  }
  return result;
}

export class MemoryStore {
  /** @param {{now?: () => number}} [opts] */
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.values = new Map();
    this.expires = new Map();
  }

  #get(key) {
    const until = this.expires.get(key);
    if (until !== undefined && until <= this.now()) {
      this.values.delete(key);
      this.expires.delete(key);
    }
    return this.values.get(key);
  }

  #make(key, create) {
    let v = this.#get(key);
    if (v === undefined) this.values.set(key, (v = create()));
    return v;
  }

  #ranked(key) {
    return [...(this.#get(key) ?? new Map())].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? 1 : -1)).map(([member]) => member);
  }

  async many(commands) {
    const out = [];
    for (const c of commands) out.push(await this.run(...c));
    return out;
  }

  async run(name, key, ...a) {
    switch (name) {
      case 'GET':
        return this.#get(key) ?? null;
      case 'SET': {
        const opts = a.slice(1).map((o) => String(o).toUpperCase());
        if (opts.includes('NX') && this.#get(key) !== undefined) return null;
        this.values.set(key, String(a[0]));
        this.expires.delete(key);
        const ex = opts.indexOf('EX');
        if (ex >= 0) this.expires.set(key, this.now() + Number(a[ex + 2]) * 1000);
        return 'OK';
      }
      case 'DEL': {
        let gone = 0;
        for (const k of [key, ...a]) {
          if (this.#get(k) !== undefined) gone++;
          this.values.delete(k);
          this.expires.delete(k);
        }
        return gone;
      }
      case 'TTL': {
        if (this.#get(key) === undefined) return -2;
        const until = this.expires.get(key);
        return until === undefined ? -1 : Math.ceil((until - this.now()) / 1000);
      }
      case 'EXPIRE':
        if (this.#get(key) === undefined) return 0;
        this.expires.set(key, this.now() + Number(a[0]) * 1000);
        return 1;
      case 'INCR': {
        const n = Number(this.#get(key) ?? 0) + 1;
        this.values.set(key, String(n));
        return n;
      }
      case 'HSET': {
        const hash = this.#make(key, () => new Map());
        for (let i = 0; i + 1 < a.length; i += 2) hash.set(String(a[i]), String(a[i + 1]));
        return a.length / 2;
      }
      case 'HGET':
        return this.#get(key)?.get(String(a[0])) ?? null;
      case 'HGETALL':
        return Object.fromEntries(this.#get(key) ?? []);
      case 'HSETNX': {
        const hash = this.#make(key, () => new Map());
        if (hash.has(String(a[0]))) return 0;
        hash.set(String(a[0]), String(a[1]));
        return 1;
      }
      case 'HDEL':
        return this.#get(key)?.delete(String(a[0])) ? 1 : 0;
      case 'HINCRBY': {
        const hash = this.#make(key, () => new Map());
        const n = Number(hash.get(String(a[0])) ?? 0) + Number(a[1]);
        hash.set(String(a[0]), String(n));
        return n;
      }
      case 'ZADD':
        this.#make(key, () => new Map()).set(String(a[1]), Number(a[0]));
        return 1;
      case 'ZINCRBY': {
        const set = this.#make(key, () => new Map());
        const n = (set.get(String(a[1])) ?? 0) + Number(a[0]);
        set.set(String(a[1]), n);
        return String(n);
      }
      case 'ZREM':
        return this.#get(key)?.delete(String(a[0])) ? 1 : 0;
      case 'ZCARD':
        return this.#get(key)?.size ?? 0;
      case 'ZREVRANGE': {
        const all = this.#ranked(key);
        const stop = Number(a[1]) < 0 ? all.length + Number(a[1]) : Number(a[1]);
        // An end before the start of the list ("all but the newest N" of a shorter list) is nothing.
        return stop < 0 ? [] : all.slice(Number(a[0]), stop + 1);
      }
      case 'ZRANGE': {
        // Lowest score first: 0 is the oldest.
        const all = this.#ranked(key).reverse();
        const stop = Number(a[1]) < 0 ? all.length + Number(a[1]) : Number(a[1]);
        // An end before the start of the list ("all but the newest N" of a shorter list) is nothing.
        return stop < 0 ? [] : all.slice(Number(a[0]), stop + 1);
      }
      case 'ZREMRANGEBYRANK': {
        // Ranks count from the lowest score: 0 is the oldest, -1 the newest.
        const ascending = this.#ranked(key).reverse();
        const from = Number(a[0]) < 0 ? ascending.length + Number(a[0]) : Number(a[0]);
        const to = Number(a[1]) < 0 ? ascending.length + Number(a[1]) : Number(a[1]);
        const gone = to < 0 ? [] : ascending.slice(Math.max(from, 0), to + 1);
        for (const member of gone) this.#get(key).delete(member);
        return gone.length;
      }
      case 'SADD': {
        const set = this.#make(key, () => new Set());
        const had = set.has(String(a[0]));
        set.add(String(a[0]));
        return had ? 0 : 1;
      }
      case 'SREM':
        return this.#get(key)?.delete(String(a[0])) ? 1 : 0;
      case 'SISMEMBER':
        return this.#get(key)?.has(String(a[0])) ? 1 : 0;
      case 'SMEMBERS':
        return [...(this.#get(key) ?? [])];
      case 'SCARD':
        return this.#get(key)?.size ?? 0;
      default:
        throw new Error(`MemoryStore has no ${name}`);
    }
  }
}
