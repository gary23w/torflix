// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The torrent indexes Torflix searches, asked directly from this device: no service sits in
// between, so search works for as long as the indexes do. Each source turns a query and the
// categories asked for into one request, and its answer into results of one shape, the fields
// search.js reads:
//
//   { title, size, seeders, peers, infohash, magnet, download, details, tracker, categories, published }
//
// with Torznab category numbers (2000 films, 5000 TV, 5070 anime, 6000 adult, ...), whatever
// numbering the index itself uses.
//
//   knaben        api.knaben.org: one JSON API over many trackers' listings (The Pirate Bay,
//                 1337x, Nyaa and more), refreshed continuously.
//   thepiratebay  apibay.org: The Pirate Bay's own JSON API, for its live seeder counts.
//   therarbg      therarbg.com: the optional, documented public JSON search API.
//   kickass       kickasstorrents.xyz: the public search form and JSON catalogue.
//   knaben1337x   Knaben's RSS search and v2 catalogue, both scoped to 1337x.
//
// search.js keeps finished searches for ten minutes and spaces requests to one host.

import { parse } from 'parse5';
import { parseStringPromise } from 'xml2js';
import { magnetHash } from '../shared/files.js';
import { genreKey, indexCategoryKind } from '../shared/browse-filters.js';
export { magnetHash };

export const SOURCE_TIMEOUT_MS = 12_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

const num = (v) => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
};
const str = (v, max = 2048) => (typeof v === 'string' && v.trim().length > 0 ? v.trim().slice(0, max) : null);
const https = (v) => {
  const s = str(v);
  return s && /^https:\/\//i.test(s) ? s : null;
};
const HASH = /^[0-9a-f]{40}$/i;

/**
 * Whether a result's categories are among those asked for. A top-level number asked for (5000)
 * takes its whole family (5040, 5070); a narrower one (3030) only itself. Nothing asked: all.
 */
export function wanted(resultCategories, asked) {
  if (asked.length === 0) return true;
  return resultCategories.some((r) => asked.some((a) => a === r || (a % 1000 === 0 && Math.floor(r / 1000) === a / 1000)));
}

/** Reads a source with the same request timeout and response-size limit on each platform. */
async function fetchText(url, { method = 'GET', body, userAgent, signal, fetchImpl = globalThis.fetch, accept, redirect, maxBytes = MAX_RESPONSE_BYTES }) {
  const res = await fetchImpl(url, {
    method,
    headers: { Accept: accept, 'User-Agent': userAgent, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    ...(redirect ? { redirect } : {}),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(SOURCE_TIMEOUT_MS)]) : AbortSignal.timeout(SOURCE_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
  const tooLarge = () => new Error(`${new URL(url).host} sent too much`);
  if (Number(res.headers?.get('content-length')) > maxBytes) throw tooLarge();
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text) > maxBytes) throw tooLarge();
    return text;
  }
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  for await (const chunk of res.body) {
    bytes += chunk.byteLength;
    if (bytes > maxBytes) throw tooLarge();
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

async function fetchJson(url, options) {
  const text = await fetchText(url, { ...options, accept: 'application/json' });
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${new URL(url).host} sent something that is not JSON`);
  }
}

// ----- Knaben -----

/** Knaben's top-level categories (by their millions digit) as Torznab numbers. */
const KNABEN_TOP = { 1: 3000, 2: 5000, 3: 2000, 4: 4000, 5: 6000, 6: 5070, 7: 1000, 8: 4000, 9: 7000, 10: 8000 };

/**
 * Knaben category ids as Torznab numbers. Adult wins over anything else a listing is also filed
 * under, and anime is TV (5070), never a film: Nyaa's episodes are filed under Movies too.
 */
export function knabenCategories(ids) {
  const list = Array.isArray(ids) ? ids.filter((n) => Number.isInteger(n) && n > 0) : [];
  const tops = new Set(list.map((id) => Math.floor(id / 1_000_000)));
  if (tops.has(5)) return [6000];
  if (tops.has(6)) return [5070];
  const out = new Set();
  for (const id of list) {
    if (id === 1_003_000) out.add(3030);
    const t = KNABEN_TOP[Math.floor(id / 1_000_000)];
    if (t) out.add(t);
  }
  return [...out];
}

/** Torznab numbers asked for, as the Knaben categories to search (none: all of them). */
export function knabenFilter(asked) {
  const out = new Set();
  for (const c of asked) {
    const top = Math.floor(c / 1000);
    if (c === 3030) out.add(1_003_000);
    else if (top === 2) out.add(3_000_000);
    else if (top === 5) {
      out.add(2_000_000);
      out.add(6_000_000);
    } else if (top === 3) out.add(1_000_000);
    else if (top === 4) {
      out.add(4_000_000);
      out.add(8_000_000);
    } else if (top === 1) out.add(7_000_000);
    else if (top === 6) out.add(5_000_000);
    else if (top === 7) out.add(9_000_000);
    else if (top === 8) out.add(10_000_000);
  }
  return [...out];
}

/** One Knaben hit as a result, or null when it cannot be used. */
export function fromKnaben(hit) {
  if (!hit || typeof hit !== 'object') return null;
  const title = str(hit.title, 1024);
  const hash = str(hit.hash, 40);
  const magnet = str(hit.magnetUrl, 8192);
  const download = https(hit.link);
  if (!title || (!(hash && HASH.test(hash)) && !(magnet && /^magnet:\?/i.test(magnet)) && !download)) return null;
  return {
    title,
    size: num(hit.bytes),
    seeders: num(hit.seeders),
    peers: num(hit.peers),
    infohash: hash && HASH.test(hash) ? hash.toLowerCase() : null,
    magnet: magnet && /^magnet:\?/i.test(magnet) ? magnet : null,
    download,
    details: https(hit.details),
    tracker: str(hit.tracker, 100) ?? str(hit.cachedOrigin, 100) ?? 'Knaben',
    categories: knabenCategories(hit.categoryId),
    published: str(hit.date, 64),
  };
}

async function knaben({ query, categories, limit, hideAdult, userAgent, signal, fetchImpl }) {
  const filter = knabenFilter(categories);
  const size = Math.min(Math.max(limit, 1), 300);
  const body = {
    search_type: '100%',
    search_field: 'title',
    query,
    order_by: 'seeders',
    order_direction: 'desc',
    from: 0,
    size,
    hide_unsafe: true,
    hide_xxx: hideAdult,
    ...(filter.length > 0 ? { categories: filter } : {}),
  };
  const answer = await fetchJson('https://api.knaben.org/v1', { method: 'POST', body, userAgent, signal, fetchImpl });
  return (Array.isArray(answer?.hits) ? answer.hits : []).map(fromKnaben).filter((r) => r && wanted(r.categories, categories));
}

async function knabenCatalogue({ categories, category, year, limit, page, hideAdult, userAgent, signal, fetchImpl, tracker }) {
  const url = new URL(year ? '/v2/search' : '/v2/browse', 'https://api.knaben.org');
  if (year) url.searchParams.set('q', year);
  url.searchParams.set('c', category ? String(category) : knabenFilter(categories).join(','));
  if (tracker) url.searchParams.set('t', tracker);
  url.searchParams.set('o', 'seeders');
  url.searchParams.set('d', 'desc');
  url.searchParams.set('f', String(page * limit));
  url.searchParams.set('s', String(limit));
  if (!hideAdult) url.searchParams.set('xxx', '');
  const answer = await fetchJson(url.href, { userAgent, signal, fetchImpl, redirect: 'error' });
  if (!Array.isArray(answer?.hits)) throw new Error('Knaben returned an unexpected catalogue response.');
  const hits = answer.hits.filter((hit) => hit && (!tracker || String(hit.trackerId ?? hit.tracker).toLowerCase() === tracker) &&
    (!category || hit.categoryId?.includes(category) || (category === 6_000_000 && knabenCategories(hit.categoryId).includes(5070))));
  const total = num(answer.total?.value ?? answer.total);
  const results = hits.map(fromKnaben).filter((r) => r && wanted(r.categories, categories));
  if (tracker === '1337x') for (const r of results) r.tracker = '1337x via Knaben';
  return {
    results,
    hasMore: answer.hits.length >= limit && (total === null || answer.total?.relation === 'gte' || (page + 1) * limit < total),
  };
}

// ----- The Pirate Bay -----

const TPB_FILMS = [201, 202, 207, 209, 210, 211];
const TPB_TV = [205, 208, 212];

/** A Pirate Bay category as Torznab numbers. */
export function tpbCategories(category) {
  const n = Number(category);
  if (!Number.isInteger(n)) return [8000];
  const top = Math.floor(n / 100);
  if (top === 2) return TPB_TV.includes(n) ? [5000] : TPB_FILMS.includes(n) ? [2000] : n === 203 ? [3020] : [8000];
  if (top === 1) return n === 102 ? [3030] : [3000];
  if (top === 3) return [4000];
  if (top === 4) return [1000];
  if (top === 5) return [6000];
  if (top === 6) return n === 601 ? [7020] : n === 602 ? [7030] : [8000];
  return [8000];
}

/** Torznab numbers asked for, as the Pirate Bay's `cat` list (empty: every category). */
export function tpbFilter(asked) {
  const out = new Set();
  for (const c of asked) {
    const top = Math.floor(c / 1000);
    if (c === 3030) out.add(102);
    else if (top === 2) TPB_FILMS.forEach((x) => out.add(x));
    else if (top === 5) TPB_TV.forEach((x) => out.add(x));
    else if (top === 3) out.add(100);
    else if (top === 4) out.add(300);
    else if (top === 1) out.add(400);
    else if (top === 6) out.add(500);
    else if (top === 7) [601, 602].forEach((x) => out.add(x));
    else if (top === 8) out.add(600);
  }
  return [...out];
}

/** One Pirate Bay listing as a result, or null (its "No results returned" row among them). */
export function fromTpb(row) {
  if (!row || typeof row !== 'object' || String(row.id) === '0') return null;
  const title = str(row.name, 1024);
  const hash = str(row.info_hash, 40);
  if (!title || !hash || !HASH.test(hash) || /^0+$/.test(hash)) return null;
  const added = num(row.added);
  return {
    title,
    size: num(row.size),
    seeders: num(row.seeders),
    peers: num(row.leechers),
    infohash: hash.toLowerCase(),
    magnet: null,
    download: null,
    details: /^\d+$/.test(String(row.id)) ? `https://thepiratebay.org/description.php?id=${row.id}` : null,
    tracker: 'The Pirate Bay',
    categories: tpbCategories(row.category),
    published: added ? new Date(added * 1000).toISOString() : null,
  };
}

async function thepiratebay({ query, categories, limit, userAgent, signal, fetchImpl }) {
  const url = new URL('https://apibay.org/q.php');
  url.searchParams.set('q', query);
  const cats = tpbFilter(categories);
  if (cats.length > 0) url.searchParams.set('cat', cats.join(','));
  const rows = await fetchJson(url.href, { userAgent, signal, fetchImpl });
  return (Array.isArray(rows) ? rows : [])
    .map(fromTpb)
    .filter((r) => r && wanted(r.categories, categories))
    .slice(0, limit);
}

const TPB_CHARTS = new Map([
  [3_001_000, 207], [3_003_000, 211], [3_004_000, 202], [3_007_000, 209],
  [2_001_000, 208], [2_003_000, 212],
]);
const VIDEO_LABELS = new Map([
  [3_001_000, 'Films · HD'], [3_002_000, 'Films · SD'], [3_003_000, 'Films · UHD'], [3_004_000, 'Films · DVD'],
  [3_007_000, 'Films · 3D'], [2_001_000, 'Series · HD'], [2_002_000, 'Series · SD'], [2_003_000, 'Series · UHD'],
  [2_004_000, 'Series · Documentary'], [6_000_000, 'Anime'],
]);
const optionLabels = (ids) => [...ids].map((id) => [id, VIDEO_LABELS.get(id)]);

// APIBay publishes finite charts and bounded searches. Page the same snapshot locally.
async function tpbCatalogue({ category, categories, year, page, cursor, limit, listingCache, userAgent, signal, fetchImpl }) {
  const chart = TPB_CHARTS.get(category);
  const cats = chart ? [chart] : tpbFilter(categories);
  const listings = year ? [new URL('/q.php', 'https://apibay.org')] :
    cats.map((id) => new URL('/precompiled/data_top100_' + id + '.json', 'https://apibay.org'));
  if (year) {
    listings[0].searchParams.set('q', year);
    listings[0].searchParams.set('cat', cats.join(','));
  }
  const batches = await Promise.allSettled(listings.map(async (url, i) => {
    const cached = listingCache.get(url.href);
    if (cached && Date.now() - cached.at < 600_000) return cached.rows;
    const rows = await fetchJson(url.href, { userAgent, signal, fetchImpl, redirect: 'error' });
    if (!Array.isArray(rows)) throw new Error('The Pirate Bay returned an unexpected catalogue response.');
    const accepted = year ? cats : [cats[i]];
    const results = rows.slice(0, 100).filter((row) => accepted.includes(Number(row?.category))).map(fromTpb).filter(Boolean);
    listingCache.set(url.href, { rows: results, at: Date.now() });
    if (listingCache.size > 32) listingCache.delete(listingCache.keys().next().value);
    return results;
  }));
  const answered = batches.filter((batch) => batch.status === 'fulfilled');
  if (!answered.length && batches.length) throw batches[0].reason;
  const unique = new Map();
  for (const { value } of answered) for (const row of value) {
    if (!unique.has(row.infohash) || unique.get(row.infohash).seeders < row.seeders) unique.set(row.infohash, row);
  }
  const rows = [...unique.values()].sort((a, b) => (b.seeders ?? 0) - (a.seeders ?? 0));
  // A chart that answers late can add results anywhere in the ranking. Remember
  // which releases were sent so the other charts can still be paged meanwhile.
  const seen = new Set(cursor ?? rows.slice(0, page * limit).map((row) => row.infohash));
  const unseen = rows.filter((row) => !seen.has(row.infohash));
  const results = unseen.slice(0, limit);
  for (const row of results) seen.add(row.infohash);
  return { results, hasMore: unseen.length > limit, partial: answered.length < batches.length, cursor: [...seen] };
}

// ----- Optional named-category indexes -----

const RARBG_ORIGIN = 'https://therarbg.com';
const KICKASS_ORIGIN = 'https://kickasstorrents.xyz';
const CATEGORY_IDS = { movies: 2000, tv: 5000, anime: 5070, music: 3000, games: 4000, apps: 4000, books: 7000, xxx: 6000, other: 8000 };
const SIZE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
const NON_ADULT = Object.keys(CATEGORY_IDS).filter((category) => CATEGORY_IDS[category] !== 6000);

function indexCategories(name) {
  const category = str(name, 100)?.toLowerCase();
  return Object.hasOwn(CATEGORY_IDS, category) ? [CATEGORY_IDS[category]] : [];
}

function searchCategories(asked, hideAdult) {
  return (hideAdult ? NON_ADULT : Object.keys(CATEGORY_IDS)).filter((category) => wanted([CATEGORY_IDS[category]], asked));
}

function supportsNamedSearch({ categories, hideAdult }) {
  return searchCategories(categories, hideAdult).length > 0;
}

function selectedResult(result, categories, hideAdult) {
  return result && (!hideAdult || (result.categories.length > 0 && !result.categories.includes(6000))) && wanted(result.categories, categories);
}

function isoTimestamp(seconds) {
  const n = num(seconds);
  return n && n <= 8.64e12 ? new Date(n * 1000).toISOString() : null;
}

function indexDetails(origin, link) {
  if (typeof link !== 'string') return null;
  let url;
  try {
    url = new URL(link, origin);
  } catch {
    return null;
  }
  return url.origin === origin && !url.username && !url.password && /^\/post-detail\//.test(url.pathname) ? url.href : null;
}

/** The RarBg documents its search and torrent schemas at https://therarbg.com/developers/. */
export function fromRarbg(row, origin = RARBG_ORIGIN) {
  const title = str(row?.name, 1024);
  const hash = typeof row?.infoHash === 'string' && HASH.test(row.infoHash) && !/^0+$/.test(row.infoHash) ? row.infoHash.toLowerCase() : null;
  if (!title || !hash) return null;
  return {
    title,
    size: num(row.size),
    seeders: num(row.seeders),
    peers: num(row.leechers),
    infohash: hash,
    magnet: magnetHash(row.magnet) === hash ? row.magnet : null,
    download: null,
    details: indexDetails(origin, row.url),
    tracker: origin === KICKASS_ORIGIN ? 'KickassTorrents' : 'The RarBg',
    categories: indexCategories(row.category),
    published: isoTimestamp(row.added),
  };
}

async function namedIndexPage({ query, categories, limit, hideAdult, userAgent, signal, fetchImpl, page = 0, genre = '', year = '', resolution = '', sort = '' }, origin) {
  const selected = searchCategories(categories, hideAdult);
  if (selected.length === 0) return { results: [], hasMore: false };
  const url = new URL('/api/v1/search/', origin);
  if (query) url.searchParams.set('q', query);
  if (page) url.searchParams.set('page', String(page + 1));
  if (genre) url.searchParams.set('genre', genre);
  if (resolution) url.searchParams.set('resolution', resolution);
  if (sort) url.searchParams.set('sort', sort);
  if (year) {
    url.searchParams.set('year_min', year);
    url.searchParams.set('year_max', year);
  }
  url.searchParams.set('limit', String(Math.min(Math.max(limit, 1), 50)));
  url.searchParams.set('clean', '1');
  if (categories.length || hideAdult) url.searchParams.set('category', selected.join(','));
  const answer = await fetchJson(url.href, { userAgent, signal, fetchImpl, redirect: 'error' });
  if (!Array.isArray(answer?.results)) throw new Error(url.host + ' returned an unexpected search response.');
  const results = answer.results.map((row) => fromRarbg(row, origin)).filter((row) => selectedResult(row, categories, hideAdult)).slice(0, limit);
  return { results, hasMore: Number(answer.pages) > page + 1 };
}

const rarbg = async (opts) => (await namedIndexPage(opts, RARBG_ORIGIN)).results;

// Both indexes publish SD, HD and UHD for films and TV, plus Anime and TV Documentary.
const NAMED_SUBCATEGORIES = new Map([
  [2_001_000, { resolution: '720p,1080p' }], [3_001_000, { resolution: '720p,1080p' }],
  [2_002_000, { resolution: '480p' }], [3_002_000, { resolution: '480p' }],
  [2_003_000, { resolution: '2160p' }], [3_003_000, { resolution: '2160p' }],
  [2_004_000, { genre: 'documentary' }], [6_000_000, {}],
]);
// Used while the provider's own filter list is unavailable. Unrecognised filters are
// silently ignored by its API, so an unsupported value can never certify a match.
const NAMED_GENRES = 'Action,Adventure,Animation,Comedy,Crime,Documentary,Drama,Family,Fantasy,History,Horror,Music,Mystery,Romance,Sci-Fi,Thriller,War,Western'.split(',');

async function namedCatalogue(opts, origin) {
  const native = NAMED_SUBCATEGORIES.get(opts.category);
  const supported = (opts.options?.genres ?? NAMED_GENRES).some((g) => genreKey(g) === opts.genre);
  const genre = native?.genre || (supported ? opts.genre : '');
  const year = Number(opts.year) >= 1900 ? opts.year : '';
  const batch = await namedIndexPage({ ...opts, ...native, genre, year, query: year ? '' : opts.year, sort: 'seeders' }, origin);
  return { ...batch, verifiedGenre: genre === opts.genre && Boolean(genre), verifiedYear: Boolean(year) };
}

const attr = (node, name) => node?.attrs?.find((a) => a.name === name)?.value;
const hasClass = (node, name) => attr(node, 'class')?.split(/\s+/).includes(name) ?? false;

function* descendants(root) {
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    yield node;
    for (let i = (node.childNodes?.length ?? 0) - 1; i >= 0; i--) stack.push(node.childNodes[i]);
  }
}

function nodeText(root) {
  if (!root) return '';
  return Array.from(descendants(root), (node) => node.nodeName === '#text' ? node.value : '').join('').trim();
}

// Knaben documents this form as the source of category IDs for its API. Follow only
// its video-category checkboxes. The provider pages are parsed as data.
async function knabenOptions(opts) {
  const html = await fetchText('https://knaben.org/rss/', { ...opts, accept: 'text/html', redirect: 'error', maxBytes: 768_000 });
  const categories = [];
  for (const node of descendants(parse(html))) {
    if (node.tagName !== 'input' || !hasClass(node, 'catCheck')) continue;
    const id = Number(attr(node, 'value'));
    const kind = indexCategoryKind(id);
    if (!kind) continue;
    const label = node.parentNode.childNodes.find((n) => n.tagName === 'label' && attr(n, 'for') === attr(node, 'id'));
    const name = str(nodeText(label), 60);
    if (name) categories.push([id, id === 6_000_000 ? 'Anime' : ({ movie: 'Films', tv: 'Series', anime: 'Anime' })[kind] + ' · ' + name]);
  }
  if (!categories.length) throw new Error('Knaben category list is unavailable.');
  return { categories };
}

async function namedOptions(opts, origin) {
  const spec = await fetchJson(origin + '/api/openapi.json', { ...opts, redirect: 'error', maxBytes: 512_000 });
  const field = spec?.paths?.['/api/v1/search/']?.get?.parameters?.find((p) => p.name === 'genre');
  // These two providers currently put their list in the OpenAPI field description.
  const list = field?.schema?.enum ?? field?.description?.match(/:\s*([^:]+)$/)?.[1]?.split(',');
  const genres = Array.isArray(list) ? list.map((g) => str(g, 60)).filter(Boolean) : [];
  if (!genres.length) throw new Error(new URL(origin).host + ' did not publish a genre list.');
  return { categories: optionLabels(NAMED_SUBCATEGORIES.keys()), genres };
}

function namedBrowse(origin) {
  return {
    catalogue: (opts) => namedCatalogue(opts, origin), browseOptions: (opts) => namedOptions(opts, origin),
    supports: ({ category }) => !category || NAMED_SUBCATEGORIES.has(category),
    defaultOptions: { categories: optionLabels(NAMED_SUBCATEGORIES.keys()), genres: NAMED_GENRES },
  };
}

function displayedBytes(text) {
  const parts = /^(\d+(?:\.\d+)?)\s*(B|[KMGTP]i?B)$/i.exec(text?.trim());
  if (!parts) return null;
  const order = SIZE_UNITS.indexOf(parts[2].toUpperCase().replace('I', ''));
  return num(Math.round(Number(parts[1]) * 1024 ** order));
}

function kickassRow(row) {
  const cells = row.childNodes.filter((node) => node.tagName === 'td');
  if (cells.length !== 6) return null;
  const links = [...descendants(cells[0])].filter((node) => node.tagName === 'a');
  const name = links.find((node) => hasClass(node, 'cellMainLink'));
  const magnet = attr(links.find((node) => hasClass(node, 'imagnet')), 'href');
  const listing = links.find((node) => /^\/get-posts\/category:[a-z]+\/$/i.test(attr(node, 'href') ?? ''));
  const category = attr(listing, 'href')?.split(':')[1].slice(0, -1);
  const hash = magnetHash(magnet);
  const title = str(nodeText(name), 1024);
  if (!hash || !title) return null;
  return {
    title,
    size: displayedBytes(nodeText(cells[1])),
    seeders: num(nodeText(cells[4])),
    peers: num(nodeText(cells[5])),
    infohash: hash,
    magnet,
    download: null,
    details: indexDetails(KICKASS_ORIGIN, attr(name, 'href')),
    tracker: 'KickassTorrents',
    categories: indexCategories(category),
    // The HTML table only gives a relative age, which is not a reliable publication time.
    published: null,
  };
}

/** Reads just the public search table. A different page is a failed source, not zero matches. */
export function fromKickassSearch(html) {
  const root = parse(html);
  for (const node of descendants(root)) {
    if (node.tagName === 'table' && hasClass(node, 'katTable6')) {
      const rows = [...descendants(node)].filter((row) => row.tagName === 'tr' && hasClass(row, 'katRow'));
      const parsed = rows.map(kickassRow).filter(Boolean);
      if (parsed.length) return parsed;
      break;
    }
    if (attr(node, 'data-i18n') === 'list.nothing') return [];
  }
  throw new Error('KickassTorrents returned an unexpected search page.');
}

async function kickass({ query, categories, limit, hideAdult, userAgent, signal, fetchImpl }) {
  const selected = searchCategories(categories, hideAdult);
  if (selected.length === 0) return [];
  const url = new URL('/get-posts/', KICKASS_ORIGIN);
  url.searchParams.set('keywords', query.slice(0, 150));
  if (categories.length && selected.length === 1) {
    const category = selected[0];
    url.searchParams.set('category', category === 'tv' || category === 'xxx' ? category.toUpperCase() : category[0].toUpperCase() + category.slice(1));
  }
  const html = await fetchText(url.href, { userAgent, signal, fetchImpl, accept: 'text/html', redirect: 'error', maxBytes: 2 * 1024 * 1024 });
  return fromKickassSearch(html).filter((result) => selectedResult(result, categories, hideAdult)).slice(0, limit);
}

// ----- 1337x via Knaben's public, source-filtered RSS -----

const KNABEN_RSS_TOP = { audio: 3000, tv: 5000, movies: 2000, pc: 4000, xxx: 6000, anime: 5070, console: 1000, mobile: 4000, books: 7000, other: 8000 };

function knabenRssCategories(value) {
  const [top, subtype] = str(value, 100)?.toLowerCase().split(/\s*\/\s*/) ?? [];
  if (top === 'audio' && /^audio[ -]?books?$/.test(subtype)) return [3000, 3030];
  return Object.hasOwn(KNABEN_RSS_TOP, top) ? [KNABEN_RSS_TOP[top]] : [];
}

/** Knaben's filtered RSS supplies publisher, magnet, category, size and date, but no peer counts. */
export async function fromKnaben1337xFeed(xml) {
  if (/<!DOCTYPE\b/i.test(xml)) throw new Error('Knaben returned an unexpected 1337x feed.');
  const result = await parseStringPromise(xml, { explicitArray: false });
  const channel = result?.rss?.channel;
  if (!channel || typeof channel !== 'object' || Array.isArray(channel)) throw new Error('Knaben returned an unexpected 1337x feed.');
  const rows = Array.isArray(channel.item) ? channel.item : channel.item ? [channel.item] : [];
  return rows.flatMap((row) => {
    if (str(row?.author, 100)?.toLowerCase() !== '1337x') return [];
    const title = str(row.title, 1024);
    const magnet = str(row.link, 8192);
    const hash = magnetHash(magnet);
    if (!title || !hash) return [];
    const description = typeof row.description === 'string' ? row.description : '';
    const size = /(?:^|\n)\s*Size:\s*([^<\r\n]+)/i.exec(description)?.[1];
    const date = Date.parse(str(row.pubDate, 64) ?? '');
    return [{
      title,
      size: displayedBytes(size),
      seeders: null,
      peers: null,
      infohash: hash,
      magnet,
      download: null,
      details: null,
      tracker: '1337x via Knaben',
      categories: knabenRssCategories(row.category),
      published: Number.isFinite(date) ? new Date(date).toISOString() : null,
    }];
  });
}

async function knaben1337x({ query, categories, limit, hideAdult, userAgent, signal, fetchImpl }) {
  if (/^\.{1,2}$/.test(query)) return []; // The search occupies a URL path segment.
  const categoryPath = knabenFilter(categories).join('|');
  const filters = hideAdult ? '1337x|hidexxx' : '1337x';
  const count = Math.min(Math.max(limit, 1), 150);
  const url = `https://rss.knaben.org/${encodeURIComponent(query.toWellFormed())}/${categoryPath}/${count}/${filters}`;
  const xml = await fetchText(url, { userAgent, signal, fetchImpl, accept: 'application/rss+xml, application/xml, text/xml', redirect: 'error', maxBytes: 2 * 1024 * 1024 });
  return (await fromKnaben1337xFeed(xml)).filter((row) => selectedResult(row, categories, hideAdult)).slice(0, limit);
}

/** The sources a search asks, each `{ id, name, host, search(opts) → results }`. */
export const SOURCES = [
  { id: 'knaben', name: 'Knaben', option: 'knaben', host: 'api.knaben.org', search: knaben, catalogue: knabenCatalogue, browseOptions: knabenOptions },
  { id: 'thepiratebay', name: 'The Pirate Bay', option: 'thePirateBay', host: 'apibay.org', search: thepiratebay, catalogue: tpbCatalogue,
    supports: ({ category }) => !category || TPB_CHARTS.has(category), defaultOptions: { categories: optionLabels(TPB_CHARTS.keys()) } },
  { id: 'therarbg', name: 'The RarBg', host: 'therarbg.com', option: 'theRarBg', gapMs: 2100, search: rarbg, supportsSearch: supportsNamedSearch, ...namedBrowse(RARBG_ORIGIN) },
  { id: 'kickass', name: 'KickassTorrents', host: 'kickasstorrents.xyz', option: 'kickassTorrents', gapMs: 2100, search: kickass, supportsSearch: supportsNamedSearch, ...namedBrowse(KICKASS_ORIGIN) },
  { id: 'knaben1337x', name: '1337x via Knaben', host: 'rss.knaben.org', catalogueHost: 'api.knaben.org', option: 'knaben1337x', gapMs: 1200,
    search: knaben1337x, catalogue: (opts) => knabenCatalogue({ ...opts, tracker: '1337x' }), browseOptions: knabenOptions },
];
