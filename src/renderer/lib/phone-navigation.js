// SPDX-License-Identifier: MIT OR Apache-2.0
import { prefersReducedMotion } from './dom.js';

const DIRECTIONS = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [role="button"]';
import { pickNext } from './focus.js';

/** Groups focus comes back into where it left them: rows of cards, sets of buttons. */
const GROUPS = '.poster-row, .hero-actions, .title-actions, .season-tabs';

export function startPhoneNavigation({ nav }) {
  /** The last control focused anywhere, to find its stand-in when a redraw replaces it. */
  let last = null;
  /** The control last focused on each page outside its menus and panels, to come back to it. */
  const lastOnPage = new WeakMap();
  /** The control last focused in each row of cards or set of buttons (see `entryPoint`). */
  const groupMemory = new WeakMap();

  document.addEventListener('focusin', (e) => {
    if (!(e.target instanceof HTMLElement)) return;
    last = { el: e.target, sig: signature(e.target), rect: e.target.getBoundingClientRect() };
    const group = e.target.closest(GROUPS);
    if (group) groupMemory.set(group, e.target);
    if (overlay()?.contains(e.target)) return;
    const page = pageKey(e.target.closest('.view'));
    if (page) lastOnPage.set(page, {
      el: new WeakRef(e.target),
      key: e.target.dataset.key,
      row: e.target.closest('[data-row]')?.dataset.row,
    });
  });

  // Use the persistent view element except for titles, whose history entries
  // own their focus memory. A redraw can release the old control and its DOM.
  function pageKey(view) {
    return view?.dataset.view === 'title' ? nav.current : view;
  }

  function move(dir) {
    const scope = overlay() ?? document.body;
    const current = document.activeElement;
    if (scope.tagName === 'DIALOG') {
      const target = scope.contains(current) ? current : scope;
      const key = 'Arrow' + dir[0].toUpperCase() + dir.slice(1);
      target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      return;
    }
    if (!(current instanceof HTMLElement) || current === document.body || !scope.contains(current) || !shown(current)) return ensureFocus();
    if ((dir === 'up' || dir === 'down') && current.matches('.files-preview')) {
      const before = current.scrollTop;
      current.scrollTop += (dir === 'down' ? 1 : -1) * current.clientHeight * 0.6;
      if (current.scrollTop !== before) return;
    }
    // Up and down stay on the page or in the rail; only left and right cross between them.
    const rail = document.getElementById('rail');
    const inRail = rail?.contains(current);
    // Along a row of cards, left and right stay in it: at its end, nothing happens (left from
    // its first card still reaches the rail).
    const row = dir === 'left' || dir === 'right' ? current.closest('.poster-row') : null;
    const along = row ? focusables(row).filter((el) => el !== current) : null;
    const from = current.getBoundingClientRect();
    const pool = along && (dir === 'right' || along.some((el) => el.getBoundingClientRect().right <= from.left + 1)) ? along : focusables(scope);
    const candidates = pool
      .filter((el) => el !== current && (dir === 'left' || dir === 'right' || rail?.contains(el) === inRail))
      .map((el) => ({ rect: el.getBoundingClientRect(), item: el }));
    const next = pickNext(from, candidates, dir);
    if (!next) {
      // Up with nothing above: the top of the page (the hero, a title's poster) comes into view.
      const view = current.closest('.view');
      if (dir === 'up' && !inRail && view) glide(view, 'scrollTop', 0);
      return;
    }
    // Into the rail from a page: onto the page's own item, wherever the page was.
    if (rail && !inRail && rail.contains(next)) {
      const here = rail.querySelector('.item.active');
      return focus(here && shown(here) ? here : next);
    }
    focus(dir === 'up' || dir === 'down' ? entryPoint(next, current) : next);
  }

  /**
   * Moving up or down into another group (a row of cards, a set of buttons): back to where the
   * viewer was in it, else to its start (a row's first card on screen, a page's main button),
   * not merely the control that happens to lie nearest above or below.
   */
  function entryPoint(next, from) {
    const group = next.closest(GROUPS);
    if (!group || group === from.closest(GROUPS)) return next;
    // A page's main buttons: back onto Play, as a streaming app's billboard does.
    const main = group.querySelector('[data-autofocus]');
    if (main && shown(main)) return main;
    const kept = groupMemory.get(group);
    if (kept?.isConnected && group.contains(kept) && shown(kept)) return kept;
    if (group.matches('.poster-row')) {
      const edge = group.getBoundingClientRect().left + (parseFloat(getComputedStyle(group).paddingLeft) || 0) - 4;
      return focusables(group).find((el) => el.getBoundingClientRect().left >= edge) ?? next;
    }
    return focusables(group)[0] ?? next;
  }

  function back() {
    const choice = document.querySelector('dialog.choice-dialog[open]');
    if (choice) {
      choice.dispatchEvent(new Event('cancel', { cancelable: true }));
      return;
    }
    const open = openState();
    if (open) {
      // Menus and the Up next card close on Escape.
      const scope = overlay();
      const target = scope?.contains(document.activeElement) ? document.activeElement : (scope ?? document.body);
      target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      if (openState() !== open) {
        // Back to the control the menu or panel was opened from.
        setTimeout(ensureFocus, 0);
        return;
      }
    }
    const active = document.activeElement;
    if (active instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) active.blur();
    if (nav.canBack) return nav.back();
  }

  /** Whether focus is on nothing the viewer can see. */
  function lost() {
    const a = document.activeElement;
    return !(a instanceof HTMLElement) || a === document.body || !a.isConnected || !shown(a);
  }

  /**
   * Puts focus back after a redraw took it: on the same control if the redraw only moved it,
   * else on the control that replaced it (the same kind, with the same label, nearest where the
   * old one was). A text field that was blurred on purpose is left alone.
   */
  function recover() {
    if (!lost() || !last) return false;
    if (last.el.isConnected) {
      if (!shown(last.el) || last.el.matches('input, textarea, select')) return false;
      focus(last.el);
      return document.activeElement === last.el;
    }
    const scope = overlay() ?? document.querySelector('.view.active') ?? document.body;
    const rail = document.getElementById('rail');
    const candidates = focusables(scope);
    if (rail && !scope.contains(rail)) candidates.push(...focusables(rail));
    let standIn = null;
    let nearest = Infinity;
    for (const el of candidates) {
      if (signature(el) !== last.sig) continue;
      const r = el.getBoundingClientRect();
      const distance = Math.hypot(r.left - last.rect.left, r.top - last.rect.top);
      if (distance < nearest) {
        nearest = distance;
        standIn = el;
      }
    }
    if (!standIn) return false;
    focus(standIn);
    return document.activeElement === standIn;
  }

  /**
   * Puts focus somewhere visible when it is on nothing, or on a page that was just hidden: back
   * on the control last used on that page if it is still there (or the one that replaced it: a
   * Browse card redrawn with fresh rows), else the page's own first choice (`data-autofocus`, a
   * title page's Play), else its first control.
   */
  function ensureFocus() {
    const current = document.activeElement;
    const scope = overlay();
    if (current instanceof HTMLElement && current !== document.body && shown(current) && (!scope || scope.contains(current))) return;
    const view = document.querySelector('.view.active');
    const saved = view && !scope ? lastOnPage.get(pageKey(view)) : null;
    const before = saved?.el.deref();
    if (before?.isConnected && view.contains(before) && shown(before)) return focus(before);
    const key = saved?.key;
    if (view && !scope && key) {
      const row = saved.row;
      const same = (row ? view.querySelector(`[data-row="${CSS.escape(row)}"] [data-key="${CSS.escape(key)}"]`) : null) ?? view.querySelector(`[data-key="${CSS.escape(key)}"]`);
      if (same && shown(same)) return focus(same);
    }
    const auto = !scope ? view?.querySelector('[data-autofocus]') : null;
    if (auto && shown(auto)) return focus(auto);
    focusFirst(scope ?? view ?? document.body);
  }

  /**
   * The top-left control of a page or panel (the rail's, if the page has none). A text field
   * comes last: focusing one brings up the on-screen keyboard over everything.
   */
  function focusFirst(scope) {
    const typing = (el) => (el.matches('input:not([type="checkbox"]):not([type="radio"]):not([type="range"]), textarea') ? 1 : 0);
    let first = null;
    for (const el of focusables(scope)) {
      const rank = typing(el);
      const { top, left } = el.getBoundingClientRect();
      if (!first || (rank - first.rank || top - first.top || left - first.left) < 0) {
        first = { el, rank, top, left };
      }
    }
    if (first) focus(first.el);
    else if (scope !== document.body) focusFirst(document.body);
  }

  function command(action) {
    if (action === 'back') { back(); return true; }
    if (Object.values(DIRECTIONS).includes(action)) { move(action); return true; }
    if (action !== 'select') return false;
    if (lost() && !recover()) { ensureFocus(); return true; }
    const active = document.activeElement;
    if (!active || active === document.body || active.closest('[data-view="settings"], [data-key="settings"]')) return false;
    active.click();
    return true;
  }
  return { ensureFocus, command };
}

/** A vertical mouse wheel moves a horizontal shelf until it reaches the end. */
function focus(el) {
  el.focus({ preventScroll: true });
  reveal(el);
}

/** Where a row of cards sits once one of its cards is focused: its heading this far down the screen. */
const ROW_AT = 0.07;
/** A control this near the top of its page shows the page from its top (the hero, a title's buttons). */
const TOP_ZONE = 0.8;

/**
 * Brings the focused control into view the way a TV app does, never just "nearest" (which
 * left the hero's text above the screen, and a card's frame half off it):
 *   - a card in a row: the row comes to the same height every time, and slides so the card is
 *     at its start, the ones before it gone off to the left;
 *   - a control near the top of its page: the page from its very top;
 *   - anything else: in the middle of the screen.
 */
function reveal(el) {
  const view = el.closest('.view');
  if (!view) return el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  const height = view.clientHeight;
  const row = el.closest('.poster-row');
  if (row) {
    const pad = parseFloat(getComputedStyle(row).paddingLeft) || 0;
    // The row is the cards' offset parent. Their layout position is stable while focus scales them.
    glide(row, 'scrollLeft', el.offsetLeft - pad);
    const section = row.closest('.browse-row, .title-section') ?? row;
    // The first row stays under the hero, as it opened.
    const top = topWithin(section, view);
    return glide(view, 'scrollTop', top + section.offsetHeight < height * TOP_ZONE ? 0 : top - height * ROW_AT);
  }
  const top = topWithin(el, view);
  if (top + el.offsetHeight < height * TOP_ZONE) return glide(view, 'scrollTop', 0);
  return glide(view, 'scrollTop', top - (height - el.offsetHeight) / 2);
}

function topWithin(el, scroller) {
  return el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
}

/** How long a scroll takes: quick, so the page keeps up with a held arrow key. */
const GLIDE_MS = 140;
const glides = new WeakMap();

function stopGlide(el) {
  const running = glides.get(el);
  if (!running) return;
  cancelAnimationFrame(running.frame);
  glides.delete(el);
}

/**
 * Scrolls `el` (`scrollTop` or `scrollLeft`) to `target` in a short, eased glide. A new glide
 * starts from wherever the last one had got to, so a held key never queues scrolling up.
 */
function glide(el, prop, target) {
  const max = prop === 'scrollTop' ? el.scrollHeight - el.clientHeight : el.scrollWidth - el.clientWidth;
  const to = Math.round(Math.max(0, Math.min(target, max)));
  const from = el[prop];
  const running = glides.get(el);
  if (running?.to === to && !prefersReducedMotion()) return;
  stopGlide(el);
  if (prefersReducedMotion() || Math.abs(to - from) <= 1) {
    if (from !== to) el[prop] = to;
    return;
  }
  const start = performance.now();
  const animation = { to, frame: 0 };
  const step = (now) => {
    const t = prefersReducedMotion() ? 1 : Math.min(1, Math.max(0, (now - start) / GLIDE_MS));
    el[prop] = from + (to - from) * (1 - (1 - t) ** 3);
    if (t < 1) animation.frame = requestAnimationFrame(step);
    else glides.delete(el);
  };
  animation.frame = requestAnimationFrame(step);
  glides.set(el, animation);
}

/** What makes a redrawn control the same one: its kind, its label, and its rail key if any. */
function signature(el) {
  const label = (el.getAttribute('aria-label') || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 80);
  return `${el.tagName}|${label}|${el.closest('[data-key]')?.dataset.key ?? ''}`;
}

/** An open menu or the Up next card: focus stays inside while it is open. */
function overlay() {
  const choice = document.querySelector('dialog.choice-dialog[open]');
  if (choice) return choice;
  const popup = document.querySelector('.menu .popup');
  if (popup) return popup.closest('.menu');
  const upNext = document.querySelector('.view.active .upnext:not([hidden])');
  return upNext ?? null;
}

/** What is open, as a string that changes when something closes; '' when nothing is. */
function openState() {
  const popups = document.querySelectorAll('.menu .popup').length;
  const upNext = document.querySelector('.view.active .upnext:not([hidden])') ? 1 : 0;
  return popups + upNext === 0 ? '' : `${popups}/${upNext}`;
}

function focusables(scope) {
  return [...scope.querySelectorAll(FOCUSABLE)].filter(shown);
}

function shown(el) {
  if (el.matches(':disabled') || el.getClientRects().length === 0 || el.closest('[hidden], [inert]')) return false;
  return getComputedStyle(el).visibility !== 'hidden';
}
