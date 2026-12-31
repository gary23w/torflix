// SPDX-License-Identifier: MIT OR Apache-2.0
// Small JSON files in the app's data folder, written atomically (temp file, then rename) so a
// crash mid-write never leaves a half-written queue or library behind.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const BUSY_RENAME = new Set(['EPERM', 'EACCES', 'EBUSY', 'EEXIST']);

export class JsonStore {
  /**
   * @param {string} file absolute path of the JSON file
   * @param {() => any} defaults what to use when the file is missing or unreadable
   */
  constructor(file, defaults) {
    this.file = file;
    this.defaults = defaults;
    this.problems = [];
    this.#chain = Promise.resolve();
  }

  #chain;

  /** Reads the file synchronously (start-up). Problems are kept in `problems`. */
  loadSync() {
    try {
      const text = fs.readFileSync(this.file, 'utf8');
      const value = JSON.parse(text);
      if (value === null || typeof value !== 'object') throw new Error('not an object');
      /** Whether the last load read a saved file (not the defaults). */
      this.loadedFromFile = true;
      return value;
    } catch (err) {
      if (err.code !== 'ENOENT') {
        this.problems.push(`${path.basename(this.file)} could not be read (${err.message}); using defaults.`);
      }
      return this.defaults();
    }
  }

  // A confirmed history removal must reach disk before success is reported.
  saveSync(value) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.' + process.pid + '.sync.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
      fs.renameSync(tmp, this.file);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  /** Writes the value; writes are serialized and atomic. */
  save(value, { strict = false } = {}) {
    const text = JSON.stringify(value, null, 2);
    const write = this.#chain.then(async () => {
      await fsp.mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      try {
        await fsp.writeFile(tmp, text, 'utf8');
        // A Windows file handle can briefly prevent replacement. Keep the old file until
        // rename succeeds, even if a lock outlasts the retries.
        for (let attempt = 0; ; attempt++) {
          try {
            await fsp.rename(tmp, this.file);
            break;
          } catch (err) {
            if (attempt === 3 || !BUSY_RENAME.has(err.code)) throw err;
            await delay(25 * (attempt + 1));
          }
        }
      } finally {
        await fsp.rm(tmp, { force: true }).catch(() => {});
      }
      return true;
    });
    this.#chain = write.catch((err) => {
      console.error(`[store] could not save ${this.file}: ${err.message}`);
      return false;
    });
    return strict ? write : this.#chain;
  }

  /** Resolves once every pending write is on disk (shutdown). */
  flush() {
    return this.#chain;
  }
}
