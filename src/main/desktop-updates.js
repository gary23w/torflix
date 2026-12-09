// SPDX-License-Identifier: MIT OR Apache-2.0
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const REPO = 'gary23w/torflix';
const FEED = `https://api.github.com/repos/${REPO}/releases/latest`;
const DAY = 24 * 60 * 60 * 1000;
const stableTag = /^v?(\d+)\.(\d+)\.(\d+)$/;

export function desktopRelease(release, current, platform, arch, linuxFormat) {
  const tag = release.tag_name;
  const latest = stableTag.exec(tag);
  const installed = stableTag.exec(current);
  if (!installed || !latest || release.draft || release.prerelease) return null;
  const diff = latest.slice(1).map((n, i) => Number(n) - Number(installed[i + 1])).find((n) => n !== 0) ?? 0;
  if (diff < 0) return null;
  const version = latest.slice(1).join('.');
  const cpu = arch === 'arm64' ? 'arm64' : arch === 'x64' ? 'x64' : null;
  let name;
  if (cpu && platform === 'win32') name = `Torflix-Setup-${version}${cpu === 'arm64' ? '-arm64' : ''}.exe`;
  if (cpu && platform === 'darwin') name = `Torflix-${version}-mac-${cpu}.dmg`;
  if (cpu && platform === 'linux') {
    const suffix = { deb: cpu === 'x64' ? 'amd64.deb' : 'arm64.deb', rpm: cpu === 'x64' ? 'x86_64.rpm' : 'aarch64.rpm',
      AppImage: cpu === 'x64' ? 'x86_64.AppImage' : 'arm64.AppImage' }[linuxFormat];
    if (suffix) name = `Torflix-${version}-linux-${suffix}`;
  }
  const url = `https://github.com/${REPO}/releases/download/${tag}/${name}`;
  const asset = name && release.assets?.find((a) => a.name === name && a.browser_download_url === url && Number.isSafeInteger(a.size) &&
    a.size > 0 && /^sha256:[0-9a-f]{64}$/i.test(a.digest));
  return { version, isCurrent: diff === 0, notes: typeof release.body === 'string' ? release.body.trim().slice(0, 24_000) : '',
    releaseUrl: `https://github.com/${REPO}/releases/tag/${tag}`,
    asset: diff > 0 && asset ? { name, url, size: asset.size, digest: asset.digest.slice(7).toLowerCase() } : null };
}

export class DesktopUpdates {
  constructor({ current, temp, open, reveal, fetcher = fetch, platform = process.platform, arch = process.arch }) {
    Object.assign(this, { current, temp, open, reveal, fetcher, platform, arch });
  }

  async check(manual = false) {
    if (!this.checking && (manual || !this.checkedAt || Date.now() - this.checkedAt >= DAY)) {
      this.checking = (async () => {
        const response = await this.fetcher(FEED, { headers: { Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(12_000) });
        if (!response.ok) throw new Error(`GitHub update check failed (HTTP ${response.status}).`);
        const format = process.env.APPIMAGE ? 'AppImage' : existsSync('/etc/debian_version') ? 'deb' :
          existsSync('/etc/redhat-release') || existsSync('/etc/SuSE-release') ? 'rpm' : 'AppImage';
        this.release = desktopRelease(await response.json(), this.current, this.platform, this.arch, format);
        this.checkedAt = Date.now();
      })().finally(() => { this.checking = null; });
    }
    await this.checking;
    return this.release ? { version: this.release.version, current: this.current, notes: this.release.notes, isCurrent: this.release.isCurrent,
      canInstall: Boolean(this.release.asset), url: this.release.releaseUrl } : null;
  }

  async install(version) {
    const release = this.release;
    if (!release?.asset || release.version !== version) throw new Error('Check for updates again to select an available installer.');
    if (this.installing) {
      if (this.installing.version !== version) throw new Error('Another version is already downloading.');
      return this.installing.promise;
    }
    const attempt = { version, controller: new AbortController(), opening: false };
    this.installing = attempt;
    attempt.promise = this.download(release.asset, attempt).finally(() => { this.installing = null; });
    return attempt.promise;
  }

  cancel(version) {
    if (!this.installing || this.installing.version !== version || this.installing.opening) return false;
    this.installing.controller.abort(new Error('Download cancelled.'));
    return true;
  }

  async download(asset, attempt) {
    const dir = await mkdtemp(path.join(this.temp, 'torflix-update-'));
    const file = path.join(dir, asset.name);
    const signal = AbortSignal.any([attempt.controller.signal, AbortSignal.timeout(10 * 60_000)]);
    try {
      signal.throwIfAborted();
      const response = await this.fetcher(asset.url, { signal });
      if (!response.ok || !response.body) throw new Error('The GitHub installer could not be downloaded.');
      const digest = createHash('sha256');
      let size = 0;
      const verify = new Transform({ transform(chunk, _encoding, done) {
        size += chunk.length;
        if (size > asset.size) return done(new Error('The installer exceeds the size reported by GitHub.'));
        digest.update(chunk);
        done(null, chunk);
      } });
      await pipeline(Readable.fromWeb(response.body), verify, createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal });
      if (size !== asset.size || digest.digest('hex') !== asset.digest) throw new Error('Installer verification failed. Check for updates and try again.');
      if (asset.name.endsWith('.AppImage')) {
        await chmod(file, 0o700);
        signal.throwIfAborted();
        attempt.opening = true;
        this.reveal(file);
        return 'Verified AppImage shown in your file manager. Replace the current AppImage when Torflix closes.';
      }
      signal.throwIfAborted();
      attempt.opening = true;
      const error = await this.open(file);
      if (error) throw new Error(error);
      return 'The verified installer is open. Follow the system prompts to finish.';
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw attempt.controller.signal.reason ?? error;
    }
  }
}
