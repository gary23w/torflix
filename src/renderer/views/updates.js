// SPDX-License-Identifier: MIT OR Apache-2.0
import { h } from '../lib/dom.js';
import { toast } from '../lib/toast.js';

export class UpdateNotice {
  constructor(api) { this.api = api; }

  async check(manual = false) {
    if (!this.api.checkForUpdates) return;
    this.manualRequested ||= manual;
    if (this.checking) return;
    this.checking = true;
    try {
      const release = await this.api.checkForUpdates(manual);
      // Android presents the same information in its native installer flow.
      if (this.api.platform === 'android-tv') return;
      if (!release) {
        if (this.manualRequested) toast('There is no newer stable release available for this build.');
        return;
      }
      if (this.manualRequested) this.show(release);
      else if (!release.isCurrent && this.announced !== release.version) {
        this.announced = release.version;
        toast(`Torflix ${release.version} is available.`, { action: 'What’s new', onAction: () => this.show(release), ms: 15_000 });
      }
    } catch (err) {
      if (this.manualRequested) toast(err.message, { kind: 'error' });
    } finally { this.checking = false; this.manualRequested = false; }
  }

  show(release) {
    if (this.dialog?.open) return;
    const opener = document.activeElement;
    const status = h('p', { role: 'status', hidden: true });
    let downloading = false;
    const dismiss = () => {
      if (!downloading) return dialog.close();
      this.api.cancelUpdate(release.version).catch((err) => { status.textContent = err.message; });
    };
    const close = h('button.btn.secondary', { type: 'button', onclick: dismiss }, release.canInstall ? 'Later' : 'Close');
    const install = h('button.btn.primary', { type: 'button', onclick: async () => {
      downloading = true;
      install.disabled = true;
      close.textContent = 'Cancel download';
      status.hidden = false;
      status.textContent = 'Downloading and verifying the official installer…';
      try {
        status.textContent = await this.api.installUpdate(release.version);
      } catch (err) {
        status.textContent = err.message;
        install.disabled = false;
      } finally {
        downloading = false;
        close.textContent = 'Close';
      }
    } }, 'Download update');
    const dialog = h('dialog.update-dialog', { 'aria-labelledby': 'update-title', oncancel: (event) => {
      if (downloading) { event.preventDefault(); dismiss(); }
    }, onclose: () => {
      dialog.remove();
      this.dialog = null;
      if (opener?.isConnected) opener.focus();
    } }, h('h2#update-title', null, 'What’s new in Torflix ', release.version),
    h('p.muted', null, release.isCurrent ? `Installed ${release.current} · Up to date` : `Installed ${release.current} · Official GitHub release`),
    h('div.release-notes', { tabindex: '0', 'aria-label': 'Release notes' }, release.notes || 'The maintainer has not supplied release notes for this version.'),
    release.isCurrent ? null : h('p.muted', null, release.canInstall ? 'Updating to the official build can replace local customisations.' : 'See GitHub for available packages.'),
    status, h('div.actions', null, release.canInstall ? install : null,
      h('button.btn.secondary', { type: 'button', onclick: () => this.api.openLink(release.url).catch((err) => toast(err.message, { kind: 'error' })) }, 'View on GitHub'), close));
    document.body.append(dialog);
    this.dialog = dialog;
    dialog.showModal();
    close.focus();
  }
}
