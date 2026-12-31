// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Index searches for the web app. The apps on a computer or a TV ask the torrent indexes
// themselves (src/main/indexers.js); a web page cannot, because the indexes do not allow pages
// of other sites to read their answers. So the web app sends the same request here, and the
// metadata service passes it on and returns the index's answer unchanged:
//
//   /v1/index/knaben/<request>   api.knaben.org
//   /v1/index/tpb/<request>      apibay.org
//
// `<request>` is the request as JSON in base64url, so one search is one address and the CDN in
// front of the service answers repeats of it. Only these two hosts are asked, and only with
// the fields checked below: this is not a way to fetch anything else. Adult listings are
// always left out. No media passes through: an answer is a list of names, sizes, seeder counts
// and info hashes.

const TIMEOUT_MS = 12_000;
const MAX_BYTES = 4 * 1024 * 1024;
const CACHE = { ok: 'public, max-age=120, s-maxage=600, stale-while-revalidate=3600', bad: 'public, max-age=86400, s-maxage=86400', failed: 'no-store' };

const KNABEN_ORDER = new Set(['seeders', 'peers', 'date', 'bytes']);

/** A path segment in base64url as the JSON object it holds, or null. */
export function decodeRequest(segment) {
  if (typeof segment !== 'string' || segment.length === 0 || segment.length > 2000 || !/^[A-Za-z0-9_-]+$/.test(segment)) return null;
  try {
    const binary = atob(segment.replace(/-/g, '+').replace(/_/g, '/'));
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(binary, (c) => c.charCodeAt(0))));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** The JSON object as a path segment in base64url. */
export function encodeRequest(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const query = (v) => (typeof v === 'string' && v.length <= 200 ? v : null);

/** The Knaben request rebuilt from checked fields, or null. */
export function knabenRequest(req) {
  const q = query(req.query);
  const categories = req.categories === undefined ? [] : req.categories;
  if (q === null || !Array.isArray(categories) || categories.length > 20 || !categories.every((c) => Number.isInteger(c) && c > 0 && c < 100_000_000)) return null;
  const size = Number.isInteger(req.size) ? Math.min(Math.max(req.size, 1), 300) : 100;
  return {
    search_type: '100%',
    search_field: 'title',
    query: q,
    order_by: KNABEN_ORDER.has(req.order_by) ? req.order_by : 'seeders',
    order_direction: req.order_direction === 'asc' ? 'asc' : 'desc',
    from: 0,
    size,
    hide_unsafe: true,
    hide_xxx: true,
    ...(categories.length > 0 ? { categories } : {}),
  };
}

/** The Pirate Bay request as its address, or null. */
export function tpbRequest(req) {
  const q = query(req.q);
  const cat = req.cat === undefined ? '' : req.cat;
  if (q === null || typeof cat !== 'string' || !/^(\d{1,3}(,\d{1,3}){0,30})?$/.test(cat)) return null;
  const url = new URL('https://apibay.org/q.php');
  url.searchParams.set('q', q);
  url.searchParams.set('cat', cat);
  return url.href;
}

// Browse asks for video charts only. Rebuild the two fixed routes here rather than
// accepting an index URL or arbitrary query parameters from a browser.
const KNABEN_VIDEO = new Set(['3000000', '3001000', '3002000', '3003000', '3004000', '3007000',
  '2000000', '2001000', '2002000', '2003000', '2004000', '6000000']);
const TPB_VIDEO = new Set(['201', '202', '207', '209', '210', '211', '205', '208', '212']);

function knabenChart({ categories, year, offset }) {
  if (typeof categories !== 'string' || categories.split(',').length > 3 || !categories.split(',').every((c) => KNABEN_VIDEO.has(c))) return null;
  if (year !== '' && (typeof year !== 'string' || !/^\d{4}$/.test(year) || Number(year) < 1888 || Number(year) > 2099)) return null;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 240_000 || offset % 24) return null;
  const url = new URL(year ? '/v2/search' : '/v2/browse', 'https://api.knaben.org');
  if (year) url.searchParams.set('q', year);
  url.searchParams.set('c', categories);
  url.searchParams.set('o', 'seeders');
  url.searchParams.set('d', 'desc');
  url.searchParams.set('f', String(offset));
  url.searchParams.set('s', '24');
  return url.href;
}

/** A Pirate Bay answer without its adult categories (500 to 599). */
const withoutAdult = (rows) => (Array.isArray(rows) ? rows.filter((r) => Math.floor(Number(r?.category) / 100) !== 5) : rows);

/**
 * The answer for an index path, as `{ status, cacheControl, body }`; `body` is the index's own
 * JSON on success.
 */
export async function handleIndex(pathname, { fetchImpl = globalThis.fetch, userAgent }) {
  const parts = String(pathname ?? '').split('/').filter(Boolean);
  const bad = { status: 400, cacheControl: CACHE.bad, body: { error: 'badRequest' } };
  if (parts.length !== 4 || parts[0] !== 'v1' || parts[1] !== 'index') return { status: 404, cacheControl: CACHE.bad, body: { error: 'unknownPath' } };
  const req = decodeRequest(parts[3]);
  if (!req) return bad;
  let url;
  let init = { headers: { Accept: 'application/json', 'User-Agent': userAgent } };
  let clean = (v) => v;
  if (parts[2] === 'knaben-chart') {
    url = knabenChart(req);
    if (!url) return bad;
    init.redirect = 'error';
  } else if (parts[2] === 'tpb-chart') {
    if (!TPB_VIDEO.has(req.category)) return bad;
    url = `https://apibay.org/precompiled/data_top100_${req.category}.json`;
    init.redirect = 'error';
    clean = withoutAdult;
  } else if (parts[2] === 'knaben') {
    const body = knabenRequest(req);
    if (!body) return bad;
    url = 'https://api.knaben.org/v1';
    init = { method: 'POST', headers: { ...init.headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  } else if (parts[2] === 'tpb') {
    url = tpbRequest(req);
    if (!url) return bad;
    clean = withoutAdult;
  } else return { status: 404, cacheControl: CACHE.bad, body: { error: 'unknownPath' } };

  try {
    const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return { status: 502, cacheControl: CACHE.failed, body: { error: 'index', status: res.status } };
    const text = await res.text();
    if (text.length > MAX_BYTES) return { status: 502, cacheControl: CACHE.failed, body: { error: 'tooLarge' } };
    return { status: 200, cacheControl: CACHE.ok, body: clean(JSON.parse(text)) };
  } catch (err) {
    return { status: err?.name === 'TimeoutError' ? 504 : 502, cacheControl: CACHE.failed, body: { error: 'index' } };
  }
}
