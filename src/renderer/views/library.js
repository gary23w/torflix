// SPDX-License-Identifier: MIT OR Apache-2.0
// The Library combines verified offline files with watch progress on this device.

import { h, replace, icon, ICONS } from '../lib/dom.js';
import { episodeLabel } from '../../shared/episodes.js';
import { formatBytes, formatTime } from '../../shared/format.js';

const fileKey = (it) => it.infoHash.toLowerCase() + ':' + it.fileIndex;

function ago(secs) {
  const d = Math.floor((Date.now() / 1000 - secs) / 86400);
  if (d <= 0) return 'today';
  if (d === 1) return 'yesterday';
  if (d < 30) return `${d} days ago`;
  if (d < 365) return `${Math.floor(d / 30)} months ago`;
  return `${Math.floor(d / 365)} years ago`;
}

export class LibraryView {
  constructor(root, { api, onPlay, onError }) {
    this.root = root;
    this.api = api;
    this.onPlay = onPlay;
    this.onError = onError;
    this.items = [];
    this.ready = [];
    this.historyRequest = 0;
    this.readyRequest = 0;
    this.render();
  }

  async refresh() {
    const request = ++this.historyRequest;
    void this.refreshOffline();
    try {
      const items = await this.api.libraryItems();
      if (request !== this.historyRequest) return;
      this.items = items;
      this.renderList();
    } catch (err) {
      if (request === this.historyRequest) this.onError(err);
    }
  }

  async refreshOffline({ quiet = false } = {}) {
    if (!this.api.offlineItems || (quiet && this.pendingOffline)) return;
    const request = ++this.readyRequest;
    this.pendingOffline = true;
    try {
      const items = await this.api.offlineItems();
      if (request !== this.readyRequest) return;
      const ready = items.filter((item) => item.progress?.state === 'complete');
      // Only redraw for changes visible in Library. Transfer rates fluctuate every tick.
      const signature = JSON.stringify(ready.map((it) => [it.id, it.title, it.sizeBytes, it.episode]));
      if (signature === this.readySignature) return;
      this.ready = ready;
      this.readySignature = signature;
      this.renderList();
    } catch (err) {
      if (request === this.readyRequest && !quiet) this.onError(err);
    } finally {
      if (request === this.readyRequest) this.pendingOffline = false;
    }
  }

  render() {
    this.list = h('div');
    this.clearButton = h('button.btn.secondary.small', { type: 'button', onclick: () => {
      this.confirmation.hidden = false;
      this.updateClearMessage();
      cancel.focus();
    } }, 'Clear history');
    const close = () => {
      this.confirmation.hidden = true;
      (this.clearButton.disabled ? this.heading : this.clearButton).focus();
    };
    const cancel = h('button.btn.secondary.small', { type: 'button', onclick: close }, 'Cancel');
    const confirm = h('button.btn.secondary.small', { type: 'button', onclick: async () => {
      if (confirm.disabled) return;
      confirm.disabled = true;
      cancel.disabled = true;
      try {
        await this.api.libraryClear();
        await this.refresh();
        close();
      } catch (err) {
        this.onError(err);
      } finally {
        confirm.disabled = false;
        cancel.disabled = false;
      }
    } }, 'Clear watch history');
    this.clearMessage = h('p#clear-history-message');
    this.confirmation = h('div', { role: 'group', 'aria-labelledby': 'clear-history-message', hidden: true,
      onkeydown: (event) => {
        if (event.key === 'Escape' && !confirm.disabled) { event.stopPropagation(); close(); }
      },
    }, this.clearMessage, cancel, ' ', confirm);
    this.heading = h('h2#library-heading', { tabindex: '-1' }, 'Library');
    replace(
      this.root,
      h(
        'section.page',
        { 'aria-labelledby': 'library-heading' },
        h(
          'div.library-head',
          null,
          this.heading, this.clearButton,
        ),
        this.confirmation,
        h('p.lead', null, `Watch progress is saved on this ${this.api.platform === 'android-tv' ? 'TV' : 'computer'} only. Reopening an unfinished video offers to continue where it stopped.`),
        this.list,
      ),
    );
    this.renderList();
  }

  updateClearMessage() {
    const count = this.items.length;
    this.clearMessage.textContent = `Clear ${count} watch ${count === 1 ? 'record' : 'records'} and all saved resume positions? Your downloaded files will stay on this device.`;
  }

  renderList() {
    const focused = document.activeElement;
    const row = this.list.contains(focused) && focused.closest('[data-file]');
    const oldIndex = row ? [...this.list.querySelectorAll('[data-file]')].indexOf(row) : -1;
    const action = row ? [...row.querySelectorAll('button')].indexOf(focused) : -1;
    this.clearButton.disabled = this.items.length === 0;
    this.updateClearMessage();
    if (!this.items.length && !this.ready.length) {
      if (row) this.heading.focus();
      return replace(this.list, h('p.empty', null, 'Your finished downloads and watch history appear here.'));
    }
    const history = new Map(this.items.map((it) => [fileKey(it), it]));
    const readyKeys = new Set(this.ready.map(fileKey));
    const historyOnly = this.items.filter((it) => !readyKeys.has(fileKey(it)));
    const section = (label, items, offline) => items.length ? [
      h('h3', null, label),
      h('ul.library-list', null, items.map((it) => {
        const watch = history.get(fileKey(it));
        return this.renderRow({ ...watch, ...it }, watch, offline);
      })),
    ] : [];
    replace(this.list, section('Ready offline', this.ready, true), section('Watch history', historyOnly, false));
    if (action >= 0) {
      const rows = [...this.list.querySelectorAll('[data-file]')];
      const target = rows.find((item) => item.dataset.file === row.dataset.file) ?? rows[Math.min(oldIndex, rows.length - 1)];
      const controls = target?.querySelectorAll('button');
      (controls?.[action] ?? controls?.[0] ?? this.heading).focus({ preventScroll: true });
    }
  }

  renderRow(it, watch, offline) {
    const pct = it.durationSecs ? Math.min(100, (it.positionSecs / it.durationSecs) * 100) : 0;
    const left = it.durationSecs ? Math.max(0, it.durationSecs - it.positionSecs) : null;
    const state = it.completed ? 'Watched' : it.positionSecs > 10 && left !== null ? `${formatTime(left)} left · stopped at ${formatTime(it.positionSecs)}` : it.positionSecs > 10 ? `Stopped at ${formatTime(it.positionSecs)}` : 'Opened';
    const context = it.episode ? `${it.episode.series} · ${episodeLabel(it.episode.season, it.episode.episode)}` : it.torrentName;
    const details = [context !== it.title ? context : null, it.sizeBytes ? formatBytes(it.sizeBytes) : null, watch ? ago(it.updatedAtSecs) : null];
    const offlineLabel = it.positionSecs > 10 && !it.completed ? 'Continue offline' : 'Play offline';
    const historyLabel = it.completed ? 'Play again' : 'Continue';
    const bar = h('div.bar.watched', { style: { width: `${it.completed ? 100 : pct}%` } });
    return h(
      'li.library-item',
      { dataset: { file: fileKey(it) } },
      h('span.title', { title: it.title }, it.title),
      h('span.sub', null, details.filter(Boolean).join(' · ')),
      watch ? h('span.sub', null, state) : null,
      watch ? h('div.progress', null, bar) : null,
      h(
        'div.actions',
        null,
        h('button.btn.primary.small', { type: 'button', onclick: () => this.onPlay(it, offline) }, icon(ICONS.play, { size: 14, cls: 'fill' }), offline ? offlineLabel : historyLabel),
        watch ? h(
          'button.btn.icon-btn',
          {
            type: 'button',
            title: 'Remove from watch history',
            'aria-label': 'Remove from watch history',
            onclick: async () => {
              await this.api.libraryRemove(it.infoHash, it.fileIndex).catch(this.onError);
              this.refresh();
            },
          },
          icon(ICONS.trash, { size: 16 }),
        ) : null,
      ),
    );
  }
}
