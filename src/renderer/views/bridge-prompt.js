// SPDX-License-Identifier: MIT OR Apache-2.0
// Torflix in a browser tab, for somebody who has not joined Torflix Social: bridges (and the
// relay) serve members only, so a video nobody shares with tabs directly does not start for
// them. When they press play they are told so, once in a while, with the way to join and
// where the app is.
import { h } from '../lib/dom.js';

/** Where the apps are: the repository's latest release. */
export const APP_URL = 'https://github.com/gary23w/torflix/releases/latest';
/** Put off ("Not now"), the prompt stays away this long. */
export const PROMPT_AGAIN_MS = 3 * 24 * 60 * 60 * 1000;
const KEY = 'torflix.bridgePrompt';

/**
 * Whether to show the prompt now.
 * @param {object} o
 * @param {string} o.platform the page's platform ('web' in a browser tab)
 * @param {{available?: boolean, account?: object|null}|null} o.status Torflix Social's status
 * @param {number} o.last when the prompt was last put off (0: never)
 * @param {number} o.now
 */
export function shouldPrompt({ platform, status, last, now }) {
  if (platform !== 'web') return false;
  // No service to join, or a member already.
  if (!status?.available || status.account) return false;
  return now - last >= PROMPT_AGAIN_MS;
}

export class BridgePrompt {
  /**
   * @param {object} api the page's `window.tp`
   * @param {object} opts
   * @param {() => void} opts.onJoin opens Torflix Social, where joining is
   * @param {Storage} [opts.store]
   */
  constructor(api, { onJoin, store = globalThis.localStorage }) {
    this.api = api;
    this.onJoin = onJoin;
    this.store = store;
    this.dialog = null;
  }

  last() {
    try {
      return Number(this.store.getItem(KEY)) || 0;
    } catch {
      return 0;
    }
  }

  putOff() {
    try {
      this.store.setItem(KEY, String(Date.now()));
    } catch {
      // private browsing: asked again next time
    }
  }

  /** Called when a play starts: shows the prompt if it is due. Never holds the play up. */
  async offer() {
    if (this.dialog || this.api.platform !== 'web') return false;
    const status = await this.api.social('status').catch(() => null);
    if (this.dialog || !shouldPrompt({ platform: this.api.platform, status, last: this.last(), now: Date.now() })) return false;
    this.show();
    return true;
  }

  show() {
    const opener = document.activeElement;
    // Shown once, then left alone for a while, whichever way it was closed. Done by hand, not
    // only on the dialog's 'close' event: that event comes late, or not at all in a page that
    // is not being drawn.
    const finish = () => {
      if (this.dialog !== dialog) return;
      this.dialog = null;
      this.putOff();
      if (dialog.open) dialog.close();
      dialog.remove();
      if (opener?.isConnected) opener.focus();
    };
    const later = h('button.btn.secondary', { type: 'button', onclick: finish }, 'Not now');
    const join = h('button.btn.primary', { type: 'button', onclick: () => {
      finish();
      this.onJoin();
    } }, 'Join Torflix Social');
    const dialog = h('dialog.update-dialog', { 'aria-labelledby': 'bridge-prompt-title', onclose: finish },
    h('h2#bridge-prompt-title', null, 'Get more videos to play here'),
    h('p', null, 'A browser tab cannot reach ordinary torrent peers. Bridges can: Torflix apps that fetch the video you chose and pass it to your tab. They do that for members of Torflix Social.'),
    h('p.muted', null, 'The Torflix app reaches every peer itself, so videos start much faster there than in a browser.'),
    h('div.actions', null, join,
      h('a.btn.secondary', { href: APP_URL, target: '_blank', rel: 'noopener', onclick: finish }, 'Download the app'),
      later));
    document.body.append(dialog);
    this.dialog = dialog;
    dialog.showModal();
    join.focus();
  }
}
