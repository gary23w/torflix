// SPDX-License-Identifier: MIT OR Apache-2.0
//
// What the shared services use of Node's `path`, `fs` and `process`, for the web app's bundle
// (tools/web/build.mjs points those imports here). Paths are only names of stored documents in
// a browser, and there is no disk to look at: nothing "exists".

export const sep = '/';
export const join = (...parts) => parts.filter((p) => typeof p === 'string' && p.length > 0).join('/').replace(/\/{2,}/g, '/');
export const basename = (p) => String(p).split(/[\\/]/).pop() ?? '';
export const dirname = (p) => String(p).split(/[\\/]/).slice(0, -1).join('/') || '/';
export const extname = (p) => /(\.[^./\\]*)$/.exec(basename(p))?.[1] ?? '';
export const isAbsolute = (p) => String(p).startsWith('/');
export const resolve = join;

export const existsSync = () => false;

// xml2js uses this for asynchronous XML parsing.
export const setImmediate = (fn, ...args) => setTimeout(fn, 0, ...args);

/** No programs to run in a browser: FFmpeg is never found (media-tools.js). */
export const spawn = () => {
  throw new Error('not available in a browser');
};

const path = { sep, join, basename, dirname, extname, isAbsolute, resolve };
export default { ...path, existsSync };

/** `process`, as much of it as the services read. */
export const process = {
  // WebTorrent's parts ask this to know they are not under Node (no listening port, no sockets).
  browser: true,
  env: {},
  argv: [],
  pid: 0,
  platform: 'web',
  versions: { node: null, chrome: /Chrom(?:e|ium)\/([\d.]+)/.exec(globalThis.navigator?.userAgent ?? '')?.[1] ?? null },
  getActiveResourcesInfo: () => [],
  nextTick: (fn, ...args) => queueMicrotask(() => fn(...args)),
};
