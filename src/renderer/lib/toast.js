// SPDX-License-Identifier: MIT OR Apache-2.0
// Toasts at the bottom of the window, with an optional action (Undo).

import { h, prefersReducedMotion } from './dom.js';

const DEFAULT_MS = 5000;

export function toast(message, { action = null, onAction = null, ms = DEFAULT_MS, kind = 'info' } = {}) {
  const host = document.getElementById('toasts');
  if (!host) return;
  const el = h('div.toast', { class: kind, role: kind === 'error' ? 'alert' : 'status' }, h('span.toast-text', null, message));
  let timer;
  const dismiss = () => {
    if (el.classList.contains('leaving')) return false;
    clearTimeout(timer);
    el.inert = true;
    el.classList.add('leaving');
    if (prefersReducedMotion()) el.remove();
    else setTimeout(() => el.remove(), 200);
    return true;
  };
  if (action && onAction) {
    el.append(
      h('button.toast-action', {
        type: 'button',
        onclick: () => {
          if (dismiss()) onAction();
        },
      }, action),
    );
  }
  el.append(h('button.toast-close', { type: 'button', 'aria-label': 'Dismiss', onclick: dismiss }, '×'));
  host.append(el);
  while (host.children.length > 4) host.firstElementChild.remove();
  timer = setTimeout(dismiss, ms);
  return dismiss;
}
