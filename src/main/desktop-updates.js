// SPDX-License-Identifier: MIT OR Apache-2.0
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

const REPO = 'gary23w/torflix';
const FEED = `https://api.github.com/repos/${REPO}/releases/latest`;
const DAY = 24 * 60 * 60 * 1000;
const stableTag = /^v?(\d+)\.(\d+)\.(\d+)$/;
// Electron Builder's NSIS installation key for the appId io.torflix.app.
const NSIS_INSTALL_KEY = 'Software\\3ad5de45-2bf5-5685-959a-5ce0eb3c84c5';
const runFile = promisify(execFile);

/** Return an installer only when the running copy identifies its installation channel. */
export async function installedDesktopFormat({
  packaged, executable = process.execPath, platform = process.platform,
  windowsStore = process.windowsStore, env = process.env,
}, run = runFile) {
  if (!packaged || windowsStore || env.SNAP || env.FLATPAK_ID) return null;
  if (platform === 'linux') {
    if (!path.posix.isAbsolute(env.APPIMAGE ?? '') || !path.posix.isAbsolute(env.APPDIR ?? '') ||
        !path.posix.isAbsolute(executable)) return null;
    const relative = path.posix.relative(env.APPDIR, executable);
    return relative && relative !== '..' && !relative.startsWith('../') ? 'appimage' : null;
  }
  if (platform !== 'win32' || !path.win32.isAbsolute(executable) || !path.win32.isAbsolute(env.SystemRoot ?? '')) return null;
  const reg = path.win32.join(env.SystemRoot, 'System32', 'reg.exe');
  const directory = path.win32.dirname(executable);
  for (const hive of ['HKCU', 'HKLM']) {
    try {
      const { stdout } = await run(reg, ['query', hive + '\\' + NSIS_INSTALL_KEY, '/f', directory, '/d', '/e', '/reg:64'],
        { windowsHide: true, timeout: 2000, maxBuffer: 16 * 1024 });
      if (/^\s*InstallLocation\s+REG_SZ\s+\S/m.test(stdout)) return 'nsis';
    } catch {
      // A missing or unreadable registration leaves the release notes available.
    }
  }
  return null;
}

export function desktopRelease(release, current, platform, arch, installer) {
  const tag = release.tag_name;
  const latest = stableTag.exec(tag);
  const installed = stableTag.exec(current);
  if (!installed || !latest || release.draft || release.prerelease) return null;
  const diff = latest.slice(1).map((n, i) => Number(n) - Number(installed[i + 1])).find((n) => n !== 0) ?? 0;
  if (diff < 0) return null;
  const version = latest.slice(1).join('.');
  const cpu = arch === 'arm64' ? 'arm64' : arch === 'x64' ? 'x64' : null;
  let name;
  if (cpu && platform === 'win32' && installer === 'nsis') {
    name = `Torflix-Setup-${version}${cpu === 'arm64' ? '-arm64' : ''}.exe`;
  }
  if (cpu && platform === 'linux' && installer === 'appimage') {
    name = `Torflix-${version}-linux-${cpu === 'x64' ? 'x86_64' : 'arm64'}.AppImage`;
  }
  const url = `https://github.com/${REPO}/releases/download/${tag}/${name}`;
  const asset = name && release.assets?.find((a) => a.name === name && a.browser_download_url === url && Number.isSafeInteger(a.size) &&
    a.size > 0 && /^sha256:[0-9a-f]{64}$/i.test(a.digest));
  return { version, isCurrent: diff === 0, notes: typeof release.body === 'string' ? release.body.trim().slice(0, 24_000) : '',
    releaseUrl: `https://github.com/${REPO}/releases/tag/${tag}`,
    asset: diff > 0 && asset ? { name, url, size: asset.size, digest: asset.digest.slice(7).toLowerCase() } : null };
}

export class DesktopUpdates {
  constructor({ current, temp, open, reveal, installer = () => null, fetcher = fetch, platform = process.platform, arch = process.arch }) {
    Object.assign(this, { current, temp, open, reveal, installer, fetcher, platform, arch });
  }

  async check(manual = false) {
    if (!this.checking && (manual || !this.checkedAt || Date.now() - this.checkedAt >= DAY)) {
      this.checking = (async () => {
        const response = await this.fetcher(FEED, { headers: { Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(12_000) });
        if (!response.ok) throw new Error(`GitHub update check failed (HTTP ${response.status}).`);
        const installer = await this.installer();
        this.release = desktopRelease(await response.json(), this.current, this.platform, this.arch, installer);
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
