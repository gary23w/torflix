// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The Torflix relay on Vercel: every /v1/relay/... request (vercel.json) comes here, and
// ../relay.js answers it. One running copy answers many requests at once and keeps its
// torrents between them, for as long as requests keep coming.

import { createRelay } from '../relay.js';

/** RELAY_ORIGINS: the pages that may use this copy, separated by commas; unset for any. */
const origins = (process.env.RELAY_ORIGINS ?? '').split(',').map((o) => o.trim()).filter(Boolean);
const handle = createRelay({ origins });

export default async function handler(req, res) {
  const path = Array.isArray(req.query.path) ? req.query.path.join('/') : String(req.query.path ?? '');
  const out = await handle({ method: req.method, path, range: req.headers.range ?? '', origin: req.headers.origin ?? '' });
  for (const [name, value] of Object.entries(out.headers)) res.setHeader(name, value);
  res.status(out.status);
  if (out.body === null) res.end();
  else res.send(out.body);
}
