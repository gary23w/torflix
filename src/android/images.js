// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Posters and pictures for the TV apps that draw their own screens (the Android app's TvShell,
// the Raspberry Pi's pi/torflix-tv.py): the engine fetches each picture once, keeps it on disk,
// and serves it to the app at `GET /image?url=…`. Pictures not shown for two months are deleted
// at start-up (`prune`).

import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';

const MAX_IMAGE = 5 * 1024 * 1024;
const IMAGE_TIMEOUT_MS = 20_000;
/** Pictures not shown for this long are deleted at start-up. */
const IMAGE_KEEP_MS = 60 * 24 * 3600 * 1000;

/**
 * @param {{ dir: string, userAgent: string, fetchImpl?: typeof fetch }} options
 */
export function createImages({ dir, userAgent, fetchImpl = fetch }) {
  /** Picture downloads in flight, so a row of cards asking at once fetches each picture once. */
  const fetching = new Map();

  /** Sends a picture from the cache, fetching it first if need be; 404 when it cannot be had. */
  async function serve(link, res) {
    let url;
    try {
      url = new URL(link ?? '');
    } catch {
      return end(res, 400);
    }
    if (url.protocol !== 'https:') return end(res, 400);
    const file = path.join(dir, crypto.createHash('sha1').update(url.href).digest('hex'));
    let body = await fsp.readFile(file).catch(() => null);
    if (body) fsp.utimes(file, new Date(), new Date()).catch(() => {});
    else {
      if (!fetching.has(url.href)) fetching.set(url.href, fetchImage(url.href, file).finally(() => fetching.delete(url.href)));
      body = await fetching.get(url.href);
    }
    if (!body) return end(res, 404);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', String(body.length));
    res.end(body);
  }

  async function fetchImage(href, file) {
    try {
      const r = await fetchImpl(href, { signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS), headers: { 'User-Agent': userAgent } });
      if (!r.ok || !/^image\//.test(r.headers.get('content-type') ?? '')) return null;
      const body = Buffer.from(await r.arrayBuffer());
      if (body.length === 0 || body.length > MAX_IMAGE) return null;
      await fsp.writeFile(file, body).catch(() => {});
      return body;
    } catch {
      return null;
    }
  }

  async function prune(now = Date.now()) {
    await fsp.mkdir(dir, { recursive: true });
    const cutoff = now - IMAGE_KEEP_MS;
    for (const name of await fsp.readdir(dir)) {
      const file = path.join(dir, name);
      const st = await fsp.stat(file).catch(() => null);
      if (st && st.mtimeMs < cutoff) await fsp.rm(file, { force: true });
    }
  }

  return { serve, prune };
}

function end(res, status) {
  res.statusCode = status;
  res.end();
}
