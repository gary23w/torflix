// SPDX-License-Identifier: MIT OR Apache-2.0
// The Settings page: playback, storage, bandwidth and seeding, search, network, advanced, about.

import { h, replace, icon, ICONS, prefersReducedMotion } from '../lib/dom.js';
import { ChoiceField, choosingWithin } from '../lib/choice-menu.js';
import { formatBytes } from '../../shared/format.js';
import { AUDIO_LANGUAGE_CHOICES } from '../../shared/languages.js';
import { INDEX_PROVIDERS, indexEnabled } from '../../shared/index-providers.js';
import { WatchSyncView } from './watch-sync.js';

const GROUPS = [
  ['All', ICONS.browse, []],
  ['Playback', ICONS.player, ['Playback']],
  ['Downloads & storage', ICONS.download, ['Storage', 'Bandwidth and seeding']],
  ['Search', ICONS.search, ['Search', 'Browse']],
  ['Connectivity', ICONS.external, ['Continue watching sync', 'Phone remote', 'Network', 'Share to TVs', 'Bridge', 'Social']],
  ['About', ICONS.info, ['About', 'Advanced']],
];

/** What turning the metadata service back on sets (the main process' default). */
const DEFAULT_META_SERVICE = 'https://torflix-meta.vercel.app';
const DEFAULT_COMMUNITY_SERVICE = 'https://torflix-social.vercel.app';
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const fieldId = (field) => 'setting-' + field.replaceAll('.', '-');
const pairingTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function settingFields(patch, prefix = '') {
  return Object.entries(patch).flatMap(([key, value]) => {
    const field = prefix + key;
    return value && typeof value === 'object' ? settingFields(value, field + '.') : [field];
  });
}

/** Validate the native number field before an automatic save. */
export function readSettingNumber(input, { min, max, step = 1, optional = false, valid, hint }) {
  if (input.validity.badInput) return { error: 'Enter a number.' };
  if (input.value === '') return optional ? { value: null } : { error: 'Enter a value.' };
  const value = input.valueAsNumber;
  if (!Number.isFinite(value)) return { error: 'Enter a number.' };
  if (value < min || value > max || (valid && !valid(value))) {
    return { error: hint ?? `Enter a value from ${min} to ${max}.` };
  }
  if (step === 1 && !Number.isInteger(value)) return { error: 'Enter a whole number.' };
  return { value };
}

export class SettingsView {
  constructor(root, { api, onChanged, onError, onCheckUpdates, onViewDownloads }) {
    this.root = root;
    this.api = api;
    this.onChanged = onChanged;
    this.onError = onError;
    this.onCheckUpdates = onCheckUpdates;
    this.onViewDownloads = onViewDownloads;
    this.watchSync = api.watchSyncStatus ? new WatchSyncView(api) : null;
    this.view = null;
    this.info = null;
    this.usage = null;
    /** Sharing to TVs: its name, addresses and any problem (shareStatus). */
    this.share = null;
    this.volumeNotice = api.platform === 'android-tv' ? h('p.help', { role: 'status', tabindex: '-1' }) : null;
    this.volumeCache = new Map();
    this.volumeCacheRequest = 0;
    this.clearingVolume = null;
    if (this.volumeNotice) api.on?.('storage-cache', (event) => this.#storageCacheResult(event));
    this.fieldErrors = new Map();
    this.draftErrors = new Map();
    this.drafts = new Map();
    this.renderPending = false;
    this.refreshRequest = 0;
    this.latestFieldWrites = new Map();
    this.shareRevision = 0;
    this.searchText = '';
    this.searchIndex = 0;
    this.searchNavigated = false;
    this.render();
  }

  setView(view) {
    if (this.view && view.revision !== undefined && view.revision <= this.view.revision) return;
    this.view = view;
    this.render();
  }

  setShare(status) {
    this.shareRevision++;
    this.share = status;
    this.render();
  }

  setPhoneRemote(status) {
    if (!status || status.revision < (this.phoneRemote?.revision ?? 0)) return;
    this.phoneRemote = status;
    this.render();
  }

  setWatchSync(status) {
    this.watchSync?.setStatus(status);
  }

  async refresh() {
    const request = ++this.refreshRequest;
    const before = this.view;
    try {
      const [view, info] = await Promise.all([this.api.getSettings(), this.info ?? this.api.appInfo()]);
      if (request !== this.refreshRequest) return;
      this.info = info;
      this.api.phoneRemoteStatus?.().then((status) => this.setPhoneRemote(status)).catch(this.onError);
      this.api.watchSyncStatus?.().then((status) => this.setWatchSync(status)).catch(this.onError);
      const currentRead = view.revision === undefined ? this.view === before : view.revision >= (this.view?.revision ?? -1);
      if (currentRead) this.view = view;
      this.render();
      if (this.volumeNotice) this.#requestVolumeCache();
      const dir = this.view?.settings.advanced.ffmpegDir;
      const shareRevision = this.shareRevision;
      const [usage, tools, share, bridgeStatus] = await Promise.all([this.api.cacheUsage(), this.api.mediaTools().catch(() => null), this.api.shareStatus().catch(() => null), Promise.resolve(this.api.bridge?.('status')).catch(() => null)]);
      if (request !== this.refreshRequest) return;
      this.usage = usage;
      this.bridgeStatus = bridgeStatus;
      if (dir === this.view?.settings.advanced.ffmpegDir) this.tools = tools;
      if (shareRevision === this.shareRevision) this.share = share;
      this.render();
    } catch (err) {
      if (request === this.refreshRequest) this.onError(err);
    }
  }

  async update(patch) {
    const request = Symbol();
    const fields = settingFields(patch);
    for (const field of fields) {
      this.latestFieldWrites.set(field, request);
      this.fieldErrors.delete(field);
    }
    try {
      const view = await this.api.updateSettings(patch);
      if (view.revision < this.view?.revision) return;
      this.view = view;
      this.onChanged(view);
      if (patch.advanced && 'ffmpegDir' in patch.advanced) {
        this.tools = null;
        this.render();
        const tools = await this.api.mediaTools().catch(() => null);
        if (this.view.settings.advanced.ffmpegDir === view.settings.advanced.ffmpegDir) this.tools = tools;
      }
      if (patch.network && 'shareOnLan' in patch.network) {
        const revision = ++this.shareRevision;
        const status = await this.api.shareStatus().catch(() => null);
        if (revision === this.shareRevision) this.share = status;
      }
    } catch (err) {
      if (!fields.some((field) => this.latestFieldWrites.get(field) === request)) return;
      if (Array.isArray(err.fieldErrors)) {
        for (const { field, message } of err.fieldErrors) {
          if (this.latestFieldWrites.get(field) === request) this.fieldErrors.set(field, message);
        }
      } else this.onError(err);
    }
    this.render();
  }

  #requestVolumeCache(drive = null) {
    const bridge = globalThis.tpNative;
    if (typeof bridge?.requestStorageCache !== 'function' || this.clearingVolume) return;
    const request = ++this.volumeCacheRequest;
    this.clearingVolume = drive?.label ?? null;
    if (drive) {
      this.volumeNotice.textContent = `Clearing Torflix cache on ${drive.label}…`;
      this.render();
      this.volumeNotice.focus({ preventScroll: true });
    }
    try {
      if (bridge.requestStorageCache(request, drive?.id ?? '', drive?.directory ?? '')) return;
    } catch {
      // The current storage snapshot will be refreshed below.
    }
    this.#storageCacheResult({ request, result: null });
  }

  #storageCacheResult({ request, result }) {
    if (request !== this.volumeCacheRequest) return;
    if (result) this.volumeCache = new Map(result.volumes.map((entry) => [entry.id, entry]));
    const label = this.clearingVolume;
    this.clearingVolume = null;
    if (label) {
      this.volumeNotice.textContent = result?.cleared?.removedDownloads > 0
        ? `Cleared ${formatBytes(result.cleared.removedBytes)} from ${label}.`
        : `Could not clear the cache on ${label}.`;
    }
    this.render();
    if (label) this.volumeNotice.focus({ preventScroll: true });
  }

  #androidStorage() {
    const bridge = globalThis.tpNative;
    if (!this.volumeNotice || typeof bridge?.storageVolumes !== 'function') return null;
    let snapshot;
    try {
      snapshot = JSON.parse(bridge.storageVolumes());
    } catch {
      return h('p.help', null, 'Storage devices could not be read.');
    }
    const { active, preferred, drives } = snapshot ?? {};
    if (!Array.isArray(drives) || !drives.length) return null;
    const canSelect = typeof bridge.selectStorageVolume === 'function';
    const choices = drives.map((drive) => {
      const cache = this.volumeCache.get(drive.id);
      const usage = drive.id !== active && cache?.directory === drive.directory ? cache?.usage : null;
      const state = !drive.writable ? 'Unavailable' : drive.id === active ? 'In use' : drive.id === preferred ? 'After restart' : '';
      const measured = Number.isFinite(drive.total) && drive.total > 0 &&
        Number.isFinite(drive.used) && drive.used >= 0 && Number.isFinite(drive.free) &&
        drive.free >= 0 && drive.used + drive.free <= drive.total;
      const space = measured
        ? `${formatBytes(drive.used)} used of ${formatBytes(drive.total)} · ${formatBytes(drive.free)} available`
        : 'Capacity unavailable';
      return h('div.storage-volume', null,
        h('div.storage-volume-heading', null, h('strong', null, drive.label), state ? h('span.muted', null, state) : null),
        h('p.help', null, space),
        measured ? h('meter', { min: 0, max: drive.total, value: drive.used,
          'aria-label': `Space used on ${drive.label}`, 'aria-valuetext': space }) : null,
        drive.directory ? h('details', null,
          h('summary', { tabindex: '0', 'aria-label': `Download folder on ${drive.label}` }, 'Folder'),
          h('div.path', null, drive.directory)) : null,
        usage ? h('p.help', null, `${usage.complete ? '' : 'At least '}${formatBytes(usage.bytes)} in Torflix cache`) : null,
        usage?.reclaimableDownloads > 0 && drive.writable ? h('button.btn.secondary.small', {
          type: 'button', disabled: Boolean(this.clearingVolume),
          'aria-label': `Clear Torflix cache on ${drive.label}`,
          onclick: () => this.#requestVolumeCache(drive),
        }, 'Clear cache') : null,
        drive.writable && canSelect ? h('button.btn.small', {
          type: 'button',
          disabled: Boolean(this.clearingVolume),
          dataset: { key: 'storage-' + drive.id },
          'aria-label': (drive.id === preferred ? 'Verify ' : 'Use ') + drive.label,
          onclick: () => {
            try {
              if (!bridge.selectStorageVolume(drive.id)) throw new Error('Drive could not be verified.');
              this.volumeNotice.textContent = drive.id === active
                ? `${drive.label} verified.`
                : `${drive.label} selected. Reopen Torflix to use it.`;
            } catch {
              this.volumeNotice.textContent = `Could not verify ${drive.label}.`;
            }
            this.render();
            this.#requestVolumeCache();
            this.volumeNotice.focus({ preventScroll: true });
          },
        }, drive.id === preferred ? 'Verify drive' : 'Use drive') : null,
      );
    });
    return h('div.field.block.storage-devices', null,
      h('div.storage-volume-heading', null, h('span.label', null, 'Storage devices'),
        h('button.btn.small', {
          type: 'button',
          onclick: () => {
            this.volumeNotice.textContent = 'Storage devices refreshed.';
            this.render();
            this.#requestVolumeCache();
            this.volumeNotice.focus({ preventScroll: true });
          },
        }, 'Refresh drives')),
      preferred !== active && !drives.some((drive) => drive.id === preferred && drive.writable)
        ? h('p.help', null, 'The selected drive is unavailable. Torflix is using another location in this session.')
        : null,
      h('div.storage-volume-grid', null, choices),
      this.volumeNotice,
    );
  }

  /** Under the switch: how a TV finds this device, or why it cannot be. */
  #shareStatus(on) {
    const share = this.share;
    const line = (text) => h('p.settings-help', null, text);
    if (!on) return null;
    if (!share) return line('Starting…');
    const parts = [];
    if (share.running && share.addresses.length > 0) {
      parts.push(line(`Shared as “${share.name}” (${share.addresses.map((a) => `${a}:${share.port}`).join(', ')}). On the Apple TV, open VLC, go to Local Network, and choose “${share.name}”.`));
    }
    if (share.error) parts.push(h('div.notice', null, share.error));
    // The system asks once whether Torflix may take connections; refused, no TV reaches it.
    parts.push(line('The first time, your computer may ask whether Torflix may accept connections: allow it, on the kind of network your TV is on.'));
    return parts;
  }

  #setDraftError(key, input, message) {
    this.fieldErrors.delete(key);
    if (message) {
      this.draftErrors.set(key, message);
      input.setAttribute('aria-invalid', 'true');
    } else {
      this.draftErrors.delete(key);
      input.removeAttribute('aria-invalid');
    }
    const error = document.getElementById(fieldId(key) + '-error');
    if (error) error.textContent = message;
  }

  selectGroup(group) {
    this.group = group;
    for (const button of this.root.querySelectorAll('.settings-groups button')) {
      button.setAttribute('aria-pressed', String(button.dataset.group === group));
    }
    for (const section of this.root.querySelectorAll('.settings-section')) {
      section.hidden = group !== 'All' && section.dataset.group !== group;
    }
  }

  applySearch({ navigate = false } = {}) {
    const query = this.searchText.trim().toLocaleLowerCase();
    const sections = [...this.root.querySelectorAll('.settings-section')];
    const matches = [];
    for (const section of sections) {
      section.classList.remove('settings-search-section', 'settings-search-current');
      // Pairing labels and section help can sit outside a standard field.
      const targets = [
        ...section.querySelectorAll('.field'),
        ...[...section.querySelectorAll('label'), ...section.querySelectorAll('summary')].filter((el) => !el.closest('.field')),
        ...[...section.querySelectorAll('.settings-help')].filter((el) => !el.closest('.field') && !el.closest('label')),
      ];
      for (const target of targets) {
        target.classList.remove('settings-search-match');
        target.classList.remove('settings-search-current');
      }
      if (!query) continue;
      const heading = section.querySelector('h3');
      const headingMatches = heading?.textContent.toLocaleLowerCase().includes(query);
      const fields = targets.filter((field) => {
        for (let el = field; el && el !== section; el = el.parentElement) {
          if (el.hidden) return false;
        }
        return field.textContent.toLocaleLowerCase().includes(query) || field.querySelector('.choice-trigger')?.dataset.choices?.includes(query);
      });
      if (headingMatches) {
        section.classList.add('settings-search-section');
        matches.push(section);
      }
      for (const field of fields) {
        field.classList.add('settings-search-match');
        matches.push(field);
      }
    }
    this.searchIndex = matches.length ? ((this.searchIndex % matches.length) + matches.length) % matches.length : 0;
    if (matches.length) {
      matches[this.searchIndex].classList.add('settings-search-current');
      if (navigate) {
        const target = matches[this.searchIndex];
        const disclosure = target.closest('details');
        if (disclosure) disclosure.open = true;
        target.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'instant' : 'smooth' });
      }
    }
    this.searchStatus.textContent = query ? (matches.length ? `${this.searchIndex + 1} of ${matches.length} matches` : 'No matching settings') : '';
    this.searchPrevious.disabled = this.searchNext.disabled = !matches.length;
  }

  render() {
    if (!this.view) return replace(this.root, h('p.empty', null, 'Loading…'));
    const s = this.view.settings;
    const onComputer = this.api.platform === 'desktop' || this.api.platform === undefined || this.api.platform === null;
    if (choosingWithin(this.root)) { this.renderPending = true; return; }
    const active = document.activeElement;
    const focused = this.root.contains(active) ? active.id : null;
    if (this.root.contains(active) && this.drafts.has(active?.dataset.settingNumber)) {
      // Replacing a focused numeric input can fire change and save an unfinished edit.
      this.renderPending = true;
      return;
    }
    this.renderPending = false;
    const errorFor = (field) => this.draftErrors.get(field) ?? this.fieldErrors.get(field);
    const err = (field) => h('span.error', { id: fieldId(field) + '-error', 'aria-live': 'polite' }, errorFor(field));
    const field = (key, label, help, renderControl, { unit = '', controlClass = '' } = {}) => {
      const id = fieldId(key);
      const descriptionIds = [help && id + '-help', unit && id + '-unit', id + '-error'].filter(Boolean).join(' ');
      const attrs = { id, 'aria-describedby': descriptionIds, 'aria-invalid': errorFor(key) ? 'true' : null };
      return h('div.field', { class: controlClass },
        h('div.settings-field-copy', null,
          h('label.label', { for: id }, label),
          help ? h('span.help', { id: id + '-help' }, help) : null,
          err(key),
        ),
        h('span.control', null, renderControl(attrs), unit ? h('span.muted.settings-unit', { id: id + '-unit' }, unit) : null),
      );
    };
    const toggle = (key, label, help, value, onchange) =>
      field(key, label, help, (attrs) => h('label.toggle', null,
        h('input', { ...attrs, type: 'checkbox', role: 'switch', checked: value,
          disabled: this.view.lockedFields?.includes(key) ?? false, onchange: (e) => onchange(e.target.checked) }),
        h('span.track', { 'aria-hidden': 'true' })),
      );
    const edit = (key, input) => {
      this.drafts.set(key, input.value);
      this.#setDraftError(key, input, '');
    };
    const number = (key, label, help, value, { min, max, step = 1, unit = '', placeholder = '', valid, hint, onchange }) =>
      field(key, label, help, (attrs) => h('input.settings-number', {
        ...attrs,
        type: 'number',
        dataset: { settingNumber: key },
        inputmode: step === 1 ? 'numeric' : 'decimal',
        min,
        max,
        step,
        required: !placeholder,
        value: this.drafts.get(key) ?? (value === null ? '' : String(value)),
        placeholder,
        oninput: (e) => edit(key, e.target),
        onblur: () => { if (this.renderPending) queueMicrotask(() => this.render()); },
        onchange: (e) => {
          const result = readSettingNumber(e.target, { min, max, step, optional: Boolean(placeholder), valid, hint });
          if (result.error) {
            this.#setDraftError(key, e.target, result.error);
            return;
          }
          this.drafts.delete(key);
          this.#setDraftError(key, e.target, '');
          if (result.value !== value) onchange(result.value);
        },
      }), { unit, controlClass: 'settings-field-input settings-field-number' });
    const select = (key, label, help, value, options, onChange) =>
      field(key, label, help, (attrs) => new ChoiceField(label, options, {
        attrs: { ...attrs, dataset: { choices: options.map(([, label]) => label).join(' ').toLocaleLowerCase() } }, value, onChange,
        onClose: () => { if (this.renderPending) queueMicrotask(() => this.render()); },
      }).button, { controlClass: 'settings-field-input' });
    const defaultSpeeds = [...new Set([...SPEEDS, s.playback.defaultSpeed])].sort((a, b) => a - b);
    const section = (title, ...children) => {
      const [group, symbol] = GROUPS.find(([, , titles]) => titles.includes(title)) ?? GROUPS[0];
      return h('section.settings-section', { dataset: { group } }, h('h3', null, icon(symbol), title), children);
    };

    const warnings = this.view.warnings.length > 0 ? h('div.notice', null, this.view.warnings.map((w) => h('div', null, w))) : null;
    const restart = this.view.restartRequired.length > 0 ? h('div.notice', null, 'Some changes apply after Torflix restarts: ', this.view.restartRequired.join(', ')) : null;
    const usage = this.usage;
    const android = this.api.platform === 'android-tv';
    const chosenFolder = s.storage.downloadDir ?? this.view.defaultDownloadDir;
    const pendingFolder = !android && chosenFolder !== this.view.activeDownloadDir;

    replace(
      this.root,
      h(
        'section.page.settings-page',
        { 'aria-labelledby': 'settings-heading' },
        h('h2#settings-heading', { tabindex: '-1' }, 'Settings'),
        h('div.settings-groups', { role: 'group', 'aria-label': 'Settings categories' },
          GROUPS.map(([group, symbol]) => h('button.btn.small', {
            type: 'button', dataset: { group },
            onclick: () => {
              this.searchText = '';
              this.root.querySelector('#settings-search').value = '';
              this.selectGroup(group);
              this.applySearch();
            },
          }, icon(symbol, { size: 17 }), group))),
        h('div.settings-search', { role: 'search' },
          h('label', { for: 'settings-search' }, 'Search settings'),
          h('input', { id: 'settings-search', type: 'search', value: this.searchText, placeholder: 'Find a setting',
            oninput: (event) => { this.selectGroup('All'); this.searchText = event.target.value; this.searchIndex = 0; this.searchNavigated = false; this.applySearch(); },
            onkeydown: (event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                if (this.searchNavigated) this.searchIndex += event.shiftKey ? -1 : 1;
                this.searchNavigated = true;
                this.applySearch({ navigate: true });
              }
            },
          }),
          this.searchPrevious = h('button.btn.small', { id: 'settings-previous-match', type: 'button', 'aria-label': 'Previous match', onclick: () => { this.searchIndex--; this.searchNavigated = true; this.applySearch({ navigate: true }); } }, 'Previous'),
          this.searchNext = h('button.btn.small', { id: 'settings-next-match', type: 'button', 'aria-label': 'Next match', onclick: () => { this.searchIndex++; this.searchNavigated = true; this.applySearch({ navigate: true }); } }, 'Next'),
          this.searchStatus = h('span.settings-search-status', { role: 'status', 'aria-live': 'polite' }),
        ),
        warnings,
        restart,
        section(
          'Playback',
          select('playback.defaultSpeed', 'Default speed', 'Speed new videos start at.', s.playback.defaultSpeed, defaultSpeeds.map((speed) => [String(speed), `${speed}×`]), (v) => this.update({ playback: { defaultSpeed: Number(v) } })),
          toggle('playback.resumePosition', 'Resume where you left off', 'Reopening an unfinished video offers to continue from its last position.', s.playback.resumePosition, (v) => this.update({ playback: { resumePosition: v } })),
          toggle('playback.autoplayNext', 'Autoplay next episode', 'Start the next queued item or aired episode after the countdown.', s.playback.autoplayNext, (v) => this.update({ playback: { autoplayNext: v } })),
          toggle('playback.subtitlesByDefault', 'Subtitles on by default', 'Turn on subtitles in your language when a video has them.', s.playback.subtitlesByDefault, (v) => this.update({ playback: { subtitlesByDefault: v } })),
          toggle(
            'playback.prebufferTitles',
            'Buffer a preview when opening a title',
            'Fetch a few MB from peers before you press Play to shorten startup.',
            s.playback.prebufferTitles,
            (v) => this.update({ playback: { prebufferTitles: v } }),
          ),
          toggle('playback.switchDeadCopies', 'Smart Playback', 'Try another copy after prolonged buffering or freezing. For sound problems, use Audio tracks or Switch copy in the player. Offline playback stays local.', s.playback.switchDeadCopies, (v) => this.update({ playback: { switchDeadCopies: v } })),
        ),
        this.watchSync && section('Continue watching sync', this.watchSync.el),
        section(
          'Storage',
          h(
            'div.field.block',
            null,
            h('span.label', null, 'Download location'),
            h('div.settings-location', null,
              h('span.help', null, 'In use'),
              h('code.path', null, this.view.activeDownloadDir),
            ),
            pendingFolder ? h('div.settings-location', null,
              h('span.help', null, this.verifiedFolder === chosenFolder ? 'Verified for next launch' : 'After restart'),
              h('code.path', null, chosenFolder),
            ) : null,
            android ? (this.onViewDownloads ? h('button.btn.secondary.small', {
              type: 'button', id: 'setting-manage-drives', onclick: this.onViewDownloads,
            }, 'Manage drives') : null) : h(
              'span.control',
              null,
              h(
                'button.btn.secondary.small',
                {
                  type: 'button',
                  id: 'setting-choose-download-dir',
                  onclick: async () => {
                    const dir = await this.api.chooseDownloadDir().catch(this.onError);
                    if (dir) {
                      this.verifiedFolder = dir;
                      this.update({ storage: { downloadDir: dir } });
                    }
                  },
                },
                'Choose…',
              ),
              s.storage.downloadDir ? h('button.btn.secondary.small', { type: 'button', onclick: () => this.update({ storage: { downloadDir: null } }) }, 'Use default') : null,
              h('button.btn.secondary.small', { type: 'button', onclick: () => this.api.openDownloadDir().catch(this.onError) }, 'Show folder'),
            ),
            err('storage.downloadDir'),
          ),
          usage?.cacheDirectory ? h('div.field.block', null,
            h('span.label', null, 'Cache folder'),
            h('span.help', null, 'Stores buffered stream data and the files you choose to download.'),
            h('code.path', null, usage.cacheDirectory)) : null,
          select('storage.offlineRetention', 'Download retention', 'For new downloads. Temporary uses the cache and expires after 7 days when no longer open. Permanent stays protected until removed.',
            s.storage.offlineRetention, [['temporary', 'Temporary'], ['permanent', 'Permanent']], (v) => this.update({ storage: { offlineRetention: v } })),
          toggle('storage.cleanWatchedOnLowSpace', 'Clear watched media when space is low',
            'When space is needed, clear finished streams first, then watched temporary downloads, oldest first. Permanent downloads and watch history are kept. Automatic cleanup starts at 256 MiB free.',
            s.storage.cleanWatchedOnLowSpace, (v) => this.update({ storage: { cleanWatchedOnLowSpace: v } })),
          number('storage.cacheLimitGb', 'Cache size limit', 'Clear the oldest unused cache files when the cache exceeds this size.', s.storage.cacheLimitGb, { min: 1, max: 100000, unit: 'GB', placeholder: 'Unlimited', onchange: (v) => this.update({ storage: { cacheLimitGb: v } }) }),
          number('storage.cleanupAfterDays', 'Clear unused cache after', 'Clear unused cache files older than this.', s.storage.cleanupAfterDays, { min: 1, max: 3650, unit: 'days', placeholder: 'Never', onchange: (v) => this.update({ storage: { cleanupAfterDays: v } }) }),
          h(
            'div.field',
            null,
            h('span.label', null, 'Space used'),
            h('span.help', null, !usage ? 'Measuring…' : usage.device === null && !usage.complete ? 'The download drive could not be measured.'
              : `${formatBytes(usage.bytes)} in ${usage.files} files${usage.complete ? '' : ' (at least)'} · ${formatBytes(usage.reclaimableBytes)} of unused cache can be cleared.`),
            h(
              'span.control',
              null,
              h(
                'button.btn.secondary.small',
                {
                  type: 'button',
                  id: 'setting-clear-cache',
                  disabled: !usage || usage.reclaimableDownloads === 0,
                  onclick: async () => {
                    const r = await this.api.clearCache().catch(this.onError);
                    if (r) this.onChanged(this.view, `Cleared ${formatBytes(r.removedBytes)} in ${r.removedDownloads} downloads.`);
                    this.usage = await this.api.cacheUsage().catch(() => null);
                    this.render();
                  },
                },
                'Clear now',
              ),
            ),
          ),
          this.#androidStorage(),
        ),
        section(
          'Bandwidth and seeding',
          number('bandwidth.downloadLimitKib', 'Download limit', 'For every torrent together; 0 means unlimited.', s.bandwidth.downloadLimitKib, { min: 0, max: 1048576, unit: 'KiB/s', onchange: (v) => this.update({ bandwidth: { downloadLimitKib: v } }) }),
          number('bandwidth.uploadLimitKib', 'Upload limit', 'For every torrent together; 0 means unlimited.', s.bandwidth.uploadLimitKib, { min: 0, max: 1048576, unit: 'KiB/s', onchange: (v) => this.update({ bandwidth: { uploadLimitKib: v } }) }),
          number('bandwidth.peerLimit', 'Peers', 'Most connected peers at once.', s.bandwidth.peerLimit, { min: 5, max: 500, onchange: (v) => this.update({ bandwidth: { peerLimit: v } }) }),
          toggle('bandwidth.seedAfterWatching', 'Keep sharing after watching', 'Off: a torrent stops uploading as soon as nothing is playing it. On: keep uploading to other peers after watching, until the targets below.', s.bandwidth.seedAfterWatching, (v) => this.update({ bandwidth: { seedAfterWatching: v } })),
          number('bandwidth.seedRatioTarget', 'Stop at ratio', 'Uploaded ÷ downloaded; 0 keeps sharing while Torflix runs.', s.bandwidth.seedRatioTarget, { min: 0, max: 100, step: 'any', onchange: (v) => this.update({ bandwidth: { seedRatioTarget: v } }) }),
          number('bandwidth.seedTimeLimitMinutes', 'Stop after', 'Minutes of sharing after a download finished; 0 for no time limit.', s.bandwidth.seedTimeLimitMinutes, { min: 0, max: 525600, unit: 'min', onchange: (v) => this.update({ bandwidth: { seedTimeLimitMinutes: v } }) }),
        ),
        section(
          'Search',
          h('p.settings-help', null, this.api.platform === 'web'
            ? 'The metadata service passes search terms to Knaben and The Pirate Bay.'
            : 'Browse and Search use the indexes selected here. Each receives your request and IP address directly from this device.'),
          select('search.audioLanguage', 'Preferred audio language',
            'Hide videos explicitly tagged with other audio languages only. Search keeps videos whose release names give no audio language.',
            s.search.audioLanguage ?? '', [['', 'Any language'], ...AUDIO_LANGUAGE_CHOICES], (v) => this.update({ search: { audioLanguage: v } })),
          ...(this.api.platform === 'web' ? [] : INDEX_PROVIDERS).map(({ key, name, location }) => toggle('search.' + key, 'Search ' + name, 'Include results from ' + location + '.',
            indexEnabled(s.search, key), (v) => this.update({ search: { [key]: v } }))),
          toggle('search.hideAdult', 'Hide adult categories', this.view.lockedFields?.includes('search.hideAdult') ? 'Adult categories stay hidden in this edition.' : null, s.search.hideAdult, (v) => this.update({ search: { hideAdult: v } })),
          toggle('search.preloadTopResult', 'Preload the best pick', 'Fetch the start of the best search result, and of the title opened on Browse, so Play starts at once. Uses your connection for videos you may not watch; never uploaded, deleted if unused.', s.search.preloadTopResult, (v) => this.update({ search: { preloadTopResult: v } })),
          toggle('search.prefetchResults', 'Fetch details and pictures from results', 'Joins the swarms of the results on screen for their file lists and a picture from inside each torrent. Posters from TVmaze and Wikipedia show either way.', s.search.prefetchResults, (v) => this.update({ search: { prefetchResults: v } })),
          number('search.resultsPerSearch', 'Results per search', null, s.search.resultsPerSearch, { min: 10, max: 500, onchange: (v) => this.update({ search: { resultsPerSearch: v } }) }),
        ),
        this.api.phoneRemotePair && section('Phone remote',
          toggle('network.phoneRemote', 'Allow a paired phone to control Torflix',
            'Open the remote in a phone browser on the same trusted Wi-Fi. The connection uses local HTTP.',
            s.network.phoneRemote, (v) => this.update({ network: { phoneRemote: v } })),
          s.network.phoneRemote && this.phoneRemote?.error ? h('p.notice', null, this.phoneRemote.error) : null,
          s.network.phoneRemote && this.phoneRemote?.running ? [
            h('p.settings-help', null, this.phoneRemote.urls.length ? 'Open this address on your phone' : 'Connect this player to Wi-Fi to pair a phone.'),
            this.phoneRemote.urls.map((url) => h('p.settings-help', null, h('code', null, url))),
            h('div.path-row', null,
              h('button.btn.secondary.small', { type: 'button', id: 'phone-pair', onclick: () => this.api.phoneRemotePair().then((s) => this.setPhoneRemote(s)).catch(this.onError) }, 'Get pairing code'),
              this.phoneRemote.pairing ? h('strong', { role: 'status' }, this.phoneRemote.pairing.code + ' · valid for five minutes') : null),
          ] : null,
          this.phoneRemote?.remotes?.length ? [
            h('p.settings-help', null, 'A key expires after 30 days without an authenticated request. Forgetting a remote also disconnects any app using that key.'),
            h('div', { role: 'list', 'aria-label': 'Paired remotes' }, this.phoneRemote.remotes.map(({ id, pairedAt, lastUsedAt }) => {
              const label = `Remote ${id.slice(0, 6).toUpperCase()}`;
              const paired = pairedAt === null ? 'Pairing date unavailable' : `Paired ${pairingTime.format(pairedAt)}`;
              const lastUsed = lastUsedAt === null ? 'No recorded use' : `Last used ${pairingTime.format(lastUsedAt)}`;
              return h('div.field', { role: 'listitem' },
                h('div.settings-field-copy', null, h('strong.label', null, label), h('span.help', null, `${paired} · ${lastUsed}`)),
                h('div.control', null, h('button.btn.secondary.small', {
                  type: 'button', id: 'phone-forget-' + id, 'aria-label': 'Forget ' + label,
                  onclick: () => this.api.phoneRemoteForget(id).then((s) => this.setPhoneRemote(s)).catch(this.onError),
                }, 'Forget')),
              );
            })),
            h('button.btn.secondary.small', { type: 'button', id: 'phone-forget', onclick: () => this.api.phoneRemoteForget().then((s) => this.setPhoneRemote(s)).catch(this.onError) }, 'Forget all remotes'),
          ] : null,
        ),
        section(
          'Share to TVs',
          toggle(
            'network.shareOnLan',
            'Share to TVs on this network',
            'VLC on an Apple TV, and other UPnP and DLNA players on your network, find Torflix and play from it: Continue watching, Recently played, Playing now and the Browse rows. Videos download here while they play, one at a time.',
            s.network.shareOnLan,
            (v) => this.update({ network: { shareOnLan: v } }),
          ),
          this.#shareStatus(s.network.shareOnLan),
        ),
        section(
          'Network',
          h(
            'div.notice',
            null,
            'This build connects directly. Keep a VPN app connected at the system level if you want your address hidden from peers; this build has no built-in VPN or proxy.',
          ),
          toggle('network.incomingPeers.enabled', 'Incoming peer connections', 'Listen on a fixed port for more peers and better uploads. Applies after a restart.', s.network.incomingPeers.enabled, (v) => this.update({ network: { incomingPeers: { enabled: v } } })),
          number('network.incomingPeers.port', 'Port', '1024–65535, or 0 for a random port each run.', s.network.incomingPeers.port, { min: 0, max: 65535, valid: (v) => v === 0 || v >= 1024, hint: 'Enter 0 or a port from 1024 to 65535.', onchange: (v) => this.update({ network: { incomingPeers: { port: v } } }) }),
          toggle('network.incomingPeers.upnp', 'Map the port with UPnP / NAT-PMP', 'Ask the router to forward the port.', s.network.incomingPeers.upnp, (v) => this.update({ network: { incomingPeers: { upnp: v } } })),
        ),
        section(
          'Browse',
          h('p.settings-help', null, 'Featured titles are ranked by seeders. Browse queries your selected indexes and checks title information for filters they do not supply. Wikipedia and Wikidata receive film titles and TVmaze receives series titles when title information is enabled. MetaHub receives the IMDb ID when Torflix loads a widescreen banner from it.'),
          toggle('browse.enabled', 'Browse page', 'Read the index for the best-seeded films and series.', s.browse.enabled, (v) => this.update({ browse: { enabled: v } })),
          toggle('browse.fetchInfo', 'Posters and information', 'Look up the titles on Browse and in search results.', s.browse.fetchInfo, (v) => this.update({ browse: { fetchInfo: v } })),
          toggle(
            'browse.metaService',
            'Through the Torflix metadata service',
            'The service at torflix-meta.vercel.app sees the titles you look up and shares cached answers. Torflix can contact the source directly if the service is unavailable or cannot identify the right edition. Turn this off to use the sources directly for new lookups.',
            Boolean(s.browse.metaService),
            (v) => this.update({ browse: { metaService: v ? DEFAULT_META_SERVICE : '' } }),
          ),
          field('browse.region', 'Country', 'For today’s streaming and TV schedules (two-letter code).',
            (attrs) => h('input.settings-country', {
              ...attrs,
              type: 'text',
              value: this.drafts.get('browse.region') ?? s.browse.region,
              maxlength: 2,
              oninput: (e) => edit('browse.region', e.target),
              onchange: (e) => {
                const code = e.target.value.trim().toUpperCase();
                if (!/^[A-Z]{2}$/.test(code)) {
                  this.#setDraftError('browse.region', e.target, 'Enter a two-letter country code, such as GB.');
                  return;
                }
                e.target.value = code;
                this.drafts.delete('browse.region');
                this.#setDraftError('browse.region', e.target, '');
                if (code !== s.browse.region) this.update({ browse: { region: code } });
              },
            }), { controlClass: 'settings-field-input' }),
        ),
        onComputer
          ? section(
              'Bridge',
              toggle('bridge.enabled', 'Fetch for people watching in a browser', `Torflix in a browser tab cannot reach ordinary peers. On: when a member of Torflix Social asks, this computer fetches the torrent they chose from the ordinary swarm and passes it to their tab, then keeps sharing it. Your connection downloads and uploads what they chose, within the allowances below; blocked torrents are refused. Off: it shares only what you watched yourself.`, s.bridge.enabled, (v) => this.update({ bridge: { enabled: v } })),
              number('bridge.dailyGb', 'Fetch at most', 'For everyone together, each day.', s.bridge.dailyGb, { min: 1, max: 1000, unit: 'GB a day', onchange: (v) => this.update({ bridge: { dailyGb: v } }) }),
              number('bridge.memberGb', 'For one member', 'Each day.', s.bridge.memberGb, { min: 1, max: 1000, unit: 'GB a day', onchange: (v) => this.update({ bridge: { memberGb: v } }) }),
              number('bridge.diskGb', 'Keep at most', 'Of what was fetched for others; the one unused longest is deleted first.', s.bridge.diskGb, { min: 1, max: 10000, unit: 'GB', onchange: (v) => this.update({ bridge: { diskGb: v } }) }),
              onComputer ? toggle('bridge.quic', 'Also listen over QUIC', `Tabs that are told of this computer connect to it directly, on the UDP port below, with no tracker in between. It is told of only while your router lets that port through. ${quicLine(this.bridgeStatus?.quic)}`, s.bridge.quic, (v) => this.update({ bridge: { quic: v } })) : null,
              onComputer ? number('bridge.quicPort', 'QUIC port', 'UDP.', s.bridge.quicPort, { min: 1024, max: 65535, unit: '', onchange: (v) => this.update({ bridge: { quicPort: v } }) }) : null,
            )
          : null,
        // An edition without Social (STORE_LOCKS) has no switch to show.
        this.view.lockedFields?.includes('community.service')
          ? null
          : section(
              'Social',
              toggle(
                'community.service',
                'Torflix Social',
                'Members post torrents, review films and series, and like, comment on and repost each other’s posts. An account is a Solana wallet address. The service (torflix-social.vercel.app, open source) sees a member’s address and what they do there; it is asked nothing until you make an account. Off: the Social page, its row on Browse and the reviews on title pages are gone.',
                Boolean(s.community.service),
                (v) => this.update({ community: { service: v ? DEFAULT_COMMUNITY_SERVICE : '' } }),
              ),
            ),
        section(
          'Advanced',
          this.api.platform === 'web'
            ? h(
                'div.field.block',
                null,
                h('span.label', null, 'Dolby and DTS audio'),
                h(
                  'span.help',
                  null,
                  'Many releases carry Dolby Digital, Dolby Digital Plus, TrueHD or DTS audio, which browsers cannot decode. ',
                  this.tools?.ffmpeg
                    ? `This site converts that audio in your browser as the video plays, with FFmpeg's decoders (version ${this.tools.version}). `
                    : 'This site was built without its audio converter, so those videos are silent. ',
                  h('a', { href: '../licenses.html', target: '_blank', rel: 'noopener' }, 'Licences'),
                ),
              )
            : android ? null : h(
            'div.field.block',
            null,
            h('span.label', null, 'FFmpeg (for Dolby and DTS audio)'),
            h(
              'span.help',
              null,
              'Many releases carry Dolby Digital, Dolby Digital Plus, TrueHD or DTS audio, which the built-in player cannot decode. With FFmpeg, Torflix converts that audio as the video plays; without it those videos are silent. Optional; Torflix never downloads it. ',
              this.tools === undefined || this.tools === null
                ? 'Looking for FFmpeg…'
                : this.tools.ffmpeg && this.tools.ffprobe
                  ? `Found${this.tools.version ? ` (version ${this.tools.version})` : ''}: ${this.tools.ffmpeg}`
                  : this.tools.ffmpeg
                    ? 'FFmpeg found, but not ffprobe next to it.'
                    : 'Not found. Install it (for example: winget install Gyan.FFmpeg) or choose its folder.',
            ),
            h(
              'span.control',
              null,
              s.advanced.ffmpegDir ? h('span.path', null, s.advanced.ffmpegDir) : h('span.help', null, 'Looking on PATH'),
              h(
                'button.btn.secondary.small',
                {
                  type: 'button',
                  id: 'setting-choose-ffmpeg-dir',
                  onclick: async () => {
                    const dir = await this.api.chooseFfmpegDir().catch(this.onError);
                    if (dir) this.update({ advanced: { ffmpegDir: dir } });
                  },
                },
                'Choose folder…',
              ),
              s.advanced.ffmpegDir ? h('button.btn.secondary.small', { type: 'button', onclick: () => this.update({ advanced: { ffmpegDir: null } }) }, 'Use PATH') : null,
            ),
            err('advanced.ffmpegDir'),
          ),
          toggle('advanced.debugOverlay', 'Debug overlay', 'Allow the D key to show live download details and a piece map over the video.', s.advanced.debugOverlay, (v) => this.update({ advanced: { debugOverlay: v } })),
        ),
        section(
          'About',
          this.onCheckUpdates ? h('div.field', null,
            h('span.label', null, 'Software updates'),
            h('button.btn.secondary.small', { type: 'button', onclick: this.onCheckUpdates }, 'Check for updates')) : null,
          h(
            'div.about',
            null,
            h(
              'dl',
              null,
              h('dt', null, 'Torflix'),
              h('dd', null, this.info?.version ?? '—'),
              h('dt', null, 'License'),
              h('dd', null, 'MIT OR Apache-2.0'),
              h('dt', null, 'Engine'),
              h('dd', null, 'WebTorrent'),
              h('dt', null, 'Runtime'),
              h('dd', null, this.info ? [
                this.api.platform === 'android-tv' ? 'Android' : null,
                this.info.electron ? `Electron ${this.info.electron}` : null,
                this.info.chrome ? `Chromium ${this.info.chrome}` : null,
                this.info.node ? `Node ${this.info.node}` : null,
              ].filter(Boolean).join(' · ') : '—'),
              h('dt', null, 'Telemetry'),
              h('dd', null, 'none'),
            ),
          ),
        ),
      ),
    );
    this.selectGroup(this.group ?? 'All');
    this.applySearch();
    let nextFocus = focused && document.getElementById(focused);
    if (!nextFocus && (focused === 'phone-forget' || focused?.startsWith('phone-forget-'))) {
      nextFocus = this.root.querySelector('[id^="phone-forget-"]') ?? this.root.querySelector('#phone-pair, #setting-network-phoneRemote');
    }
    if (nextFocus && this.root.contains(nextFocus) && !nextFocus.disabled) nextFocus.focus({ preventScroll: true });
  }
}

/** What the bridge's QUIC listener is doing, in a sentence for Settings. */
function quicLine(quic) {
  if (!quic) return '';
  if (quic.listening) return quic.announced ? `Listening on UDP ${quic.port}; tabs are told of it.` : `Listening on UDP ${quic.port}; your router did not let the port through, so tabs are not told of it.`;
  if (quic.why === 'unavailable') return 'Not available in this build of Torflix.';
  if (quic.why === 'port') return 'The port is in use: choose another.';
  return '';
}
