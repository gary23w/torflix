// SPDX-License-Identifier: MIT OR Apache-2.0
// Torflix choice fields use a button and an HTML dialog so Android WebView does
// not send the options to its system picker. Arrow movement matches the TV rail.

import { h, icon, ICONS, replace, setIfChanged } from './dom.js';
import { pickNext } from './tv.js';

let openMenu = null;
const heldActivation = (event) => event.repeat && (event.key === 'Enter' || event.key === ' ');

export function choosingWithin(root) {
  return Boolean(openMenu && root.contains(openMenu.field.button));
}

export function closeChoiceMenu(restoreFocus = true) {
  openMenu?.close(restoreFocus);
}

export class ChoiceField {
  constructor(label, options, { value, layout = 'list', attrs, onSelect, onChange, onClose } = {}) {
    Object.assign(this, { label, layout, onSelect, onChange, onClose });
    this.options = [];
    this.caption = h('span.choice-caption');
    this.button = h('button.choice-trigger', { ...attrs, type: 'button', 'aria-haspopup': 'dialog', 'aria-expanded': 'false',
      onkeydown: (event) => {
        if (heldActivation(event)) event.preventDefault();
        else if (event.key === 'ArrowDown' && !event.ctrlKey && !event.metaKey) {
          // TV arrows are handled by spatial navigation before they reach the field.
          event.preventDefault();
          this.button.click();
        }
      },
      onclick: () => {
        if (openMenu?.field === this) return;
        closeChoiceMenu(false);
        openMenu = new ChoiceMenu(this);
        openMenu.open();
      },
    }, this.caption, icon(ICONS.chevronDown, { size: 16 }));
    this.setOptions(options);
    this.value = value ?? options[0]?.[0] ?? '';
  }

  get value() { return this.button.value; }
  set value(key) {
    if (this.setValue(key) && openMenu?.field === this) openMenu.refresh();
  }

  setValue(key) {
    const option = this.options.find(([value]) => value === String(key));
    const caption = option?.[1] ?? '';
    const before = this.value;
    this.button.value = option?.[0] ?? '';
    setIfChanged(this.caption, 'textContent', caption);
    this.button.setAttribute('aria-label', caption ? this.label + ', ' + caption : this.label);
    this.button.disabled = !this.options.length;
    return before !== this.value;
  }

  setOptions(options, preserve = false) {
    const old = this.options.find(([key]) => key === this.value);
    if (preserve && old && !options.some(([key]) => key === old[0])) options = [...options, old];
    if (this.options.length === options.length && options.every(([key, label], i) =>
      this.options[i][0] === key && this.options[i][1] === label)) return;
    this.options = options;
    this.setValue(old && options.some(([key]) => key === old[0]) ? old[0] : options[0]?.[0]);
    if (openMenu?.field === this) openMenu.refresh();
  }

  choose(value) {
    if (!this.options.some(([key]) => key === value)) return;
    const changed = this.setValue(value);
    if (openMenu?.field === this) closeChoiceMenu();
    this.onSelect?.(value);
    if (changed) this.onChange?.(value);
  }
}

const decadeOf = (year) => /^\d{4}$/.test(year) ? Math.floor(Number(year) / 10) * 10 : null;

class ChoiceMenu {
  constructor(field) {
    this.field = field;
    this.decade = field.layout === 'years' ? decadeOf(field.value) : null;
    this.title = h('h2#choice-title');
    this.backButton = h('button.choice-icon', { type: 'button', 'aria-label': 'Back to decades', onclick: () => this.back() }, icon(ICONS.back));
    const close = h('button.choice-icon', { type: 'button', 'aria-label': 'Close menu', onclick: () => this.close() }, icon(ICONS.close));
    this.body = h('div.choice-body');
    this.dialog = h('dialog.choice-dialog#choice-dialog', { 'aria-labelledby': 'choice-title', 'aria-modal': 'true',
      onclick: (event) => { if (event.target === this.dialog) this.close(); },
      onkeydown: (event) => this.keydown(event),
      oncancel: (event) => { event.preventDefault(); this.back(); },
    }, h('section.choice-panel', null, h('header.choice-header', null, this.backButton, this.title, close), this.body));
  }

  open() {
    const trigger = this.field.button;
    (trigger.closest('.menu, .view') ?? document.body).append(this.dialog);
    trigger.setAttribute('aria-expanded', 'true');
    trigger.setAttribute('aria-controls', 'choice-dialog');
    this.render();
    this.dialog.showModal();
    this.focusChoice(this.field.value);
  }

  close(restore = true) {
    if (openMenu !== this) return;
    openMenu = null;
    const trigger = this.field.button;
    trigger.setAttribute('aria-expanded', 'false');
    trigger.removeAttribute('aria-controls');
    this.dialog.close();
    this.dialog.remove();
    if (restore && trigger.isConnected) trigger.focus({ preventScroll: true });
    this.field.onClose?.();
  }

  back() {
    if (this.decade === null) return this.close();
    const decade = this.decade;
    this.decade = null;
    this.render();
    this.focusChoice(String(decade), 'decade');
  }

  refresh() {
    const { choice, decade } = document.activeElement?.dataset ?? {};
    const scroll = this.body.scrollTop;
    if (!this.field.options.length) return this.close();
    if (this.decade !== null && !this.field.options.some(([key]) => decadeOf(key) === this.decade)) this.decade = null;
    this.render();
    this.body.scrollTop = scroll;
    if (choice !== undefined || decade !== undefined || !this.dialog.contains(document.activeElement)) {
      this.focusChoice(choice ?? decade ?? this.field.value, decade !== undefined ? 'decade' : 'choice');
    }
  }

  focusChoice(value, attr = 'choice') {
    const buttons = [...this.body.querySelectorAll('button')];
    const target = buttons.find((b) => b.dataset[attr] === value) ?? buttons[0];
    if (target) this.focus(target);
  }

  focus(button) {
    button.focus({ preventScroll: true });
    button.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  option(key, label, name = label) {
    const selected = key === this.field.value;
    return h('button.choice-option', { type: 'button', dataset: { choice: key }, 'aria-label': name,
      'aria-pressed': String(selected), onclick: () => this.field.choose(key),
    }, h('span', null, label), selected ? icon(ICONS.check, { size: 18 }) : null);
  }

  section(buttons, { heading, columns = 1 } = {}) {
    if (!buttons.length) return null;
    return h('div.choice-section', { role: heading ? 'group' : null, 'aria-label': heading },
      heading ? h('h3', null, heading) : null, h('div.choice-grid', { class: 'cols-' + columns }, buttons));
  }

  render() {
    const { label, layout, options } = this.field;
    this.prefix = '';
    this.backButton.hidden = this.decade === null;
    this.title.textContent = this.decade === null ? label : label + ' · ' + this.decade + 's';
    if (layout === 'years') {
      if (this.decade !== null) {
        const years = options.filter(([key]) => decadeOf(key) === this.decade);
        return replace(this.body, this.section(years.map(([key, text]) => this.option(key, text)), { columns: 3 }));
      }
      const decades = [...new Set(options.map(([key]) => decadeOf(key)).filter((n) => n !== null))];
      return replace(this.body, this.section(options.filter(([key]) => !key).map(([key, text]) => this.option(key, text))),
        this.section(decades.map((n) => h('button.choice-option.choice-decade', { type: 'button', dataset: { decade: String(n) },
          onclick: () => { this.decade = n; this.render(); this.focusChoice(this.field.value); },
        }, n + 's', icon(ICONS.chevronRight, { size: 15 }))), { heading: 'Decade', columns: 3 }));
    }
    if (layout === 'categories') {
      const types = [], groups = new Map();
      for (const [key, name] of options) {
        const split = name.indexOf(' · ');
        if (split < 0) { types.push(this.option(key, name)); continue; }
        const group = name.slice(0, split);
        if (!groups.has(group)) groups.set(group, []);
        groups.get(group).push(this.option(key, name.slice(split + 3), name));
      }
      // Title types are one press away, in the same order as the format groups below.
      const order = new Set([...options.filter(([, name]) => !name.includes(' · ')).map(([, name]) => name), ...groups.keys()]);
      return replace(this.body, this.section(types, { columns: 2 }),
        [...order].filter((name) => groups.has(name)).map((name) => this.section(groups.get(name), { heading: name, columns: 2 })));
    }
    const columns = layout === 'grid' || options.length > 10 ? 2 : 1;
    replace(this.body, this.section(options.map(([key, text]) => this.option(key, text)), { columns }));
  }

  keydown(event) {
    event.stopPropagation();
    const { key } = event;
    if (heldActivation(event)) { event.preventDefault(); return; }
    if (key === 'Escape' || key === 'BrowserBack' || key === 'Backspace' || (event.altKey && key === 'ArrowLeft')) {
      event.preventDefault();
      return this.back();
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const buttons = [...this.dialog.querySelectorAll('button')].filter((b) => !b.hidden);
    const active = document.activeElement;
    let next;
    if (key === 'Tab') {
      if (event.shiftKey && active === buttons[0]) next = buttons.at(-1);
      else if (!event.shiftKey && active === buttons.at(-1)) next = buttons[0];
      else return;
    } else if (key === 'Home' || key === 'End') {
      const options = [...this.body.querySelectorAll('button')];
      next = key === 'Home' ? options[0] : options.at(-1);
    } else if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(key)) {
      if (!this.dialog.contains(active)) { event.preventDefault(); return this.focusChoice(this.field.value); }
      next = pickNext(active.getBoundingClientRect(), buttons.filter((b) => b !== active)
        .map((b) => ({ rect: b.getBoundingClientRect(), item: b })), key.slice(5).toLowerCase());
    } else if (key.length === 1 && key.trim() && !event.isComposing) {
      // Keep the native selector's type-to-find behaviour for keyboards.
      const letter = key.toLocaleLowerCase();
      if (event.timeStamp - this.lastTyped > 700) this.prefix = '';
      this.lastTyped = event.timeStamp;
      const cycle = !this.prefix || this.prefix === letter;
      this.prefix = cycle ? letter : this.prefix + letter;
      const options = [...this.body.querySelectorAll('button')];
      const from = cycle ? options.indexOf(active) + 1 : 0;
      next = [...options.slice(from), ...options.slice(0, from)].find((b) =>
        [b.textContent, b.getAttribute('aria-label')].some((name) => name?.toLocaleLowerCase().startsWith(this.prefix)));
    } else return;
    event.preventDefault();
    if (next) this.focus(next);
  }
}
