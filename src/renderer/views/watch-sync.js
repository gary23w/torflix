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
    this.network = h('label.watch-sync-route', null,
      h('span', null, 'Pair across trusted subnets',
        h('span.settings-help', null, 'Enable on both devices only if your router allows direct connections.')),
      h('span.toggle', null, this.routed, h('span.track')),
    );
    this.port = h('input', { type: 'text', inputmode: 'numeric', maxlength: 5, placeholder: 'Automatic' });
    this.peer = h('input', { type: 'text', maxlength: 15, placeholder: 'First device to pair', autocomplete: 'off' });
    const restriction = h('label', { hidden: true }, 'Allowed private IPv4 address', this.peer);
    this.routed.addEventListener('change', () => { restriction.hidden = !this.routed.checked; });
    this.hostOptions = h('details.watch-sync-host', null,
      h('summary', null, 'Network settings for this device’s pairing code'),
      h('label', null, 'TCP port', this.port), restriction,
      h('p.settings-help', null, 'The port stays fixed while paired. Allow only the other device to reach this port on your private network. Never forward it from the internet.'),
    );
    this.connection = h('p.settings-help', { hidden: true });
    this.submit = h('button.btn', { type: 'submit' }, 'Pair device');
    this.form = h('form.watch-sync-form', { onsubmit: (event) => {
      event.preventDefault();
      const code = this.input.value.trim();
      if (code) void this.run(() => api.watchSyncConnect(code, this.routed.checked));
      else this.input.focus();
    } },
    h('label#watch-sync-code-help', { for: this.input.id }, 'Pairing code from the other device'),
    h('div.watch-sync-actions', null, this.input, this.submit));
    this.showCode = h('button#watch-sync-show.btn', { type: 'button', onclick: () => this.run(() => api.watchSyncInvite(
      this.routed.checked, /^\d*$/.test(this.port.value) ? Number(this.port.value) : -1,
      this.routed.checked && this.peer.value.trim() ? this.peer.value.trim() : null,
    )) }, 'Show pairing code');
    this.disconnect = h('button#watch-sync-disconnect.btn', { type: 'button', hidden: true, onclick: () => this.run(() => api.watchSyncDisconnect()) });
    this.el = h('div.watch-sync', null,
      h('p.settings-help', null, 'Share saved positions for films and episodes on your local network. Open Torflix on both devices to sync.'),
      this.statusLine, this.connection, this.invite, this.network, this.hostOptions,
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
    const message = paired && online ? 'Connected. Watch progress syncs automatically.'
      : issue ?? (paired ? 'Waiting for the paired device.' : '');
    setIfChanged(this.statusLine, 'textContent', message);
    this.statusLine.hidden = !message;
    // A failed action can arrive before its status event or after it.
    if (message && this.error.textContent === message) this.error.hidden = true;
    this.connection.hidden = !status.port;
    const mode = status.routed ? 'Trusted subnets' : 'Same subnet';
    const peer = status.peer ? ' · ' + status.peer : '';
    setIfChanged(this.connection, 'textContent', mode + peer + ' · TCP ' + status.port);
    this.hostOptions.hidden = this.network.hidden = this.showCode.hidden = this.form.hidden = Boolean(paired || invite);
    this.disconnect.hidden = !paired && !invite;
    setIfChanged(this.disconnect, 'textContent', paired ? 'Disconnect device' : 'Cancel pairing');
    this.invite.hidden = !invite;
    if (invite?.expires !== previousInvite) {
      replace(this.invite, invite && [
        h('p.settings-help', null, 'Enter this code on the other device within five minutes.'),
        invite.codes.map((code) => h('code.watch-sync-code', null, code)),
      ]);
    }
    if (paired || invite) {
      this.routed.checked = false;
      this.hostOptions.open = false;
      this.peer.parentElement.hidden = true;
      this.peer.value = '';
    }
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
      this.error.hidden = this.statusLine.textContent === error.message;
    } finally {
      this.busy = false;
      for (const button of [this.submit, this.showCode, this.disconnect]) button.removeAttribute('aria-disabled');
    }
  }
}
