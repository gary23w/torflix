// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The Files view: the torrents opened this session, the chosen torrent's videos in lecture
// order (each with Play), its other files by folder, and a preview of the selected file.

import { h, icon, ICONS, replace } from '../lib/dom.js';
import { formatBytes } from '../../shared/format.js';
import { fileName, folderOf, isPlayable, lectureOrder, mediaNoun, naturalCompare, playableInWebview } from '../../shared/files.js';

export class FilesView {
  constructor(root, { api, onPlay, onDownload, onViewDownloads, onSelectTorrent, onError }) {
    this.root = root;
    this.api = api;
    this.onPlay = onPlay;
    this.onDownload = onDownload;
    this.onViewDownloads = onViewDownloads;
    this.savedFiles = new Map();
    this.savedRequest = 0;
    this.savedPending = false;
    this.onSelectTorrent = onSelectTorrent;
    this.onError = onError;
    this.torrents = [];
    this.torrentId = null;
    this.chooseDownload = false;
    this.selected = null;
    this.details = null;
    this.previewToken = 0;
    this.detailsToken = 0;
    this.pendingDownloads = new Set();
    this.render();
  }

  setTorrents(list) {
    this.torrents = list;
    if (!this.chooseDownload && !this.choosePlay && !this.torrent) this.setTarget(list[0]?.id ?? null);
    this.renderAll();
  }

  get torrent() {
    return this.torrents.find((t) => t.id === this.torrentId) ?? null;
  }

  setTarget(torrentId) {
    if (torrentId === this.torrentId) return;
    this.torrentId = torrentId;
    this.selected = null;
    this.details = null;
    this.detailsToken += 1;
  }

  show(torrentId, { chooseDownload = false, choosePlay = false } = {}) {
    this.chooseDownload = Boolean(chooseDownload && this.onDownload);
    this.choosePlay = Boolean(choosePlay);
    this.savedRequest++;
    this.savedPending = false;
    this.savedFiles.clear();
    this.setTarget(torrentId ?? this.torrent?.id ?? this.torrents[0]?.id ?? null);
    const chooser = this.chooseDownload || this.choosePlay;
    if (chooser) this.selected = null;
    this.main.classList.toggle('download-picker', chooser);
    this.renderAll();
    if (chooser) {
      if (this.chooseDownload) void this.refreshSaved();
      (this.main.querySelector(this.choosePlay ? '[data-play-file]' : '[data-download-file]') ?? this.main.querySelector('h2'))?.focus();
      return;
    }
    const t = this.torrent;
    if (t) {
      const token = ++this.detailsToken;
      this.api.torrentDetails(t.id).then(
        (d) => {
          if (token !== this.detailsToken || this.torrentId !== t.id || this.chooseDownload || this.choosePlay) return;
          this.details = d;
          this.renderPreview();
        },
        () => {},
      );
    }
  }

  async refreshSaved(force = false) {
    const hash = this.torrent?.infoHash;
    if (!hash || !this.chooseDownload || !this.api.offlineItems || (this.savedPending && !force)) return;
    const request = ++this.savedRequest;
    this.savedPending = true;
    try {
      const items = await this.api.offlineItems();
      if (request !== this.savedRequest || this.torrent?.infoHash !== hash) return;
      const saved = new Map();
      for (const item of items) {
        if (item.infoHash !== hash) continue;
        const p = item.progress;
        const label = p?.state === 'complete' ? 'Ready offline' : p?.waitReason === 'expired' ? 'Expired' :
          p?.state === 'failed' && p.retry === false ? 'Needs attention' : 'In Downloads';
        saved.set(item.fileIndex, label);
      }
      if (saved.size !== this.savedFiles.size || [...saved].some(([i, label]) => this.savedFiles.get(i) !== label)) {
        this.savedFiles = saved;
        this.renderMain();
      }
    } catch {
      // A transient catalogue failure leaves the last known statuses visible until the next poll.
    } finally {
      if (request === this.savedRequest) this.savedPending = false;
    }
  }

  render() {
    this.left = h('aside.files-torrents', { 'aria-label': 'Torrents' });
    this.main = h('section.files-main', { 'aria-label': 'Files' });
    this.preview = h('aside.files-preview', { 'aria-label': 'File preview', tabindex: '0', hidden: true });
    replace(this.root, h('div.files-layout', null, this.left, this.main, this.preview));
  }

  renderAll() {
    this.renderLeft();
    this.renderMain();
    this.renderPreview();
  }

  renderLeft() {
    replace(
      this.left,
      h('h3', null, 'Torrents'),
      this.torrents.length === 0
        ? h('p.empty', { style: { padding: '0 0.4rem', fontSize: '0.85rem' } }, 'Nothing opened yet.')
        : h(
            'ul',
            null,
            this.torrents.map((t) => {
              const n = t.files.filter(isPlayable).length;
              return h(
                'li',
                null,
                h(
                  'button',
                  { type: 'button', class: t.id === this.torrentId ? 'active' : '',
                    onclick: () => this.onSelectTorrent ? this.onSelectTorrent(t.id) : this.show(t.id) },
                  h('span.name', null, t.name),
                  h('span.meta', null, `${formatBytes(t.totalLength)} · ${n} ${mediaNoun(t.files, n)}`),
                ),
              );
            }),
          ),
    );
  }

  renderMain() {
    const t = this.torrent;
    const chooser = this.chooseDownload || this.choosePlay;
    const chooserTitle = this.choosePlay ? 'Choose a file to play' : 'Choose a file to download';
    const active = this.main.contains(document.activeElement) ? document.activeElement : null;
    const focusKey = active?.dataset.key;
    if (chooser && !t) {
      const heading = h('h2', { tabindex: '-1' }, chooserTitle);
      replace(this.main, heading, h('p.empty', null, 'This torrent is no longer open.'));
      if (active) heading.focus({ preventScroll: true });
      return;
    }
    if (!t) return replace(this.main, h('p.empty', null, 'Open a torrent, or add one from a search, to see its files here.'));
    const orderedMedia = lectureOrder(t.files);
    const media = chooser ? orderedMedia.filter((file) => file.length > 0) : orderedMedia;
    const repeatedNames = new Set();
    const seenNames = new Set();
    for (const { path } of chooser ? media : []) {
      const name = fileName(path);
      if (seenNames.has(name)) repeatedNames.add(name);
      seenNames.add(name);
    }
    const others = chooser ? [] : t.files.filter((f) => !isPlayable(f)).sort((a, b) => naturalCompare(a.path, b.path));
    const folders = new Map();
    for (const f of others) {
      const folder = folderOf(f.path);
      if (!folders.has(folder)) folders.set(folder, []);
      folders.get(folder).push(f);
    }
    const row = (f, playable) => {
      const key = `${t.id}-${f.index}`;
      const pending = this.pendingDownloads.has(key);
      const saved = chooser && this.savedFiles.get(f.index);
      return h(
        'li.file-row',
        {
          class: this.selected === f.index ? 'selected' : '',
          tabindex: chooser ? null : '0',
          dataset: { key: `file-${key}` },
          onclick: chooser ? null : () => this.select(f.index),
          ondblclick: chooser ? null : (e) => {
            if (playable && !e.target.closest('button')) this.onPlay({ torrent: t, file: f });
          },
          onkeydown: chooser ? null : (e) => {
            if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return;
            e.preventDefault();
            if (e.repeat) return;
            if (playable && e.key === 'Enter') this.onPlay({ torrent: t, file: f });
            else this.select(f.index);
          },
        },
        h('span.kind', null, icon(f.kind === 'audio' ? ICONS.music : f.kind === 'video' ? ICONS.film : ICONS.files, { size: 15 })),
        h('span.name', { title: f.path }, fileName(f.path),
          chooser && repeatedNames.has(fileName(f.path)) ? h('span.dim', null, ' · ' + folderOf(f.path)) : null,
          !chooser && playable && !playableInWebview(f.path) ? h('span.dim', null, ' · needs a full player') : null),
        h('span.size', null, formatBytes(f.length)),
        playable
          ? h(
              'span.actions',
              null,
              this.chooseDownload ? null : h('button.btn.primary.small', {
                type: 'button', dataset: { key: `play-${key}`, playFile: '' }, 'aria-label': `Play ${f.path}`, onclick: (e) => (e.stopPropagation(), this.onPlay({ torrent: t, file: f })),
              }, 'Play'),
              !this.choosePlay && this.onDownload && f.length > 0 ? h(chooser ? 'button.btn.primary.small' : 'button.btn.small', {
                type: 'button', dataset: { key: `download-${key}`, downloadFile: '' },
                'aria-label': saved ? `${saved}: ${f.path}. View downloads` : `Download ${chooser ? f.path : fileName(f.path)}`, 'aria-disabled': String(pending),
                onclick: async (e) => {
                  e.stopPropagation();
                  if (this.pendingDownloads.has(key)) return;
                  if (saved) return this.onViewDownloads?.();
                  this.pendingDownloads.add(key);
                  this.renderMain();
                  try {
                    await this.onDownload({ torrent: t, file: f, chooseDownload: chooser });
                    if (chooser && this.torrent?.infoHash === t.infoHash) await this.refreshSaved(true);
                  } catch (err) {
                    this.onError(err);
                  } finally {
                    this.pendingDownloads.delete(key);
                    this.renderMain();
                  }
                },
              }, pending ? 'Checking…' : saved || 'Download') : null,
            )
          : h('span'),
      );
    };
    replace(
      this.main,
      h(
        'div.head',
        null,
        h('h2', chooser ? { tabindex: '-1' } : { title: t.name }, chooser ? chooserTitle : t.name),
        h(
          'div',
          { style: { display: 'flex', gap: '0.4rem', flex: 'none' } },
          !chooser && media.length > 0 ? h('button.btn.primary.small', {
            type: 'button', dataset: { key: `play-${t.id}` }, onclick: () => this.onPlay({ torrent: t, file: null }),
          }, icon(ICONS.play, { size: 13, cls: 'fill' }), 'Play') : null,
        ),
      ),
      chooser ? h('p.note', null, t.name) : null,
      h('h3', null, media.length === 0 ? 'No videos or tracks' : `${media.length} ${mediaNoun(t.files, media.length)}`),
      media.length > 0 ? h('ul.file-rows', null, media.map((f) => row(f, true))) : null,
      others.length > 0 ? h('h3', null, `${others.length} other ${others.length === 1 ? 'file' : 'files'}`) : null,
      [...folders.entries()].map(([folder, files]) => [folder ? h('p.folder-head', null, folder) : null, h('ul.file-rows', null, files.map((f) => row(f, false)))]),
    );
    if (focusKey) [...this.main.querySelectorAll('[data-key]')].find((element) => element.dataset.key === focusKey)?.focus({ preventScroll: true });
  }

  select(index) {
    this.selected = index;
    this.main.querySelector('.file-row.selected')?.classList.remove('selected');
    this.main.querySelector(`[data-file-index="${CSS.escape(String(index))}"]`)?.classList.add('selected');
    this.renderPreview();
    // Compact layouts put the preview above the list.
    if (this.preview.offsetTop < this.main.offsetTop) this.preview.focus();
  }

  returnToFile(index) {
    // A refresh can replace the entire list while the preview holds focus.
    const row = this.main.querySelector(`[data-file-index="${index}"]`) ?? this.main.querySelector('.file-row');
    row?.focus();
  }

  async renderPreview() {
    const token = ++this.previewToken;
    const t = this.torrent;
    this.preview.hidden = !t;
    if (!t) return replace(this.preview);
    const file = this.selected === null ? null : t.files.find((f) => f.index === this.selected);
    const d = this.details;
    const info = h(
      'dl.kv',
      null,
      h('dt', null, 'Files'),
      h('dd', null, String(t.files.length)),
      h('dt', null, 'Size'),
      h('dd', null, formatBytes(t.totalLength)),
      h('dt', null, 'Info hash'),
      h('dd', null, h('code', { style: { fontSize: '0.75rem' } }, t.infoHash)),
      d ? [h('dt', null, 'Pieces'), h('dd', null, formatBytes(d.pieceLength)), h('dt', null, 'Trackers'), h('dd', null, `${d.udpTrackers} UDP · ${d.httpTrackers} HTTP · ${d.webSeeds} web seeds`)] : null,
      d?.createdBy ? [h('dt', null, 'Created by'), h('dd', null, d.createdBy)] : null,
      d?.createdMs ? [h('dt', null, 'Created'), h('dd', null, new Date(d.createdMs).toLocaleDateString())] : null,
      d?.comment ? [h('dt', null, 'Comment'), h('dd', null, d.comment)] : null,
    );
    if (!file) return replace(this.preview, h('h3', null, 'About this torrent'), info);
    const body = h('div', null, h('p.note', null, 'Loading preview…'));
    const previousBack = this.preview.querySelector('.back-to-file');
    const restoreFocus = previousBack && document.activeElement === previousBack;
    const back = h('button.btn.secondary.small.back-to-file', { type: 'button', onclick: () => this.returnToFile(file.index) }, 'Back to file');
    replace(this.preview, back, h('h3', null, fileName(file.path)), h('p.note', null, `${formatBytes(file.length)} · ${file.kind}`), body, h('h3', { style: { marginTop: '1.25rem' } }, 'About this torrent'), info);
    if (restoreFocus) back.focus({ preventScroll: true });
    try {
      const p = await this.api.previewFile(t.id, file.index);
      if (token !== this.previewToken) return;
      if (p.kind === 'image') replace(body, h('img', { src: p.image, alt: '' }));
      else if (p.kind === 'text') replace(body, h('pre', null, p.text), p.truncated ? h('p.note', null, 'Cut at 64 KiB.') : null);
      else replace(body, h('p.note', null, p.note ?? 'No preview.'));
    } catch (err) {
      if (token === this.previewToken) replace(body, h('p.note', null, err.message));
    }
  }
}
