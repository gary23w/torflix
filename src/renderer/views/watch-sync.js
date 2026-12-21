// SPDX-License-Identifier: MIT OR Apache-2.0
import { h, replace, setIfChanged } from '../lib/dom.js';

export class WatchSyncView {
  constructor(api) {
    this.api = api;
    this.statusLine = h('p.settings-help', { role: 'status', hidden: true });
    this.error = h('p.error', { role: 'alert', hidden: true });
    this.invite = h('div.watch-sync-invite', { hidden: true });
    this.input = h('input#watch-sync-code', {
      type: 'text', maxlength: 128, autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false',
      'aria-describedby': 'watch-sync-code-help',
    });
    this.routed = h('input', { type: 'checkbox' });
    this.network = h('label.settings-help', null, this.routed, ' Pair across trusted private subnets. Enable on both devices only if your router allows direct connections.');
    this.submit = h('button.btn', { type: 'submit' }, 'Pair device');
    this.form = h('form.watch-sync-form', { onsubmit: (event) => {
      event.preventDefault();
      const code = this.input.value.trim();
      if (code) void this.run(() => api.watchSyncConnect(code, this.routed.checked));
      else this.input.focus();
    } },
    h('label#watch-sync-code-help', { for: this.input.id }, 'Pairing code from the other device'),
    h('div.watch-sync-actions', null, this.input, this.submit));
    this.showCode = h('button#watch-sync-show.btn', { type: 'button', onclick: () => this.run(() => api.watchSyncInvite(this.routed.checked)) }, 'Show pairing code');
    this.disconnect = h('button#watch-sync-disconnect.btn', { type: 'button', hidden: true, onclick: () => this.run(() => api.watchSyncDisconnect()) });
    this.el = h('div.watch-sync', null,
      h('p.settings-help', null, 'Share saved positions for films and episodes on your local network. Open Torflix on both devices to sync.'),
      this.statusLine, this.invite, this.network,
      h('div.watch-sync-actions', null, this.showCode, this.disconnect),
      this.form, this.error);
  }

  setStatus(status) {
    if (!status || status.revision < (this.status?.revision ?? 0)) return;
    const focus = document.activeElement;
    const inPanel = this.el.contains(focus);
    const previousInvite = this.status?.invite?.expires;
    this.status = status;
    const { paired, online, invite, issue } = status;
    const message = paired ? (online ? 'Connected. Watch progress syncs automatically.' : issue ?? 'Waiting for the paired device.') : '';
    setIfChanged(this.statusLine, 'textContent', message);
    this.statusLine.hidden = !message;
    this.network.hidden = this.showCode.hidden = this.form.hidden = Boolean(paired || invite);
    this.disconnect.hidden = !paired && !invite;
    setIfChanged(this.disconnect, 'textContent', paired ? 'Disconnect device' : 'Cancel pairing');
    this.invite.hidden = !invite;
    if (invite?.expires !== previousInvite) {
      replace(this.invite, invite && [
        h('p.settings-help', null, 'Enter this code on the other device within five minutes.'),
        invite.codes.map((code) => h('code.watch-sync-code', null, code)),
      ]);
    }
    if (paired || invite) this.routed.checked = false;
    if (paired) this.input.value = '';
    if (inPanel && (focus.hidden || this.form.hidden && this.form.contains(focus))) {
      (this.disconnect.hidden ? this.showCode : this.disconnect).focus({ preventScroll: true });
    }
  }

  async run(action) {
    if (this.busy) return;
    this.busy = true;
    this.error.hidden = true;
    for (const button of [this.submit, this.showCode, this.disconnect]) button.setAttribute('aria-disabled', 'true');
    try {
      this.setStatus(await action());
    } catch (error) {
      this.error.textContent = error.message;
      this.error.hidden = false;
    } finally {
      this.busy = false;
      for (const button of [this.submit, this.showCode, this.disconnect]) button.removeAttribute('aria-disabled');
    }
  }
}
