// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Torflix's community service on Vercel: one function in front of
// src/shared/social/service.js (copied to ../lib by tools/social.mjs), with a Redis database
// (Upstash, over HTTPS) behind it. Answers are never cached: every one is a member's own view.
//
// Environment: the Redis REST address and token, under the names Vercel's Upstash integration
// gives them (KV_REST_API_URL, KV_REST_API_TOKEN) or Upstash's own (UPSTASH_REDIS_REST_URL,
// UPSTASH_REDIS_REST_TOKEN); SOCIAL_OWNERS, the wallet addresses (comma-separated) of the members
// who run the community: they moderate and name moderators; SOCIAL_ADMIN_TOKEN, a token that
// acts as an owner for tools, if there is to be one; SOCIAL_SIGNER, the seed (32 bytes, base58)
// of the key that signs members' passes and the blocklist for Torflix bridges (pass.js).

import { createSocial } from '../lib/shared/social/service.js';
import { UpstashStore } from '../lib/shared/social/store.js';
import { signerOf } from '../lib/shared/social/pass.js';

const MAX_BODY = 8 * 1024;
const url = process.env.KV_REST_API_URL ?? process.env.UPSTASH_REDIS_REST_URL;
const token = process.env.KV_REST_API_TOKEN ?? process.env.UPSTASH_REDIS_REST_TOKEN;
const owners = (process.env.SOCIAL_OWNERS ?? '').split(',').map((a) => a.trim()).filter(Boolean);
const signer = process.env.SOCIAL_SIGNER ? await signerOf(process.env.SOCIAL_SIGNER).catch(() => null) : null;
const handle = url && token ? createSocial({ store: new UpstashStore({ url, token }), adminToken: process.env.SOCIAL_ADMIN_TOKEN || null, owners, signer }) : null;

export default async function handler(req, res) {
  // The web app is a page of another site; sessions are tokens it sends, not cookies.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Max-Age', '86400');
    res.status(204).end();
    return;
  }
  const path = `/${Array.isArray(req.query.path) ? req.query.path.join('/') : String(req.query.path ?? '')}`;
  if (path === '/health') return res.status(200).json({ service: 'torflix-social', ready: Boolean(handle) });
  if (!handle) return res.status(503).json({ error: 'noDatabase', message: 'The community service has no database yet.' });
  const body = req.body && typeof req.body === 'object' ? req.body : null;
  if (body && JSON.stringify(body).length > MAX_BODY) return res.status(413).json({ error: 'tooLarge', message: 'That is too much text.' });
  const query = new URLSearchParams();
  for (const [k, v] of Object.entries(req.query)) if (k !== 'path' && typeof v === 'string') query.set(k, v);
  const bearer = /^Bearer (\S{1,200})$/.exec(req.headers.authorization ?? '')?.[1] ?? null;
  try {
    // The address the request came from, as the host reports it: where a bridge says it listens.
    const ip = String(req.headers['x-real-ip'] ?? req.headers['x-forwarded-for'] ?? '').split(',')[0].trim();
    const out = await handle({ method: req.method, path, query, body, token: bearer, ip });
    res.status(out.status).json(out.body);
  } catch (err) {
    console.error(`[social] ${req.method} ${path}: ${err?.message ?? err}`);
    res.status(500).json({ error: 'internal', message: 'The community service failed. Try again.' });
  }
}
