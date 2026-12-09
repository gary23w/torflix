// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The worker the web app's audio converter runs in (src/web/audio/tfaudio.c, as WebAssembly).
// One worker does one job and ends: say which audio tracks a video has (`probe`), or convert
// one of them to AAC from a position (`convert`). Stopping a conversion is ending its worker.
//
// The converter reads and writes as a program does, a call at a time, and a page has nothing
// of that kind: so both go through requests that wait for their answer, which a worker may
// make, to addresses the service worker answers (sw.js):
//
//   reading   byte ranges of the video, from the page that holds the torrent (the same
//             address the app's own readers use on a computer); a megabyte at a time, the
//             last few kept
//   writing   each piece of AAC is posted to the service worker, which hands it to the
//             player's audio element and answers only when the player wants more. That wait
//             is what keeps the converter no further ahead than the player has room for.

/* global TfAudio */
importScripts('tfaudio.js');

const CHUNK = 1024 * 1024;
const KEPT_CHUNKS = 6;

self.onmessage = async ({ data }) => {
  const { mode, input, push, start = 0, track = 0 } = data;
  try {
    const head = new XMLHttpRequest();
    head.open('HEAD', input, false);
    head.send();
    const size = Number(head.getResponseHeader('Content-Length'));
    if (head.status !== 200 || !(size > 0)) throw new Error('the video is not open');

    /** Chunks of the file by their first byte, the most recently used last. */
    const kept = new Map();
    const chunkAt = (base) => {
      let chunk = kept.get(base);
      if (chunk) {
        kept.delete(base);
        kept.set(base, chunk);
        return chunk;
      }
      const xhr = new XMLHttpRequest();
      xhr.open('GET', input, false);
      xhr.responseType = 'arraybuffer';
      xhr.setRequestHeader('Range', `bytes=${base}-${Math.min(base + CHUNK, size) - 1}`);
      xhr.send();
      if (xhr.status !== 206 && xhr.status !== 200) return null;
      chunk = new Uint8Array(xhr.response);
      kept.set(base, chunk);
      if (kept.size > KEPT_CHUNKS) kept.delete(kept.keys().next().value);
      return chunk;
    };

    const module = await TfAudio({
      tfRead(pos, ptr, len) {
        let done = 0;
        while (done < len && pos + done < size) {
          const at = pos + done;
          const base = Math.floor(at / CHUNK) * CHUNK;
          let chunk;
          try {
            chunk = chunkAt(base);
          } catch {
            chunk = null;
          }
          if (!chunk) return done > 0 ? done : -1;
          const n = Math.min(len - done, chunk.length - (at - base));
          if (n <= 0) break;
          module.HEAPU8.set(chunk.subarray(at - base, at - base + n), ptr + done);
          done += n;
        }
        return done;
      },
      tfWrite(ptr, len) {
        const bytes = module.HEAPU8.slice(ptr, ptr + len);
        for (;;) {
          const xhr = new XMLHttpRequest();
          try {
            xhr.open('POST', push, false);
            xhr.send(bytes);
          } catch {
            return -1;
          }
          if (xhr.status === 200) return 0;
          // 202: the player has not asked for more yet. Anything else: it is gone.
          if (xhr.status !== 202) return -1;
        }
      },
    });

    const opened = module._tf_open(size);
    if (opened < 0) throw new Error(`the video could not be read (${opened})`);
    if (mode === 'probe') {
      self.postMessage({ probe: JSON.parse(module.UTF8ToString(module._tf_probe())) });
    } else {
      const code = module._tf_convert(track, start);
      if (code === 0) {
        const end = new XMLHttpRequest();
        end.open('POST', `${push}?end=1`, false);
        end.send();
      }
      self.postMessage({ done: true, code });
    }
  } catch (err) {
    self.postMessage({ error: err?.message ?? String(err) });
  }
  self.close();
};
