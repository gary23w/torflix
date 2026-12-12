// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The web app's JsonStore (in place of src/main/store.js): the same small JSON documents
// (settings, library, queue, lookup caches), kept in the browser's localStorage under the name
// of the file they are on the desktop. localStorage reads synchronously, as start-up expects.

const PREFIX = 'torflix:';
const SAVED = Promise.resolve();

export class JsonStore {
  /**
   * @param {string} file the path the desktop would use; here only a name
   * @param {() => any} defaults what to use when nothing is stored or it is unreadable
   */
  constructor(file, defaults) {
    this.file = file;
    this.key = PREFIX + file;
    this.defaults = defaults;
    this.problems = [];
  }

  loadSync() {
    let text = null;
    try {
      text = localStorage.getItem(this.key);
    } catch {
      // storage is blocked (private mode, a policy): run on defaults
    }
    if (text === null) return this.defaults();
    try {
      const value = JSON.parse(text);
      if (value === null || typeof value !== 'object') throw new Error('not an object');
      return value;
    } catch (err) {
      this.problems.push(`${this.file} could not be read (${err.message}); using defaults.`);
      return this.defaults();
    }
  }

  saveSync(value) {
    localStorage.setItem(this.key, JSON.stringify(value));
  }

  save(value) {
    try {
      this.saveSync(value);
    } catch (err) {
      // Over the browser's quota (about 5 MB an origin): the lookup caches are the large ones,
      // and they are only caches.
      console.error(`[store] could not save ${this.file}: ${err.message}`);
    }
    return Promise.resolve();
  }

  flush() {
    return SAVED;
  }
}
