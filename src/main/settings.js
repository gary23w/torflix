// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Settings: the same shape as TorrentPlayer's settings.json (schema version 4), minus the parts
// this Electron build does not implement (SOCKS5, WireGuard, FFmpeg). Loaded once at start-up,
// validated field by field, and saved on every change. Secrets never live here.

import { EventEmitter } from 'node:events';
import path from 'node:path';
import { audioLanguageName } from '../shared/languages.js';
import { INDEX_PROVIDERS, indexEnabled } from '../shared/index-providers.js';
import { JsonStore } from './store.js';

export const SCHEMA_VERSION = 4;
const SPEED_RANGE = [0.5, 3];
const MAX_RATE_KIB = 1024 * 1024;
const PEER_LIMIT_RANGE = [5, 500];
const MAX_DOWNLOADS = 100;
const SEED_RATIO_RANGE = [0, 100];
const SEED_TIME_RANGE_MINUTES = [0, 525_600];
const CACHE_LIMIT_RANGE_GB = [1, 100_000];
const CLEANUP_RANGE_DAYS = [1, 3650];
const RESULTS_RANGE = [10, 500];
const LISTEN_PORT_MIN = 1024;
const MAX_TEXT = 1024;

export function defaultSettings() {
  return {
    version: SCHEMA_VERSION,
    playback: {
      defaultSpeed: 1,
      autoplayNext: true,
      resumePosition: true,
      optimizeQueue: false,
      keepCourseOrder: true,
      subtitlesByDefault: false,
      switchDeadCopies: true,
      prebufferTitles: false,
    },
    storage: {
      downloadDir: null,
      cacheLimitGb: null,
      cleanupAfterDays: null,
      offlineRetention: 'temporary',
      cleanWatchedOnLowSpace: false,
    },
    bandwidth: {
      downloadLimitKib: 0,
      uploadLimitKib: 0,
      seedAfterWatching: false,
      sharingSwitchedOn: false,
      seedRatioTarget: 2,
      seedTimeLimitMinutes: 0,
      peerLimit: 40,
      maxDownloads: 0,
    },
    search: {
      hideAdult: true,
      audioLanguage: '',
      ...Object.fromEntries(INDEX_PROVIDERS.map(({ key }) => [key, indexEnabled(undefined, key)])),
      preloadTopResult: false,
      prefetchResults: false,
      resultsPerSearch: 100,
    },
    network: {
      incomingPeers: { enabled: false, port: 0, upnp: false },
      vpnHintDismissed: false,
      // Share to TVs (share.js): a media server VLC on an Apple TV finds on this network.
      shareOnLan: false,
      phoneRemote: false,
    },
    browse: {
      enabled: true,
      fetchInfo: true,
      region: 'US',
      // The Torflix metadata service (meta/); empty asks Wikipedia, Wikidata and TVmaze directly.
      metaService: 'https://torflix-meta.vercel.app',
    },
    // The bridge (bridge.js): this computer fetches torrents for members watching in a browser
    // tab, within these allowances. On a computer it is switched on once, with a notice
    // (`switchedOn` records it). Android and the Raspberry Pi are not bridges, and a store's
    // edition waits for its owner to switch it on.
    bridge: {
      enabled: false,
      switchedOn: false,
      // Most it downloads for others in a day, and for any one member of them.
      dailyGb: 20,
      memberGb: 4,
      // Most disk held by what it fetched for others; the one unused longest goes first.
      diskGb: 20,
      // Also listen for tabs over QUIC (quic.js), on this UDP port. A computer only.
      quic: true,
      quicPort: 46881,
      // Set by Torflix for Android before 0.37.0, which made a TV's allowances small once. Nothing
      // reads it now; it stays so that saved settings keep it.
      sized: false,
    },
    community: {
      // The Torflix community service (social/); empty turns Community off. Nothing is asked
      // of it until the member makes an account.
      service: 'https://torflix-social.vercel.app',
    },
    advanced: {
      debugOverlay: true,
      // Folder with ffmpeg and ffprobe (or its bin folder); null looks on PATH.
      ffmpegDir: null,
    },
  };
}

/** Settings whose change applies only after a restart. */
const RESTART_REQUIRED = ['storage.downloadDir', 'network.incomingPeers.enabled', 'network.incomingPeers.port', 'network.incomingPeers.upnp'];

const isBool = (v) => typeof v === 'boolean';
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isInt = (v) => Number.isInteger(v);
const inRange = (v, [lo, hi]) => isNum(v) && v >= lo && v <= hi;

export function checkFolder(dir) {
  if (typeof dir !== 'string' || dir.length === 0 || dir.length > MAX_TEXT || /[\p{Cc}]/u.test(dir)) {
    return 'Enter a folder path.';
  }
  if (dir.startsWith('\\\\?\\') || dir.startsWith('\\\\.\\')) return 'Device paths are not supported; choose a normal folder.';
  if (!path.isAbsolute(dir)) return 'Enter a full path (for example D:\\Lectures or /home/me/Lectures).';
  const parts = dir.split(/[\\/]+/).filter(Boolean);
  if (parts.some((p) => p === '.' || p === '..')) return 'The path cannot contain "." or "..".';
  const normal = parts.filter((p) => !/^[A-Za-z]:$/.test(p));
  if (normal.length === 0) return 'Choose a folder, not the root of a drive.';
  return null;
}

/** Field errors for a full settings object, as `{ field, message }`. */
export function problems(s) {
  const errors = [];
  const push = (field, message) => errors.push({ field, message });
  if (!inRange(s.playback.defaultSpeed, SPEED_RANGE)) push('playback.defaultSpeed', 'Choose a speed between 0.5× and 3×.');
  for (const key of ['autoplayNext', 'resumePosition', 'optimizeQueue', 'keepCourseOrder', 'subtitlesByDefault', 'switchDeadCopies', 'prebufferTitles']) {
    if (!isBool(s.playback[key])) push(`playback.${key}`, 'On or off.');
  }
  if (s.storage.downloadDir !== null) {
    const m = checkFolder(s.storage.downloadDir);
    if (m) push('storage.downloadDir', m);
  }
  if (s.storage.cacheLimitGb !== null && !(isInt(s.storage.cacheLimitGb) && inRange(s.storage.cacheLimitGb, CACHE_LIMIT_RANGE_GB))) {
    push('storage.cacheLimitGb', 'Choose a limit between 1 GB and 100 000 GB, or unlimited.');
  }
  if (s.storage.cleanupAfterDays !== null && !(isInt(s.storage.cleanupAfterDays) && inRange(s.storage.cleanupAfterDays, CLEANUP_RANGE_DAYS))) {
    push('storage.cleanupAfterDays', 'Choose between 1 and 3650 days, or never.');
  }
  for (const key of ['downloadLimitKib', 'uploadLimitKib']) {
    if (!(isInt(s.bandwidth[key]) && s.bandwidth[key] >= 0 && s.bandwidth[key] <= MAX_RATE_KIB)) push(`bandwidth.${key}`, 'The largest limit is 1 GiB/s.');
  }
  if (!isBool(s.bandwidth.seedAfterWatching)) push('bandwidth.seedAfterWatching', 'On or off.');
  if (!inRange(s.bandwidth.seedRatioTarget, SEED_RATIO_RANGE)) push('bandwidth.seedRatioTarget', 'Choose a ratio between 0 and 100 (0 keeps seeding).');
  if (!(isInt(s.bandwidth.seedTimeLimitMinutes) && inRange(s.bandwidth.seedTimeLimitMinutes, SEED_TIME_RANGE_MINUTES))) {
    push('bandwidth.seedTimeLimitMinutes', 'Choose up to 525600 minutes (one year), or 0 for no time limit.');
  }
  if (!(isInt(s.bandwidth.peerLimit) && inRange(s.bandwidth.peerLimit, PEER_LIMIT_RANGE))) push('bandwidth.peerLimit', 'Choose between 5 and 500 peers.');
  if (!(isInt(s.bandwidth.maxDownloads) && s.bandwidth.maxDownloads >= 0 && s.bandwidth.maxDownloads <= MAX_DOWNLOADS)) {
    push('bandwidth.maxDownloads', 'Choose up to 100 downloads, or 0 for no limit.');
  }
  for (const key of ['hideAdult', ...INDEX_PROVIDERS.map((provider) => provider.key)]) {
    if (!isBool(s.search[key])) push(`search.${key}`, 'On or off.');
  }
  if (s.search.audioLanguage !== '' && (typeof s.search.audioLanguage !== 'string' || !audioLanguageName(s.search.audioLanguage))) {
    push('search.audioLanguage', 'Choose an audio language or Any language.');
  }
  if (!isBool(s.search.preloadTopResult)) push('search.preloadTopResult', 'On or off.');
  if (!isBool(s.search.prefetchResults)) push('search.prefetchResults', 'On or off.');
  if (!(isInt(s.search.resultsPerSearch) && inRange(s.search.resultsPerSearch, RESULTS_RANGE))) push('search.resultsPerSearch', 'Choose between 10 and 500 results.');
  if (!['temporary', 'permanent'].includes(s.storage.offlineRetention)) {
    push('storage.offlineRetention', 'Choose Temporary or Permanent.');
  }
  if (!isBool(s.storage.cleanWatchedOnLowSpace)) push('storage.cleanWatchedOnLowSpace', 'On or off.');
  const ip = s.network.incomingPeers;
  if (!isBool(ip.enabled)) push('network.incomingPeers.enabled', 'On or off.');
  if (!isBool(ip.upnp)) push('network.incomingPeers.upnp', 'On or off.');
  if (!(isInt(ip.port) && ip.port >= 0 && ip.port <= 65535 && (ip.port === 0 || ip.port >= LISTEN_PORT_MIN))) {
    push('network.incomingPeers.port', 'Choose a port between 1024 and 65535, or 0 for a random one.');
  }
  if (!isBool(s.network.vpnHintDismissed)) push('network.vpnHintDismissed', 'On or off.');
  if (!isBool(s.network.shareOnLan)) push('network.shareOnLan', 'On or off.');
  if (!isBool(s.network.phoneRemote)) push('network.phoneRemote', 'On or off.');
  if (!isBool(s.browse.enabled)) push('browse.enabled', 'On or off.');
  if (!isBool(s.browse.fetchInfo)) push('browse.fetchInfo', 'On or off.');
  if (!(typeof s.browse.region === 'string' && /^[A-Z]{2}$/.test(s.browse.region))) push('browse.region', 'Use a two-letter country code, for example US or GB.');
  if (!(typeof s.browse.metaService === 'string' && (s.browse.metaService === '' || /^(https:\/\/[a-z0-9.-]+|http:\/\/127\.0\.0\.1)(:\d{1,5})?(\/[\w.\-/]*)?$/i.test(s.browse.metaService)) && s.browse.metaService.length <= 200)) {
    push('browse.metaService', 'Enter the address of a Torflix metadata service (https://…), or leave it empty.');
  }
  if (!(typeof s.community.service === 'string' && (s.community.service === '' || /^(https:\/\/[a-z0-9.-]+|http:\/\/127\.0\.0\.1)(:\d{1,5})?(\/[\w.\-/]*)?$/i.test(s.community.service)) && s.community.service.length <= 200)) {
    push('community.service', 'Enter the address of a Torflix community service (https://…), or leave it empty.');
  }
  if (!isBool(s.bridge.enabled)) push('bridge.enabled', 'On or off.');
  if (!(isInt(s.bridge.dailyGb) && inRange(s.bridge.dailyGb, [1, 1000]))) push('bridge.dailyGb', 'Choose between 1 and 1000 GB a day.');
  if (!(isInt(s.bridge.memberGb) && inRange(s.bridge.memberGb, [1, 1000]))) push('bridge.memberGb', 'Choose between 1 and 1000 GB a day.');
  if (!(isInt(s.bridge.diskGb) && inRange(s.bridge.diskGb, [1, 10000]))) push('bridge.diskGb', 'Choose between 1 and 10000 GB.');
  if (!isBool(s.bridge.quic)) push('bridge.quic', 'On or off.');
  if (!(isInt(s.bridge.quicPort) && inRange(s.bridge.quicPort, [1024, 65535]))) push('bridge.quicPort', 'Choose a port between 1024 and 65535.');
  if (!isBool(s.advanced.debugOverlay)) push('advanced.debugOverlay', 'On or off.');
  if (s.advanced.ffmpegDir !== null) {
    const m = checkFolder(s.advanced.ffmpegDir);
    if (m) push('advanced.ffmpegDir', m);
  }
  return errors;
}

/** Deep-merges `patch` into a copy of `base`, keeping only keys the defaults know. */
function merge(base, patch, template, prefix, changed) {
  const out = { ...base };
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return out;
  for (const key of Object.keys(template)) {
    if (!(key in patch)) continue;
    const field = prefix ? `${prefix}.${key}` : key;
    const t = template[key];
    if (t !== null && typeof t === 'object' && !Array.isArray(t)) {
      out[key] = merge(base[key] ?? {}, patch[key], t, field, changed);
    } else if (patch[key] !== base[key]) {
      out[key] = patch[key];
      changed.push(field);
    }
  }
  return out;
}

/** Fills missing fields from the defaults and drops unknown ones. */
function normalize(raw) {
  const changed = [];
  const merged = merge(defaultSettings(), raw, defaultSettings(), '', changed);
  merged.version = SCHEMA_VERSION;
  return merged;
}

/**
 * What a store edition (the Microsoft Store package; the Google Play build) fixes, and the
 * reason Settings gives. Those editions have no adult categories and no Torflix Social; the
 * direct downloads keep both as ordinary settings.
 */
export const STORE_LOCKS = Object.freeze({
  'search.hideAdult': { value: true, reason: 'Adult categories stay hidden in this edition.' },
  'community.service': { value: '', reason: 'Torflix Social is not part of this edition.' },
});

const getField = (s, field) => field.split('.').reduce((o, key) => o?.[key], s);
function setField(s, field, value) {
  const keys = field.split('.');
  const last = keys.pop();
  keys.reduce((o, key) => o[key], s)[last] = value;
}

/** Resets invalid fields to their defaults; returns a note per fix. */
function sanitize(s) {
  const fixes = [];
  const d = defaultSettings();
  for (const p of problems(s)) {
    const [section, key, sub] = p.field.split('.');
    if (sub) s[section][key][sub] = d[section][key][sub];
    else s[section][key] = d[section][key];
    fixes.push(`${p.field} was invalid and was reset`);
  }
  return fixes;
}

export class SettingsStore extends EventEmitter {
  /**
   * @param {string} dataDir the app's data folder
   * @param {string} defaultDownloadDir used when none is chosen
   * @param {object} [opts]
   * @param {boolean} [opts.shareAfterWatching] on a computer: sharing after watching is
   *   switched on, once. An installation that had it off is told so at this start.
   * @param {boolean} [opts.usedBefore] Torflix ran here before, though it saved no settings
   * @param {boolean} [opts.bridge] on a computer: the bridge is switched on, once, and says so
   * @param {boolean} [opts.managedVolume] use the Android volume selected for this run
   * @param {Record<string, {value: any, reason: string}>} [opts.locks] settings this edition
   *   fixes (STORE_LOCKS): they hold `value` whatever the file says, and a change is refused
   */
  constructor(dataDir, defaultDownloadDir, { shareAfterWatching = false, usedBefore = false, bridge = false, managedVolume = false, locks = {} } = {}) {
    super();
    this.store = new JsonStore(path.join(dataDir, 'settings.json'), defaultSettings);
    this.defaultDownloadDir = defaultDownloadDir;
    this.locks = locks;
    const loaded = this.store.loadSync();
    const existed = usedBefore || this.store.loadedFromFile === true;
    this.settings = normalize(loaded);
    this.loadProblems = [...this.store.problems, ...sanitize(this.settings)];
    for (const [field, { value }] of Object.entries(this.locks)) setField(this.settings, field, value);
    let migrated = false;
    if (shareAfterWatching && !this.settings.bandwidth.sharingSwitchedOn) {
      const b = this.settings.bandwidth;
      if (existed && !b.seedAfterWatching) {
        this.loadProblems.push('Torflix now keeps sharing a video after you watched it, until it has uploaded twice what it downloaded: that is how people watching in a browser get it. To stop that, turn off "Keep sharing after watching" in Settings → Bandwidth and seeding.');
      }
      b.seedAfterWatching = true;
      b.sharingSwitchedOn = true;
      migrated = true;
    }
    if (bridge && !this.settings.bridge.switchedOn) {
      // Said on a first run too: this fetches what other people chose.
      this.loadProblems.push(`This Torflix is now a bridge: for members of Torflix Social watching in a browser, who cannot reach ordinary peers, it fetches the torrent they ask for and passes it on, up to ${this.settings.bridge.dailyGb} GB a day. Your connection downloads and uploads what they chose. To stop that, or change the allowance, see Settings → Bridge.`);
      this.settings.bridge.enabled = true;
      this.settings.bridge.switchedOn = true;
      migrated = true;
    }
    // A delayed migration write could replace a later, synchronous Settings edit.
    if (migrated && !this.loadProblems.some((problem) => problem.endsWith('was reset')) && !this.store.problems.length) {
      try {
        this.store.saveSync(this.settings);
      } catch {
        this.loadProblems.push('Torflix could not save the updated settings.');
      }
    }
    this.startupValues = new Map(RESTART_REQUIRED.map((field) => [field, this.#restartValue(this.settings, field)]));
    this.restartRequired = new Set();
    this.revision = 0;
    // The folder used this run; a change applies after a restart.
    this.activeDownloadDir = managedVolume ? defaultDownloadDir : this.settings.storage.downloadDir ?? defaultDownloadDir;
  }

  #restartValue(settings, field) {
    if (field === 'storage.downloadDir') return settings.storage.downloadDir ?? this.defaultDownloadDir;
    return getField(settings, field);
  }

  /** The settings and what the Settings page needs to explain them. */
  view() {
    return {
      revision: this.revision,
      settings: structuredClone(this.settings),
      warnings: [...this.loadProblems, ...this.warnings()],
      restartRequired: [...this.restartRequired],
      defaultDownloadDir: this.defaultDownloadDir,
      activeDownloadDir: this.activeDownloadDir,
      ...(Object.keys(this.locks).length > 0 ? { lockedFields: Object.keys(this.locks) } : {}),
    };
  }

  warnings() {
    const w = [];
    const ip = this.settings.network.incomingPeers;
    if (ip.enabled && !this.settings.network.vpnHintDismissed) {
      w.push('Incoming connections expose your address to more peers; use a VPN if that matters to you.');
    }
    return w;
  }

  /**
   * Applies a partial update. Throws `{ fieldErrors }` when a field is invalid; nothing is
   * saved then. Returns the new view.
   */
  update(patch) {
    const changed = [];
    const next = merge(this.settings, patch, defaultSettings(), '', changed);
    next.version = SCHEMA_VERSION;
    const errors = problems(next);
    for (const [field, { value, reason }] of Object.entries(this.locks)) {
      if (getField(next, field) !== value) errors.push({ field, message: reason });
    }
    if (errors.length > 0) {
      const err = new Error('Some settings are invalid.');
      err.fieldErrors = errors;
      throw err;
    }
    const previous = this.settings;
    this.store.saveSync(next);
    this.settings = next;
    this.revision++;
    for (const field of changed) {
      if (!this.startupValues.has(field)) continue;
      // Startup recovery can replace an unavailable folder after loading settings.
      const active = field === 'storage.downloadDir' ? this.activeDownloadDir : this.startupValues.get(field);
      if (this.#restartValue(next, field) === active) this.restartRequired.delete(field);
      else this.restartRequired.add(field);
    }
    this.loadProblems = [];
    if (changed.length > 0) this.emit('change', this.settings, previous, changed);
    return this.view();
  }

  flush() {
    return this.store.flush();
  }
}
