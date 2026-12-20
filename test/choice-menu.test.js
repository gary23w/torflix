// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { ChoiceField, closeChoiceMenu } from '../src/renderer/lib/choice-menu.js';
import { Element } from './helpers/renderer-dom.js';

function fixture(t, field) {
  const root = new Element('main');
  root.connected = true;
  document.body = root;
  root.append(field.button);
  class MenuElement extends Element {
    showModal() { this.open = true; }
    close() { this.open = false; }
    scrollIntoView() {}
  }
  t.mock.method(document, 'createElement', (tag) => new MenuElement(tag));
  t.after(() => { closeChoiceMenu(false); delete document.body; });
  field.button.events.click();
  return root.querySelector('dialog');
}

test('category choices keep native provider IDs, keep focus through a refresh, and commit only on selection', (t) => {
  const chosen = [];
  const options = [['', 'All titles'], ['movie', 'Films'], ['tv', 'Series'], ['3001000', 'Films · HD'], ['2001000', 'Series · HD']];
  const field = new ChoiceField('Category', options, { layout: 'categories', value: 'movie', onChange: (v) => chosen.push(v) });
  const dialog = fixture(t, field);
  assert.equal(field.button.tag, 'button');
  assert.equal(field.button.getAttribute('aria-expanded'), 'true');
  assert.equal(document.activeElement.dataset.choice, 'movie');
  const hd = dialog.querySelector('[data-choice="2001000"]');
  assert.equal(hd.getAttribute('aria-label'), 'Series · HD');
  hd.focus();
  field.setOptions([...options, ['6000000', 'Anime']]);
  assert.equal(document.activeElement.dataset.choice, '2001000');
  assert.deepEqual(chosen, []);
  document.activeElement.events.click();
  assert.deepEqual(chosen, ['2001000']);
  assert.equal(field.value, '2001000');
  assert.equal(field.button.getAttribute('aria-label'), 'Category, Series · HD');
  assert.equal(field.button.getAttribute('aria-expanded'), 'false');
  assert.equal(document.activeElement, field.button);
  assert.equal(dialog.isConnected, false);
});

test('Back returns from years to the same decade, then to the invoking filter without changing the year', (t) => {
  const field = new ChoiceField('Release year', [['', 'All years'], ['2024', '2024'], ['1999', '1999'], ['1995', '1995']],
    { layout: 'years', value: '1995', onChange: assert.fail });
  const dialog = fixture(t, field);
  const cancel = () => dialog.events.cancel({ preventDefault() {} });
  assert.equal(document.activeElement.dataset.choice, '1995');
  cancel();
  assert.equal(document.activeElement.dataset.decade, '1990');
  assert.equal(dialog.querySelectorAll('[data-decade]').length, 2);
  dialog.querySelector('[data-decade="2020"]').events.click();
  assert.equal(document.activeElement.dataset.choice, '2024');
  cancel();
  assert.equal(document.activeElement.dataset.decade, '2020');
  cancel();
  assert.equal(field.value, '1995');
  assert.equal(document.activeElement, field.button);
});

test('losing an available option while open cannot apply an obsolete selection', (t) => {
  const changed = [];
  const field = new ChoiceField('Indexer', [['', 'All indexers'], ['one', 'One'], ['two', 'Two']], { onChange: (v) => changed.push(v) });
  const dialog = fixture(t, field);
  const old = dialog.querySelector('[data-choice="two"]');
  old.focus();
  field.setOptions([['', 'All indexers'], ['one', 'One']]);
  assert.equal(document.activeElement.dataset.choice, '');
  old.events.click();
  assert.deepEqual(changed, []);
  assert.equal(dialog.open, true);
  field.setOptions([]);
  assert.equal(dialog.open, false);
  assert.equal(field.button.disabled, true);
});

test('typing moves focus by name and holding OK cannot reopen the filter after selection', (t) => {
  const field = new ChoiceField('Genre', [['', 'All genres'], ['action', 'Action'], ['drama', 'Drama'], ['documentary', 'Documentary']]);
  const dialog = fixture(t, field);
  const type = (key, timeStamp) => dialog.events.keydown({ key, timeStamp, stopPropagation() {}, preventDefault() {} });
  type('d', 100);
  assert.equal(document.activeElement.dataset.choice, 'drama');
  type('o', 180);
  assert.equal(document.activeElement.dataset.choice, 'documentary');
  type('d', 1100);
  assert.equal(document.activeElement.dataset.choice, 'drama');
  assert.equal(field.value, '');
  document.activeElement.events.click();
  let prevented = false;
  field.button.events.keydown({ key: 'Enter', repeat: true, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(field.value, 'drama');
  assert.equal(field.button.getAttribute('aria-expanded'), 'false');
});
