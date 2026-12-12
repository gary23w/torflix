// SPDX-License-Identifier: MIT OR Apache-2.0
export class Element {
  constructor(tag, textContent = '') {
    this.tag = tag;
    this.textContent = textContent;
    this.children = [];
    this.dataset = {};
    this.style = { setProperty() {} };
    this.attributes = new Map();
    this.events = {};
    const classes = new Set();
    this.classList = {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
      toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
    };
  }

  get firstChild() { return this.children[0]; }
  get isConnected() { return this.connected || this.parentElement?.isConnected === true; }
  append(child) { this.insertBefore(child, null); }
  insertBefore(child, anchor) {
    child.remove();
    this.children.splice(anchor ? this.children.indexOf(anchor) : this.children.length, 0, child);
    child.parentElement = this;
  }
  removeChild(child) {
    this.children.splice(this.children.indexOf(child), 1);
    child.parentElement = null;
    if (child.contains(document.activeElement)) document.activeElement = null;
  }
  remove() { this.parentElement?.removeChild(this); }
  contains(node) { return this === node || this.children.some((child) => child.contains(node)); }
  addEventListener(name, fn) { this.events[name] = fn; }
  setAttribute(name, value) { this.attributes.set(name, value); }
  getAttribute(name) { return this.attributes.get(name); }
  removeAttribute(name) { this.attributes.delete(name); }
  focus() { document.activeElement = this; }
  matches(selector) {
    const data = /^\[data-(\w+(?:-\w+)*)(?:="([^"]*)")?\]$/.exec(selector);
    if (data) {
      const key = data[1].replace(/-(\w)/g, (_all, letter) => letter.toUpperCase());
      return data[2] === undefined ? Object.hasOwn(this.dataset, key) : this.dataset[key] === data[2];
    }
    return selector.startsWith('.') ? this.classList.contains(selector.slice(1)) : this.tag === selector;
  }
  closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null; }
  querySelectorAll(selector) {
    return this.children.flatMap((child) => [child.matches(selector) ? child : null, ...child.querySelectorAll(selector)].filter(Boolean));
  }
  querySelector(selector) {
    return selector.split(' ').reduce((element, part) => element?.querySelectorAll(part)[0], this);
  }
}

globalThis.Node = Element;
globalThis.requestAnimationFrame = (callback) => setImmediate(callback);
globalThis.cancelAnimationFrame = clearImmediate;
globalThis.document = {
  activeElement: null,
  createElement: (tag) => new Element(tag),
  createElementNS: (_ns, tag) => new Element(tag),
  createTextNode: (text) => new Element('#text', text),
  getElementById: () => null,
};
