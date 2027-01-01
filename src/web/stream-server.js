// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The web app's stream server: the same service as src/main/stream-server.js, with a service
// worker (sw.js) in place of a loopback HTTP server. The player asks for an address under this
// page; the worker passes each request here, and this answers it from the torrent: the status
// and headers of a byte-range answer, then the file's bytes a chunk at a time as the player
// takes them. As on the desktop, the pieces right after the position the player asked for are
// fetched before anything else (a focus that follows the read).
//
// Converted audio (Dolby, DTS) is made by a worker running FFmpeg's decoders as WebAssembly
// (audio-worker.js). It reads the file through the `i` address here, which does not move the
// player's playhead, and posts its AAC straight to the service worker; this only starts and
// stops it.

import { extensionOf, mimeOf } from '../shared/files.js';
import { MovingFocus } from '../main/pieces.js';

/** The converter's reads come right after the playhead. */
const INTERNAL_FOCUS_PRIORITY = 2;
const MAX_PENDING_PER_STREAM = 6;
const MAX_PENDING_INTERNAL = 4;
const KEEPALIVE_MS = 20_000;

/** Content types Chromium accepts for `<video>`; Matroska plays through the WebM demuxer. */
function contentType(path) {
  const ext = extensionOf(path);
  if (ext === 'mkv' || ext === 'mka') return 'video/webm';
  if (ext === 'mov') return 'video/mp4';
  return mimeOf(path);
}

/** A page reloads itself for its worker at most once in this long, so it can never loop. */
export const RELOAD_ONCE_MS = 60_000;
const RELOAD_KEY = 'torflix.workerReload';

/** True when this tab has not just reloaded itself for its worker; remembers that it now does. */
export function mayReload(store, now) {
  try {
    const last = Number(store.getItem(RELOAD_KEY)) || 0;
    if (now - last < RELOAD_ONCE_MS) return false;
    store.setItem(RELOAD_KEY, String(now));
    return true;
  } catch {
    // no storage for this page: it cannot remember, so it does not reload
    return false;
  }
}

const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

export class StreamServer {
  /** @param {object} opts @param {string} opts.base the page's folder, where sw.js is */
  constructor({ base }) {
    this.base = base;
    this.token = hex(crypto.getRandomValues(new Uint8Array(16)));
    this.streams = new Map();
    /** `(streamId, fileIndex) => Promise<string>`: a subtitle file as SRT (set by core.js). */
    this.subtitleSrt = null;
    /** Ends both the worker and its open service worker response, one per stream. */
    this.conversions = new Map();
    this.listener = null;
    this.keepalive = null;
    this.debug = false;
  }

  /** Registers the worker and waits until it answers for this page. */
  async listen() {
    if (!('serviceWorker' in navigator)) throw new Error('This browser has no service workers, which Torflix needs to play video.');
    this.listener?.abort();
    this.listener = new AbortController();
    const { signal } = this.listener;
    const sw = navigator.serviceWorker;
    await sw.register(new URL('sw.js', this.base), { scope: this.base });
    await sw.ready;
    if (signal.aborted) return 0;
    if (!sw.controller) {
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          sw.removeEventListener('controllerchange', done);
          signal.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, 4000);
        sw.addEventListener('controllerchange', done);
        signal.addEventListener('abort', done);
      });
    }
    if (signal.aborted) return 0;
    // A forced reload (Ctrl+Shift+R) leaves the page without its worker for as long as it is
    // open: every video address would then answer "not found". A plain reload gets the worker
    // back, so do that once.
    if (!sw.controller && mayReload(sessionStorage, Date.now())) {
      location.reload();
      await new Promise(() => {});
    }
    sw.addEventListener('message', (event) => {
      if (event.data?.type !== 'tp-stream' || !event.ports[0]) return;
      this.#handle(event.data, event.ports[0]).catch((err) => {
        console.error('[stream] request failed:', err?.message ?? err);
        event.ports[0].postMessage({ type: 'end', error: 'failed' });
      });
    }, { signal });
    return 0;
  }

  register(stream) {
    this.streams.set(stream.id, { id: stream.id, file: stream.file, title: stream.title, positionBytes: 0, firstByteMs: null, requests: 0, lastRequestAt: 0, pending: new Set(), internal: new Set() });
    this.keepalive ??= setInterval(() => fetch(new URL('keepalive', this.base)).catch(() => {}), KEEPALIVE_MS);
  }

  unregister(id) {
    const s = this.streams.get(id);
    if (!s) return;
    for (const reader of s.pending) reader.cancel();
    for (const reader of s.internal) reader.cancel();
    this.conversions.get(id)?.();
    this.streams.delete(id);
    if (this.streams.size === 0) {
      clearInterval(this.keepalive);
      this.keepalive = null;
    }
  }

  status(id) {
    return this.streams.get(id) ?? null;
  }

  url(id, name) {
    const safe = encodeURIComponent(name.replace(/[^\p{L}\p{N}._-]+/gu, '_')).slice(0, 120) || 'media';
    return new URL(`s/${this.token}/${id}/${safe}`, this.base).href;
  }

  /** The same file for the converter's worker: its reads do not move the player's playhead. */
  internalUrl(id) {
    return new URL(`i/${this.token}/${id}/media`, this.base).href;
  }

  /** Converted audio of a stream; the player adds `?t=<seconds>&track=<n>`. */
  audioUrl(id) {
    return new URL(`a/${this.token}/${id}`, this.base).href;
  }

  subtitleUrl(id, fileIndex) {
    return new URL(`t/${this.token}/${id}/${fileIndex}.srt`, this.base).href;
  }

  async #handle({ url, method, range }, port) {
    const head = (status, headers = {}, extra = {}) => port.postMessage({ type: 'head', status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers }, body: false, ...extra });
    const { pathname, searchParams } = new URL(url);
    const m = /\/([stia])\/([0-9a-f]{32})\/(\d+)(?:\/([^/]*))?$/.exec(pathname);
    // Another tab's stream: the worker asks the next page.
    if (!m || m[2] !== this.token) return head(404, {}, { notMine: true });
    const stream = this.streams.get(Number(m[3]));
    if (m[1] === 't') return this.#subtitle(port, head, stream, m[4]);
    if (!stream || !stream.file || stream.file._destroyed) return head(404);
    if (method !== 'GET' && method !== 'HEAD') return head(405);
    if (m[1] === 'a') return this.#audio(port, head, stream, method, searchParams);
    const internal = m[1] === 'i';
    const pending = internal ? stream.internal : stream.pending;
    const file = stream.file;
    const length = file.length;
    const headers = { 'Accept-Ranges': 'bytes', 'Content-Type': contentType(file.path) };

    let start = 0;
    let end = length - 1;
    let status = 200;
    if (range) {
      const r = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      const bad = () => head(416, { 'Content-Range': `bytes */${length}` });
      if (!r || (r[1] === '' && r[2] === '')) return bad();
      if (r[1] === '') start = Math.max(0, length - Number(r[2]));
      else {
        start = Number(r[1]);
        if (r[2] !== '') end = Math.min(Number(r[2]), length - 1);
      }
      if (!Number.isFinite(start) || start >= length || start > end) return bad();
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${length}`;
    }
    headers['Content-Length'] = String(end - start + 1);
    if (method === 'HEAD' || length === 0) return head(status, headers);

    if (!internal) {
      stream.requests += 1;
      stream.lastRequestAt = Date.now();
      stream.positionBytes = start;
    }
    // The player opens a fresh request on every seek and abandons the old ones: drop the oldest.
    if (pending.size >= (internal ? MAX_PENDING_INTERNAL : MAX_PENDING_PER_STREAM)) pending.values().next().value?.cancel();

    const t0 = Date.now();
    const focus = new MovingFocus(file, internal ? INTERNAL_FOCUS_PRIORITY : undefined);
    focus.moveTo(start);
    const source = file[Symbol.asyncIterator]({ start, end });
    const iterator = typeof source.next === 'function' ? source : source[Symbol.asyncIterator]();
    let sent = 0;
    let closed = false;
    let reading = false;
    const reader = {
      cancel: () => {
        if (closed) return;
        closed = true;
        pending.delete(reader);
        focus.clear();
        if (typeof iterator.return === 'function') Promise.resolve(iterator.return()).catch(() => {});
        try {
          port.postMessage({ type: 'end' });
        } catch {
          // the worker let go of it
        }
        port.close();
      },
    };
    pending.add(reader);

    port.onmessage = async ({ data }) => {
      if (data.type === 'cancel') return reader.cancel();
      if (data.type !== 'pull' || closed || reading) return;
      reading = true;
      try {
        const { value, done } = await iterator.next();
        if (closed) return;
        if (done) return reader.cancel();
        if (sent === 0 && !internal) {
          stream.firstByteMs = Date.now() - t0;
          if (this.debug) console.log(`[stream] ${stream.id} ${start}-${end} first byte after ${stream.firstByteMs} ms`);
        }
        sent += value.length;
        focus.moveTo(start + sent);
        // A copy: the torrent's own buffer stays with the piece store.
        const bytes = value.slice().buffer;
        port.postMessage({ type: 'chunk', bytes }, [bytes]);
      } catch (err) {
        if (!closed) {
          closed = true;
          pending.delete(reader);
          focus.clear();
          port.postMessage({ type: 'end', error: err?.message ?? 'read failed' });
          port.close();
        }
      } finally {
        reading = false;
      }
    };
    port.postMessage({ type: 'head', status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers }, body: true });
  }

  /**
   * Converted audio from `t` seconds: starts a worker that converts and posts its AAC to the
   * service worker under a name made here. A new request for a stream (a seek) replaces the
   * running one; the player letting go of the audio ends it.
   */
  #audio(port, head, stream, method, params) {
    const headers = { 'Content-Type': 'audio/aac' };
    if (method === 'HEAD') return head(200, headers);
    const start = Math.min(Math.max(Number(params.get('t')) || 0, 0), 1e6);
    const track = Math.min(Math.max(Math.trunc(Number(params.get('track')) || 0), 0), 64);
    this.conversions.get(stream.id)?.();
    const conversion = hex(crypto.getRandomValues(new Uint8Array(8)));
    const worker = new Worker(new URL('audio-worker.js', this.base));
    const finish = () => {
      if (this.conversions.get(stream.id) !== finish) return;
      this.conversions.delete(stream.id);
      worker.terminate();
      try {
        port.postMessage({ type: 'end' });
      } catch {
        // the service worker let go of it
      }
      port.close();
    };
    this.conversions.set(stream.id, finish);
    worker.onmessage = ({ data }) => {
      if (data.error || (data.done && data.code < 0)) console.error(`[audio] conversion ended: ${data.error ?? data.code}`);
      // At the end of the file the worker closed the audio itself; this covers the rest.
      finish();
    };
    worker.onerror = (event) => {
      console.error(`[audio] the converter failed: ${event.message ?? 'could not start'}`);
      finish();
    };
    port.onmessage = ({ data }) => {
      if (data.type === 'cancel') finish();
    };
    // The service worker takes the audio's bytes from the worker's posts once it has this.
    port.postMessage({ type: 'head', status: 200, headers: { 'Cache-Control': 'no-store', ...headers }, body: true, conversion });
    worker.postMessage({ mode: 'convert', input: this.internalUrl(stream.id), push: new URL(`p/${this.token}/${conversion}`, this.base).href, start, track });
  }

  /** A subtitle file: empty if it never comes, since a subtitle never stops a video. */
  async #subtitle(port, head, stream, name) {
    const n = /^(\d+)\.srt$/.exec(name ?? '');
    if (!stream || !n || !this.subtitleSrt) return head(404);
    let text = '';
    try {
      text = await this.subtitleSrt(stream.id, Number(n[1]));
    } catch {
      // empty
    }
    const bytes = new TextEncoder().encode(text).buffer;
    port.postMessage({ type: 'head', status: 200, headers: { 'Content-Type': 'application/x-subrip; charset=utf-8', 'Cache-Control': 'no-store' }, body: true });
    port.onmessage = ({ data }) => {
      if (data.type !== 'pull') return;
      port.postMessage({ type: 'chunk', bytes }, [bytes]);
      port.postMessage({ type: 'end' });
      port.close();
    };
  }

  close() {
    this.listener?.abort();
    this.listener = null;
    for (const id of [...this.streams.keys()]) this.unregister(id);
    return Promise.resolve();
  }
}
