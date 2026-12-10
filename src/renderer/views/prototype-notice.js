// SPDX-License-Identifier: MIT OR Apache-2.0
// Torflix in a browser tab says what it is: an experimental prototype. A notice when the page
// opens, with the way to the full disclaimer (the README's section on GitHub), and a
// "Prototype" tag in the rail that shows the notice again at any time.
import { h } from '../lib/dom.js';

/** The full disclaimer: the README's section in this repository. */
export const DISCLAIMER_URL = 'https://github.com/gary23w/torflix#disclaimer-read-this-first';
const KEY = 'torflix.prototypeNotice';

/**
 * Whether to show the notice as the page opens: once, until it has been closed. After that the
 * rail's tag shows it whenever asked.
 * @param {object} o
 * @param {string} o.platform the page's platform ('web' in a browser tab)
 * @param {number} o.seen when the notice was last closed (0: never, or storage is off)
 */
export function shouldShowNotice({ platform, seen }) {
  return platform === 'web' && !seen;
}

export class PrototypeNotice {
  /**
   * @param {object} api the page's `window.tp`
   * @param {object} [opts]
   * @param {Storage} [opts.store]
   */
  constructor(api, { store = globalThis.localStorage } = {}) {
    this.api = api;
    this.store = store;
    this.dialog = null;
  }

  seen() {
    try {
      return Number(this.store.getItem(KEY)) || 0;
    } catch {
      return 0;
    }
  }

  markSeen() {
    try {
      this.store.setItem(KEY, String(Date.now()));
    } catch {
      // private browsing: shown again next time
    }
  }

  /** Called as the page opens: shows the notice if it is due. */
  offer() {
    if (this.dialog || !shouldShowNotice({ platform: this.api.platform, seen: this.seen() })) return false;
    this.show();
    return true;
  }

  show() {
    if (this.dialog) return;
    const opener = document.activeElement;
    // Done by hand, not only on the dialog's 'close' event, which comes late or not at all in a
    // page that is not being drawn (as in bridge-prompt.js).
    const finish = () => {
      if (this.dialog !== dialog) return;
      this.dialog = null;
      this.markSeen();
      if (dialog.open) dialog.close();
      dialog.remove();
      if (opener?.isConnected) opener.focus();
    };
    const ok = h('button.btn.primary', { type: 'button', onclick: finish }, 'I understand');
    const dialog = h('dialog.update-dialog.prototype-notice', { 'aria-labelledby': 'prototype-notice-title', onclose: finish },
      h('h2#prototype-notice-title', null, 'Torflix is an experimental prototype'),
      h('p', null, 'It is a new way for people to stream media, built to explore new ways to potentially monetize creators, actors and influencers in the near future. It is intended as nothing other than that, and it can change, break or stop at any time.'),
      h('p', null, 'Nothing is sold here, and no one shown in it is paid through it or endorses it. Torflix hosts no media: what plays comes from other people sharing a torrent you chose, and the peers you connect to can see your IP address. Stream only what you have the right to.'),
      h('p.muted', null, 'Torflix comes as is, without warranty.'),
      h('div.actions', null, ok,
        h('a.btn.secondary', { href: DISCLAIMER_URL, target: '_blank', rel: 'noopener' }, 'Read the full disclaimer')));
    document.body.append(dialog);
    this.dialog = dialog;
    dialog.showModal();
    ok.focus();
  }
}
