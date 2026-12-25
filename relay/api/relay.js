// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The Torflix relay on Vercel: every /v1/relay/... request (vercel.json) comes here, and
// ../relay.js answers it, for members of Torflix Social. One running copy answers many requests at once and keeps its
// torrents between them, for as long as requests keep coming.

import { createRelay } from '../relay.js';

/** RELAY_ORIGINS: the pages that may use this copy, separated by commas; unset for any. */
const origins = (process.env.RELAY_ORIGINS ?? '').split(',').map((o) => o.trim()).filter(Boolean);
const gb = (name, limit) => (Number(process.env[name]) > 0 ? { [limit]: Number(process.env[name]) * 1024 ** 3 } : {});

// The community's database (the one torflix-social uses), over Upstash's REST interface: it
// says whose session a request comes with, and holds the allowances and the blocklists.
const url = (process.env.KV_REST_API_URL ?? process.env.UPSTASH_REDIS_REST_URL ?? '').replace(/\/+$/, '');
const token = process.env.KV_REST_API_TOKEN ?? process.env.UPSTASH_REDIS_REST_TOKEN;
const secret = process.env.RELAY_SECRET ?? '';
const store = {
  async many(commands) {
    const res = await fetch(`${url}/pipeline`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(commands.map((c) => c.map(String))) });
    if (!res.ok) throw new Error(`the database answered ${res.status}`);
    return (await res.json()).map((a) => {
      if (a.error) throw new Error(`the database refused: ${a.error}`);
      return a.result;
    });
  },
};
// Without the database and a secret this copy answers nobody: it is never left open.
const handle = url && token && secret ? createRelay({ origins, store, secret, limits: { ...gb('RELAY_DAILY_GB', 'dailyBytes'), ...gb('RELAY_MEMBER_DAILY_GB', 'memberDailyBytes'), ...gb('RELAY_MONTHLY_GB', 'monthlyBytes'), ...(Number(process.env.RELAY_STARTER_MB) > 0 ? { starterBytes: Number(process.env.RELAY_STARTER_MB) * 1024 ** 2 } : {}) } }) : null;

export default async function handler(req, res) {
  if (!handle) return res.status(503).json({ error: 'notConfigured' });
  const path = Array.isArray(req.query.path) ? req.query.path.join('/') : String(req.query.path ?? '');
  const out = await handle({ method: req.method, path, range: req.headers.range ?? '', origin: req.headers.origin ?? '', bearer: /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '' });
  for (const [name, value] of Object.entries(out.headers)) res.setHeader(name, value);
  res.status(out.status);
  if (out.body === null) res.end();
  else res.send(out.body);
}
