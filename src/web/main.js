// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Torflix in a browser tab: `window.tp` for the page, with nothing behind it but the page
// itself. On the desktop the commands cross to the main process (src/preload/preload.cjs) and
// on a TV to a Node backend (src/android/tp-shim.js); here the services run in this tab
// (core.js), so a command is a function call and an event a callback. The commands, their
// checks and their errors are the same ones (src/main/commands.js).
//
// Loaded before the app's modules. `window.tp` is there at once; commands wait for the engine
// and the service worker to start.

import './fetch.js';
import { createCore } from './core.js';
import { createCommands, invokeCommand } from '../main/commands.js';

const base = new URL('./', location.href).href;

/** Event subscribers by event name. */
const subscribers = new Map();
/** What crosses to the page is a copy, as it is over IPC: the page may change what it gets. */
const copy = (value) => (value === undefined || value === null ? value : structuredClone(value));
const send = (name, payload) => {
  const data = copy(payload);
  for (const callback of subscribers.get(name) ?? []) {
    try {
      callback(data);
    } catch (err) {
      console.error(`[tp] ${name} subscriber failed:`, err);
    }
  }
};

const started = (async () => {
  const ctx = await createCore({ send, version: process.env.TORFLIX_VERSION, base });
  const commands = createCommands(ctx, {
    version: process.env.TORFLIX_VERSION,
    // No folders in a browser: the page hides these.
    chooseFolder: async () => null,
    openPath: async () => false,
    openExternal: async (url) => {
      window.open(url, '_blank', 'noopener,noreferrer');
    },
  });
  ctx.onRendererReady = () => {
    ctx.rendererReady = true;
  };
  ctx.startBackground();
  // Served from this computer (tools/web/serve.mjs): the services, to look at from the console.
  if (/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) window.__torflix = ctx;
  // Leaving the page: tell the trackers and peers, so the swarm does not wait for a timeout.
  addEventListener('pagehide', () => ctx.engine.client?.destroy?.());
  return commands;
})();
started.catch((err) => console.error('[tp] start-up failed:', err));

async function invoke(name, args) {
  let r;
  try {
    r = await invokeCommand(await started, name, args);
  } catch (err) {
    r = { ok: false, error: { kind: 'engine', message: err?.message ?? 'Torflix could not start in this browser.', fieldErrors: null } };
  }
  if (r.ok !== true) {
    const err = new Error(r.error?.message ?? 'Something went wrong.');
    err.kind = r.error?.kind ?? 'internal';
    err.fieldErrors = r.error?.fieldErrors ?? null;
    throw err;
  }
  return copy(r.value);
}

// The same list as preload.cjs; an unknown name is answered by invokeCommand.
const api = new Proxy(
  {
    platform: 'web',
    on(name, callback) {
      if (!subscribers.has(name)) subscribers.set(name, new Set());
      subscribers.get(name).add(callback);
      return () => subscribers.get(name)?.delete(callback);
    },
  },
  // `then` stays undefined: the object is not a promise.
  { get: (target, name) => (name in target || typeof name !== 'string' || name === 'then' ? target[name] : (...args) => invoke(name, args)) },
);

Object.defineProperty(window, 'tp', { value: api, writable: false, configurable: false });
