// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The web app's media tools: what src/main/media-tools.js is on a computer, where FFmpeg is a
// program the user installed. Here the same decoders come with the site, compiled to
// WebAssembly (src/web/audio/tfaudio.c), and run in a worker (audio-worker.js): one to say
// which audio tracks a video has, one per conversion (started by stream-server.js).
//
// A site built without them (tools/web/build-audio.sh was not run) says so, and videos with
// Dolby or DTS sound play silent with the usual notice.

import { audioTracks } from '../main/media-tools.js';

const PROBE_TIMEOUT_MS = 60_000;
/** FFmpeg's version the converter is built from (tools/web/build-audio.sh). */
const FFMPEG_VERSION = '6.0.1';
const NAME = 'built in (WebAssembly)';

export class MediaTools {
  /** @param {object} opts @param {string} opts.base the page's folder, where the converter is */
  constructor({ base }) {
    this.base = base;
    this.found = null;
    this.onChange = null;
  }

  /** `{ ffmpeg, ffprobe, version, dir }`, as on a computer: names when the converter is there, else null. */
  tools() {
    this.found ??= fetch(new URL('tfaudio.wasm', this.base), { method: 'HEAD' })
      .then((res) => res.ok && typeof Worker === 'function' && typeof WebAssembly === 'object')
      .catch(() => false)
      .then((there) => ({ ffmpeg: there ? NAME : null, ffprobe: there ? NAME : null, version: there ? FFMPEG_VERSION : null, dir: null }));
    return this.found;
  }

  /** The audio tracks of a stream, read through its internal address; null if unknown. */
  async probeAudio(url) {
    const { ffprobe } = await this.tools();
    if (!ffprobe) return null;
    const worker = new Worker(new URL('audio-worker.js', this.base));
    try {
      const probe = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('the audio check timed out')), PROBE_TIMEOUT_MS);
        worker.onmessage = ({ data }) => {
          clearTimeout(timer);
          if (data.probe) resolve(data.probe);
          else reject(new Error(data.error ?? 'the audio check failed'));
        };
        worker.onerror = (event) => {
          clearTimeout(timer);
          reject(new Error(event.message ?? 'the converter could not start'));
        };
        worker.postMessage({ mode: 'probe', input: url });
      });
      return audioTracks(probe);
    } finally {
      worker.terminate();
    }
  }

  async status() {
    const t = await this.tools();
    return { ffmpeg: t.ffmpeg, ffprobe: t.ffprobe, version: t.version, dir: t.dir };
  }
}
