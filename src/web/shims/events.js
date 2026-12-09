// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Node's EventEmitter for the web app's bundle: the part of it the services and WebTorrent use.
// A plain function with a prototype, not a class: some of WebTorrent's older dependencies
// inherit from it the old way (`EventEmitter.call(this)`), which a class refuses.

const LISTENERS = Symbol('listeners');

/** The emitter's listeners by event name; made on first use, since not every heir calls the constructor. */
const mapOf = (emitter) => (emitter[LISTENERS] ??= new Map());

export function EventEmitter() {
  this[LISTENERS] = new Map();
}

function add(emitter, name, fn, { once = false, first = false } = {}) {
  if (typeof fn !== 'function') throw new TypeError('The listener must be a function.');
  const map = mapOf(emitter);
  // As in Node, before it is added. WebTorrent's streams start flowing when they hear of a
  // `data` listener this way; without it nothing a peer or a tracker sends is ever read.
  if (name !== 'newListener' && map.has('newListener')) emitter.emit('newListener', name, fn);
  const list = map.get(name) ?? [];
  // A copy on every change: a listener removed while an event is delivered still hears it.
  const item = { fn, once };
  map.set(name, first ? [item, ...list] : [...list, item]);
  return emitter;
}

Object.assign(EventEmitter.prototype, {
  on(name, fn) {
    return add(this, name, fn);
  },
  addListener(name, fn) {
    return add(this, name, fn);
  },
  once(name, fn) {
    return add(this, name, fn, { once: true });
  },
  prependListener(name, fn) {
    return add(this, name, fn, { first: true });
  },
  prependOnceListener(name, fn) {
    return add(this, name, fn, { once: true, first: true });
  },
  off(name, fn) {
    return this.removeListener(name, fn);
  },
  removeListener(name, fn) {
    const map = mapOf(this);
    const list = map.get(name);
    if (!list) return this;
    const at = list.findLastIndex((l) => l.fn === fn || l.fn.listener === fn);
    if (at < 0) return this;
    const next = list.filter((_, i) => i !== at);
    if (next.length > 0) map.set(name, next);
    else map.delete(name);
    if (name !== 'removeListener' && map.has('removeListener')) this.emit('removeListener', name, fn);
    return this;
  },
  removeAllListeners(name) {
    if (name === undefined) mapOf(this).clear();
    else mapOf(this).delete(name);
    return this;
  },
  emit(name, ...args) {
    const list = mapOf(this).get(name);
    if (!list || list.length === 0) {
      // As in Node: an error nobody listens for is thrown.
      if (name === 'error') throw args[0] instanceof Error ? args[0] : new Error(`Unhandled error: ${args[0]}`);
      return false;
    }
    for (const item of list) {
      if (item.once) this.removeListener(name, item.fn);
      item.fn.apply(this, args);
    }
    return true;
  },
  listeners(name) {
    return (mapOf(this).get(name) ?? []).map((l) => l.fn);
  },
  rawListeners(name) {
    return this.listeners(name);
  },
  listenerCount(name) {
    return mapOf(this).get(name)?.length ?? 0;
  },
  eventNames() {
    return [...mapOf(this).keys()];
  },
  setMaxListeners() {
    return this;
  },
  getMaxListeners() {
    return Infinity;
  },
});

/** A promise of the next `name` event's arguments; rejects on `error`. */
export function once(emitter, name) {
  return new Promise((resolve, reject) => {
    const onEvent = (...args) => {
      emitter.removeListener('error', onError);
      resolve(args);
    };
    const onError = (err) => {
      emitter.removeListener(name, onEvent);
      reject(err);
    };
    emitter.once(name, onEvent);
    if (name !== 'error') emitter.once('error', onError);
  });
}

EventEmitter.EventEmitter = EventEmitter;
EventEmitter.once = once;
export default EventEmitter;
