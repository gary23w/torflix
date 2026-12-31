// SPDX-License-Identifier: MIT OR Apache-2.0
import http from 'node:http';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { JsonStore } from './store.js';
import { currentNetworks, networkOf, plainAddress } from './share.js';
import { parseRelease } from '../shared/release.js';
import { episodeLabel } from '../shared/episodes.js';
import { fileKind } from '../shared/files.js';
import { mergeLibraryItem } from '../shared/watch.js';

const ASSETS = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/remote.css', ['remote.css', 'text/css; charset=utf-8']],
  ['/remote.js', ['remote.js', 'text/javascript; charset=utf-8']],
  ['/Torflix.js', ['Torflix.js', 'application/octet-stream']],
]);
const NAVIGATION = new Set(['up', 'down', 'left', 'right', 'select', 'back', 'browse']);
const TRANSPORT = new Set(['play', 'pause', 'playPause', 'rewind10', 'forward10', 'seek', 'setVolume', 'volumeUp', 'volumeDown', 'audioTracks', 'subtitles']);
const audioAvailable = (stream) => !['missing', 'unsupported'].includes(stream.audioState) &&
  (stream.kind === 'audio' || stream.kind === 'video' || stream.hasAudioTracks === true);
const digest = (s) => createHash('sha256').update(s).digest('hex');
const KEY_HASH = /^[a-f0-9]{64}$/;
const MAX_REMOTES = 32;
const REMOTE_IDLE_MS = 30 * 24 * 60 * 60 * 1000;
const LAST_USED_INTERVAL_MS = 60_000;
const remoteId = (hash) => digest('remote:' + hash).slice(0, 32);
const savedTime = (value) => Number.isSafeInteger(value) && value > 0 ? value : null;
const issue = (status, message) => Object.assign(new Error(message), { status });
const titleOf = (row) => String(row.title || row.torrentName || 'Untitled').split(/[/\\]/).pop().slice(0, 300);

/** Existing installations stored just a list of hashes. Keep those pairings on upgrade. */
function remoteRecord(saved, now) {
  if (typeof saved === 'string') {
    return KEY_HASH.test(saved) ? { hash: saved, pairedAt: null, lastUsedAt: null, expiresAt: now + REMOTE_IDLE_MS } : null;
  }
  if (typeof saved?.hash !== 'string' || !KEY_HASH.test(saved.hash) || !savedTime(saved.expiresAt)) return null;
  return { hash: saved.hash, pairedAt: savedTime(saved.pairedAt), lastUsedAt: savedTime(saved.lastUsedAt), expiresAt: saved.expiresAt };
}

const POSTER_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const MAX_POSTER_BYTES = 512 * 1024;

// Only the host's existing metadata chooses which poster to read.
function knownPoster(value) {
  if (typeof value !== 'string' || !/^https:\/\/(?:static\.tvmaze\.com\/uploads\/images\/|upload\.wikimedia\.org\/wikipedia\/)/.test(value)) return null;
  return value;
}

async function readPoster(fetchImage, url, signal) {
  const response = await fetchImage(url, { redirect: 'error', signal, headers: { Accept: [...POSTER_TYPES].join(', ') } });
  const type = response.headers.get('content-type')?.split(';')[0].trim();
  if (!response.ok || !response.body || !POSTER_TYPES.has(type) || Number(response.headers.get('content-length')) > MAX_POSTER_BYTES) {
    await response.body?.cancel();
    return null;
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > MAX_POSTER_BYTES) return null;
    chunks.push(chunk);
  }
  return length ? { type, bytes: Buffer.concat(chunks, length) } : null;
}

async function jsonBody(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw issue(415, 'Send JSON with this request.');
  let text = '';
  for await (const chunk of req) {
    if (text.length + chunk.length > 1024) throw issue(413, 'Request too large.');
    text += chunk.toString('utf8');
  }
  try {
    const value = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {}
  throw issue(400, 'Invalid request.');
}

function reply(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

const PLAY_RESULT_TTL_MS = 120_000;
const MAX_PLAY_RESULTS = 64;

/** A paired phone can operate the app and read its library. The main IPC stays private. */
export class PhoneRemote {
  constructor({ dataDir, assets, streams, library, downloads, thumbnail, metadata, send, platform, port = 42837, networks = currentNetworks, fetchImage = fetch }) {
    Object.assign(this, { assets, streams, library, downloads, thumbnail, metadata, send, port, networks, fetchImage });
    this.posters = new Map();
    this.device = platform === 'android-tv' ? 'Torflix TV' : 'Torflix Desktop';
    this.store = new JsonStore(path.join(dataDir, 'phone-remotes.json'), () => []);
    const saved = this.store.loadSync();
    const now = Date.now();
    const records = Array.isArray(saved) ? saved.map((entry) => remoteRecord(entry, now)) : [];
    this.keys = new Map(records.filter((entry) => entry && entry.expiresAt > now).map((entry) => [entry.hash, entry]));
    this.pending = new Map();
    this.playResults = new Map();
    this.interfaces = [];
    this.lifecycle = Promise.resolve();
    this.enabled = false;
    this.revision = 0;
    if (Array.isArray(saved) && saved.some((entry) => typeof entry === 'string')) {
      try {
        this.saveKeys(this.keys);
      } catch (err) {
        console.warn(`[phone remote] could not migrate pairings: ${err.message}`);
      }
    }
  }

  status() {
    const port = this.server?.address()?.port;
    const now = Date.now();
    const remotes = this.activeKeys(now).map(([, { hash, pairedAt, lastUsedAt }]) => ({ id: remoteId(hash), pairedAt, lastUsedAt }));
    return { revision: this.revision, running: Boolean(port && this.enabled), error: this.error,
      urls: port ? this.interfaces.map(({ address }) => `http://${address}:${port}`) : [],
      count: remotes.length, remotes, pairing: this.pin && this.pin.expires > now ? { code: this.pin.code, expires: this.pin.expires } : null };
  }

  changed() {
    this.revision++;
    this.send('phone-remote-status', this.status());
  }

  clearPin() {
    clearTimeout(this.expiryTimer);
    this.pin = null;
  }

  pair() {
    const status = this.status();
    if (!status.running) throw new Error('Turn on the phone remote first.');
    if (status.count >= MAX_REMOTES) throw new Error('The pairing list is full. Forget paired remotes to make space.');
    this.clearPin();
    this.pin = { code: String(randomInt(1_000_000)).padStart(6, '0'), expires: Date.now() + 300_000, remaining: 5 };
    this.expiryTimer = setTimeout(() => { this.clearPin(); this.changed(); }, 300_000);
    this.changed();
    return this.status();
  }

  activeKeys(now) {
    return [...this.keys].filter(([, record]) => record.expiresAt > now);
  }

  validKey(key, now = Date.now()) {
    const record = this.keys.get(key);
    return record && record.expiresAt > now ? record : null;
  }

  markUsed(record, now) {
    // The phone polls playback state. A minute is enough precision for the Settings list.
    if (record.lastUsedAt !== null && now - record.lastUsedAt < LAST_USED_INTERVAL_MS) return;
    record.lastUsedAt = now;
    record.expiresAt = now + REMOTE_IDLE_MS;
    try {
      this.saveKeys(new Map(this.activeKeys(now)));
    } catch (err) {
      console.warn(`[phone remote] could not save pairing activity: ${err.message}`);
    }
    this.changed();
  }

  saveKeys(next) {
    this.store.saveSync([...next.values()]);
    this.keys = next;
    for (const [id, result] of this.playResults) if (!next.has(result.owner)) this.playResults.delete(id);
    for (const [id, pending] of this.pending) if (!next.has(pending.owner)) this.ack(id, false);
  }

  forgetKey(key) {
    const next = new Map(this.keys);
    next.delete(key);
    this.saveKeys(next);
    this.changed();
  }

  forget(id) {
    if (id === undefined) {
      this.saveKeys(new Map());
      this.clearPin();
      this.changed();
    } else {
      const key = [...this.keys.keys()].find((hash) => remoteId(hash) === id);
      if (key) this.forgetKey(key);
    }
    return this.status();
  }

  apply(enabled) {
    this.enabled = enabled;
    this.lifecycle = this.lifecycle.then(async () => {
      if (!enabled) {
        this.clearPin();
        for (const entry of this.posters.values()) entry.controller.abort();
        this.posters.clear();
        clearInterval(this.networkTimer);
        for (const [id] of this.pending) this.ack(id, false);
        this.playResults.clear();
        const server = this.server;
        this.server = null;
        if (server) await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
        this.error = null;
      } else if (this.enabled && !this.server) {
        this.interfaces = await this.networks();
        const server = http.createServer({ requestTimeout: 5000, headersTimeout: 5000, maxHeaderSize: 8192 }, (req, res) => {
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader('Referrer-Policy', 'no-referrer');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self'; img-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
          this.handle(req, res).catch((err) => reply(res, err.status ?? 500, { error: err.status ? err.message : 'The remote request could not be completed.' }));
        });
        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen(this.port, '0.0.0.0', resolve);
        });
        this.server = server;
        this.networkTimer = setInterval(async () => {
          const list = await this.networks().catch(() => null);
          if (this.server === server && list && JSON.stringify(list) !== JSON.stringify(this.interfaces)) {
            this.interfaces = list;
            this.changed();
          }
        }, 30_000);
        this.error = null;
      }
    }).catch((err) => {
      this.error = err.code === 'EADDRINUSE' ? 'The phone remote port is in use. Free it, then turn the remote off and on.' : 'The phone remote could not start on this device.';
    }).then(() => this.changed());
    return this.lifecycle;
  }

  libraryEntries() {
    const items = new Map();
    const add = (item, offline) => {
      if (!item.infoHash || !Number.isInteger(item.fileIndex)) return;
      const id = digest(`${item.infoHash}:${item.fileIndex}`);
      items.set(id, { id, item: mergeLibraryItem(items.get(id)?.item, item), offline });
    };
    for (const item of this.library.list()) add(item, false);
    for (const item of this.downloads?.offlineItems?.() ?? []) if (item.progress?.state === 'complete') add(item, true);
    return items;
  }

  describe(row, episode = row.episode) {
    const filename = titleOf(row);
    const parsed = parseRelease(filename);
    const want = episode ? { title: episode.series, kind: 'tv', year: episode.year, tvmazeId: episode.tvmazeId } : parsed;
    const audio = fileKind(filename) === 'audio';
    const info = !audio && this.metadata?.enabled && want ? this.metadata.peek(want) : null;
    const series = episode || parsed;
    const year = info?.year || want?.year;
    const detail = Number.isInteger(series?.episode) ? episodeLabel(series.season, series.episode) : String(year || '');
    const art = this.thumbnail?.(row.infoHash) || knownPoster(info?.poster);
    return { art, display: { title: info?.title || want?.title || filename, kind: audio ? 'audio' : info?.kind || want?.kind || 'unknown', detail, artwork: Boolean(art) } };
  }

  async picture(art) {
    if (!art) return null;
    const header = /^data:(image\/(?:jpeg|png|webp|gif));base64,/.exec(art);
    if (header) return { type: header[1], bytes: Buffer.from(art.slice(header[0].length), 'base64') };
    if (!knownPoster(art)) return null;
    const cached = this.posters.get(art);
    if (cached && cached.until > Date.now()) return cached.result;
    this.posters.delete(art);
    if (this.posters.size >= 12) {
      const oldest = [...this.posters].find(([, entry]) => entry.finished);
      if (!oldest) return null;
      this.posters.delete(oldest[0]);
    }
    const entry = { controller: new AbortController(), finished: false, until: Infinity };
    this.posters.set(art, entry);
    const signal = AbortSignal.any([entry.controller.signal, AbortSignal.timeout(5000)]);
    entry.result = readPoster(this.fetchImage, art, signal).catch(() => null).then((image) => {
      entry.finished = true;
      entry.until = Date.now() + (image ? 900_000 : 30_000);
      return image;
    });
    return entry.result;
  }

  dispatch(command, args, owner) {
    if (this.pending.size >= 32) throw issue(429, 'The player is busy. Try again.');
    const id = randomUUID();
    if (command === 'playItem') {
      const now = Date.now();
      for (const [key, result] of this.playResults) if (result.expires <= now) this.playResults.delete(key);
      if (this.playResults.size >= MAX_PLAY_RESULTS) {
        const previous = [...this.playResults].find(([, result]) => result.state !== 'opening');
        if (!previous) throw issue(429, 'The player is busy. Try again.');
        this.playResults.delete(previous[0]);
      }
      this.playResults.set(id, { owner, expires: now + PLAY_RESULT_TTL_MS, state: 'opening' });
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.ack(id, false), 4000);
      this.pending.set(id, { timer, resolve, owner });
      this.send('phone-command', { id, expires: Date.now() + 4000, command, ...args });
    });
  }

  ack(id, handled, outcome) {
    if (outcome) {
      const result = this.playResults.get(id);
      if (!result || result.expires <= Date.now() || result.state !== 'opening') return false;
      if (!['opened', 'failed', 'superseded'].includes(outcome.state)) return false;
      result.state = outcome.state;
      if (result.state === 'failed') result.message = outcome.kind === 'notDownloaded'
        ? 'This offline download is unavailable.' : 'The player could not open this item.';
      return true;
    }
    const pending = this.pending.get(id);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.pending.delete(id);
    if (handled !== true) this.playResults.delete(id);
    pending.resolve(handled === true ? id : null);
    return true;
  }

  async handle(req, res) {
    const peer = plainAddress(req.socket.remoteAddress);
    const local = plainAddress(req.socket.localAddress);
    const host = req.headers.host;
    const port = req.socket.localPort;
    const loopback = peer === '127.0.0.1';
    if (!this.enabled || (!loopback && !networkOf(peer, this.interfaces)) ||
        (host !== `${local}:${port}` && !(loopback && host === `localhost:${port}`)) ||
        (req.headers.origin && req.headers.origin !== `http://${host}`)) throw issue(403, 'Local connections only.');
    const route = req.url;
    if (req.method === 'GET' && ASSETS.has(route)) {
      const [file, type] = ASSETS.get(route);
      const body = await readFile(path.join(this.assets, file));
      res.writeHead(200, { 'Content-Type': type });
      return res.end(body);
    }
    if (req.method === 'POST' && route === '/api/pair') {
      const { code } = await jsonBody(req);
      const pin = this.pin;
      const now = Date.now();
      if (!this.enabled || !pin || pin.expires <= now) throw issue(403, 'Request a new pairing code on the player.');
      if (pin.code !== code) {
        if (--pin.remaining === 0) { this.clearPin(); this.changed(); }
        throw issue(403, 'The code did not match.');
      }
      const token = randomBytes(32).toString('hex');
      const hash = digest(token);
      const next = new Map(this.activeKeys(now));
      if (next.size >= MAX_REMOTES) throw issue(409, 'The pairing list is full. Forget paired remotes to make space.');
      next.set(hash, { hash, pairedAt: now, lastUsedAt: null, expiresAt: now + REMOTE_IDLE_MS });
      this.saveKeys(next);
      this.clearPin();
      this.changed();
      return reply(res, 200, { token });
    }
    const token = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization || '')?.[1];
    const key = token && digest(token);
    const now = Date.now();
    const record = this.validKey(key, now);
    if (!record) throw issue(401, 'Pair this remote with the player.');
    this.markUsed(record, now);
    if (req.method === 'GET' && route.startsWith('/api/play-result/')) {
      const id = route.slice('/api/play-result/'.length);
      const result = this.playResults.get(id);
      if (!result || result.owner !== key || result.expires <= Date.now()) throw issue(404, 'This playback request is no longer available.');
      return reply(res, 200, { state: result.state, ...(result.message && { message: result.message }) });
    }
    const active = this.streams.active();
    const stream = active?.externalPlayer ? null : active;
    if (req.method === 'GET' && route.startsWith('/api/artwork/')) {
      const id = route.slice('/api/artwork/'.length);
      const item = stream && id === String(stream.id) ? stream : /^[a-f0-9]{64}$/.test(id) ? this.libraryEntries().get(id)?.item : null;
      const episode = item === stream && stream ? this.library.get(stream.infoHash, stream.fileIndex)?.episode : item?.episode;
      const picture = item && await this.picture(this.describe(item, episode).art);
      if (!picture) throw issue(404, 'No cover for this title.');
      if (!this.enabled || !this.validKey(key)) throw issue(401, 'Pair this remote with the player.');
      res.writeHead(200, { 'Content-Type': picture.type });
      return res.end(picture.bytes);
    }
    if (req.method === 'GET' && route === '/api/state') return reply(res, 200, {
      device: this.device, offlineDownloads: typeof this.downloads?.offlineItems === 'function',
      nowPlaying: stream ? { id: stream.id, ...this.describe(stream, this.library.get(stream.infoHash, stream.fileIndex)?.episode).display, position: stream.positionSecs,
        duration: stream.durationSecs, paused: stream.paused ?? true, volume: stream.playerVolume ?? null,
        audioTracks: audioAvailable(stream), audioState: stream.audioState ?? 'loading',
        playing: stream.paused !== true && stream.watchSample?.playing === true,
        subtitles: stream.kind === 'video' } : null,
    });
    if (req.method === 'GET' && route === '/api/library') return reply(res, 200,
      [...this.libraryEntries().values()].map(({ id, item, offline }) => ({ id, ...this.describe(item).display, offline,
        completed: Boolean(item.completed), position: item.positionSecs || 0, duration: item.durationSecs || 0 })));
    if (req.method === 'POST' && route === '/api/forget') {
      this.forgetKey(key);
      return reply(res, 200, { ok: true });
    }
    const command = /^\/api\/command\/([A-Za-z0-9]+)$/.exec(route)?.[1];
    if (req.method !== 'POST' || !command) throw issue(404, 'Unknown remote action.');
    let args = {};
    if (command === 'playItem') {
      const { id } = await jsonBody(req);
      const entry = this.libraryEntries().get(id);
      if (!entry) throw issue(404, 'This item is no longer in the library.');
      args = { item: entry.item, offline: entry.offline };
    } else if (TRANSPORT.has(command)) {
      if (!stream) throw issue(409, 'Start a video on the player first.');
      if (command === 'audioTracks' && !audioAvailable(stream)) throw issue(409, 'No playable audio tracks on this copy.');
      args.streamId = stream.id;
      if (command === 'setVolume') {
        const { volume, streamId } = await jsonBody(req);
        if (streamId !== stream.id) throw issue(409, 'The player has changed title.');
        if (!Number.isFinite(volume) || volume < 0 || volume > 1) throw issue(400, 'Choose a volume between 0 and 100%.');
        args.volume = volume;
      }
      if (command === 'seek') {
        const { seconds, streamId } = await jsonBody(req);
        if (streamId !== stream.id) throw issue(409, 'The player has changed title.');
        if (!Number.isFinite(seconds) || seconds < 0 || !stream.durationSecs || seconds > stream.durationSecs) throw issue(400, 'Choose a position on this timeline.');
        args.seconds = seconds;
      }
    } else if (!NAVIGATION.has(command)) throw issue(404, 'Unknown remote action.');
    if (!this.enabled || !this.validKey(key)) throw issue(401, 'Pair this remote with the player.');
    const operationId = await this.dispatch(command, args, key);
    if (!operationId) throw issue(409, 'This action is unavailable on the player right now.');
    return reply(res, 200, command === 'playItem' ? { ok: true, operationId } : { ok: true });
  }
}
