// SPDX-License-Identifier: MIT OR Apache-2.0
// The navigation rail: back and forward, the views, Settings at the bottom.

import { h, icon, ICONS, replace } from '../lib/dom.js';

const ITEMS = [
  { view: 'browse', label: 'Browse', title: 'What performs best on the swarm (Ctrl+B)', icon: ICONS.browse },
  { view: 'search', label: 'Search', title: 'Search (Ctrl+F)', icon: ICONS.search },
  { view: 'community', label: 'Social', title: 'Torflix Social: what members post, review and repost', icon: 'M8.5 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM16.5 11.5a2.5 2.5 0 1 0 0-5M3 19a5.5 5.5 0 0 1 11 0M16.5 14.5A4.5 4.5 0 0 1 21 19' },
  { view: 'open', label: 'Open', title: 'Open a link or .torrent file (Ctrl+O)', icon: ICONS.open },
  { view: 'downloads', label: 'Downloads', title: 'Downloads on this device', icon: ICONS.download },
  { view: 'library', label: 'Library', title: 'Library and watch progress', icon: ICONS.library },
  { view: 'files', label: 'Files', title: 'Files of the opened torrents', icon: ICONS.files },
  { view: 'player', label: 'Playing', title: 'The video playing', icon: ICONS.player },
];

export class Rail {
  constructor(root, { onNavigate, onBack, onForward, onPrototype = null, offline = false }) {
    this.root = root;
    this.onNavigate = onNavigate;
    this.onBack = onBack;
    this.onForward = onForward;
    this.items = offline ? ITEMS : ITEMS.filter((item) => item.view !== 'downloads');
    // Given (in a browser tab), a "Prototype" tag above Settings shows what that means.
    this.onPrototype = onPrototype;
    // `social` stays false until the settings say Social is on, so it never flashes up.
    this.state = { current: 'search', canBack: false, canForward: false, hasTorrent: false, playing: false, upcoming: 0, social: false };
    this.render();
  }

  update(patch) {
    Object.assign(this.state, patch);
    this.render();
  }

  render() {
    // Every button is drawn anew: the one with keyboard or remote focus gets it back after.
    const focused = this.root.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    this.draw();
    if (focused) this.root.querySelector(`[data-key="${focused}"]`)?.focus({ preventScroll: true });
  }

  draw() {
    const s = this.state;
    const items = this.items.filter((it) => it.view !== 'community' || s.social).map((it) => {
      const disabled = it.view === 'files' && !s.hasTorrent;
      const wrap = h('span.iconwrap', null, icon(it.icon, { size: 19 }));
      if (it.view === 'player' && s.upcoming > 0) wrap.append(h('span.badge', { 'aria-hidden': 'true' }, s.upcoming > 99 ? '99+' : String(s.upcoming)));
      if (it.view === 'player' && s.playing && s.upcoming === 0) wrap.append(h('span.live', { 'aria-hidden': 'true' }));
      const title = it.view === 'files' ? (s.hasTorrent ? 'Files of the opened torrents' : 'Files (open a torrent first)') : it.view === 'player' ? (s.playing ? 'Back to the video' : 'Nothing is playing') : it.title;
      return h(
        'li',
        null,
        h(
          'button.item',
          {
            type: 'button',
            dataset: { key: it.view },
            class: s.current === it.view ? 'active' : '',
            'aria-label': it.view === 'player' && s.upcoming > 0 ? `${it.label}, ${s.upcoming} up next` : it.label,
            'aria-current': s.current === it.view ? 'page' : null,
            title,
            disabled,
            onclick: () => this.onNavigate(it.view),
          },
          wrap,
          h('span.label', { 'aria-hidden': 'true' }, it.label),
        ),
      );
    });
    replace(
      this.root,
      h('div.brand', { title: 'Torflix' }, h('img', { src: '../assets/mark.svg', alt: 'Torflix' })),
      h(
        'div.history',
        null,
        h('button.step', { type: 'button', dataset: { key: 'back' }, 'aria-label': 'Back', title: 'Back (Alt+←)', disabled: !s.canBack, onclick: this.onBack }, icon(ICONS.back, { size: 16 })),
        h('button.step', { type: 'button', dataset: { key: 'forward' }, 'aria-label': 'Forward', title: 'Forward (Alt+→)', disabled: !s.canForward, onclick: this.onForward }, icon(ICONS.forward, { size: 16 })),
      ),
      h('ul', null, items),
      this.onPrototype
        ? h('button.prototype-tag', { type: 'button', dataset: { key: 'prototype' }, title: 'Torflix is an experimental prototype: what that means', onclick: this.onPrototype }, 'Prototype')
        : null,
      h(
        'button.item.settings',
        { type: 'button', dataset: { key: 'settings' }, class: s.current === 'settings' ? 'active' : '', 'aria-current': s.current === 'settings' ? 'page' : null, title: 'Settings (Ctrl+,)', onclick: () => this.onNavigate('settings') },
        h('span.iconwrap', null, icon(ICONS.settings, { size: 19 })),
        h('span.label', null, 'Settings'),
      ),
    );
  }
}
