// SPDX-License-Identifier: MIT OR Apache-2.0
// The Library combines verified offline files with watch progress on this device.

import { h, replace, icon, ICONS } from '../lib/dom.js';
import { episodeLabel } from '../../shared/episodes.js';
import { formatBytes, formatEtaLong, formatTime } from '../../shared/format.js';
import { fileKey, mergeLibraryItem, resumePosition } from '../../shared/watch.js';

const historyDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export class LibraryView {
  constructor(root, { api, onPlay, onQueuePlay, onQueueSkip, onQueueRemove, onError }) {
    this.root = root;
    this.api = api;
    this.onPlay = onPlay;
    this.onQueuePlay = onQueuePlay;
    this.onQueueSkip = onQueueSkip;
    this.onQueueRemove = onQueueRemove;
    this.onError = onError;
    this.items = [];
    this.ready = [];
    this.historyRequest = 0;
    this.readyRequest = 0;
    this.render();
  }

  async refresh(focusFile) {
    if (focusFile !== undefined) this.focusFile = focusFile;
    const request = ++this.historyRequest;
    void this.refreshOffline();
    try {
      const [items, history] = await Promise.all([this.api.libraryItems(), this.api.continueHistory?.()]);
      if (request !== this.historyRequest) return;
      this.items = items;
      this.peerPositions = new Map((history ?? []).filter((row) => row.infoHash && Number.isFinite(row.peerPositionSecs))
        .map((row) => [fileKey(row), row.peerPositionSecs]));
      this.hasSyncedHistory = Boolean(history?.length);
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
    this.queueList = h('ul.library-list');
    this.queueSection = h('section', { hidden: true }, h('h3', null, 'Playback queue'), this.queueList);
    this.empty = h('p.empty', null, 'No finished downloads or watch history yet.');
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
        await this.refresh();
        this.updateClearMessage();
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
        this.list,
        this.queueSection,
        this.empty,
      ),
    );
    this.renderList();
  }

  updateClearMessage() {
    this.clearMessage.textContent = 'Clear watch history and saved resume positions from this device? Your downloads will stay here. New progress from a paired device can sync again.';
  }

  setPlaybackQueue(queue) {
    const items = queue.items.filter((item) => !item.playbackOnly);
    const active = this.queueList.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    this.queueSection.hidden = items.length === 0;
    this.empty.hidden = Boolean(items.length || this.items.length || this.ready.length);
    replace(this.queueList, items.map((item) => {
      const button = (name, label, action) => h('button.btn.small', { type: 'button',
        dataset: { key: `queue-${item.id}-${name}` }, onclick: action }, label);
      return h('li.library-item', null, h('span.title', null, item.title), h('span.sub', null, item.skipped ? 'Skipped' : item.played ? 'Played' : 'Queued'),
        h('div.actions', null,
          button('play', 'Play', () => this.onQueuePlay(item)),
          button('skip', item.skipped ? 'Include in queue' : 'Skip in queue', () => this.onQueueSkip(item.id, !item.skipped)),
          button('remove', 'Remove', () => this.onQueueRemove(item.id))));
    }));
    if (active) {
      const next = [...this.queueList.querySelectorAll('button')].find((button) => button.dataset.key === active);
      (next ?? this.heading).focus({ preventScroll: true });
    }
  }

  renderList() {
    const focused = document.activeElement;
    const row = this.list.contains(focused) && focused.closest('[data-file]');
    const oldIndex = row ? [...this.list.querySelectorAll('[data-file]')].indexOf(row) : -1;
    const action = row ? [...row.querySelectorAll('button')].indexOf(focused) : -1;
    this.clearButton.disabled = this.items.length === 0 && !this.hasSyncedHistory;
    this.empty.hidden = Boolean(this.items.length || this.ready.length || !this.queueSection.hidden);
    this.updateClearMessage();
    if (!this.items.length && !this.ready.length) {
      if (row) this.heading.focus();
      return replace(this.list);
    }
    const history = new Map(this.items.map((it) => [fileKey(it), it]));
    const readyKeys = new Set(this.ready.map(fileKey));
    const historyOnly = this.items.filter((it) => !readyKeys.has(fileKey(it)));
    const section = (label, items, offline) => items.length ? [
      h('h3', null, label),
      h('ul.library-list', null, items.map((it) => {
        const watch = history.get(fileKey(it));
        return this.renderRow(mergeLibraryItem(watch, it), watch, offline);
      })),
    ] : [];
    replace(this.list, section('Ready offline', this.ready, true), section('Watch history', historyOnly, false));
    if (this.focusFile && readyKeys.has(this.focusFile)) {
      const target = [...this.list.querySelectorAll('[data-file]')].find((row) => row.dataset.file === this.focusFile);
      target?.querySelector('button')?.focus();
      target?.scrollIntoView?.({ block: 'nearest' });
      this.focusFile = null;
      return;
    }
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
    const canResume = resumePosition(it) !== null;
    const state = it.completed && !canResume ? 'Watched' : canResume && left !== null ? `${formatTime(left)} left · stopped at ${formatTime(it.positionSecs)}` : it.positionSecs > 0 ? `Stopped at ${formatTime(it.positionSecs)}` : 'Opened';
    const context = it.episode ? `${it.episode.series} · ${episodeLabel(it.episode.season, it.episode.episode)}` : it.torrentName;
    const details = [context !== it.title ? context : null, it.sizeBytes ? formatBytes(it.sizeBytes) : null];
    const lastActivity = watch?.lastPlayedAtSecs ?? watch?.updatedAtSecs;
    const date = new Date((lastActivity ?? NaN) * 1000);
    if (Number.isFinite(date.getTime())) details.push(`${watch.lastPlayedAtSecs ? 'Last played' : 'Last activity'} ${historyDate.format(date)}`);
    const peer = this.peerPositions?.get(fileKey(it));
    const otherPosition = Number.isFinite(peer) && Math.abs(peer - (it.positionSecs ?? 0)) >= 10 &&
      resumePosition({ positionSecs: peer, durationSecs: it.durationSecs }) !== null;
    const offlineLabel = canResume ? 'Continue offline' : 'Play offline';
    const historyLabel = canResume ? 'Continue' : it.completed ? 'Play again' : 'Play';
    const bar = h('div.bar.watched', { style: { width: `${it.completed && !canResume ? 100 : pct}%` } });
    return h(
      'li.library-item',
      { dataset: { file: fileKey(it) } },
      h('span.title', { title: it.title }, it.title),
      h('span.sub', null, details.filter(Boolean).join(' · ')),
      watch ? h('span.sub', null, watch.watchTimeSecs > 0 ? `${state} · ${formatEtaLong(watch.watchTimeSecs)} watched` : state) : null,
      watch ? h('div.progress', null, bar) : null,
      h(
        'div.actions',
        null,
        h('button.btn.primary.small', { type: 'button', onclick: () => this.onPlay(it, offline) }, icon(ICONS.play, { size: 14, cls: 'fill' }), offline ? offlineLabel : historyLabel),
        otherPosition ? h('button.btn.secondary.small', {
          type: 'button', onclick: () => this.onPlay({ ...it, positionSecs: peer, replaying: true }, offline),
        }, `Other device · ${formatTime(peer)}`) : null,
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
