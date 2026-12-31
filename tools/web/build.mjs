// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Builds Torflix for a browser: a folder of static files any web host can serve.
//
//   node tools/web/build.mjs [--out <dir>]      (default: dist/web)
//
//   index.html             sends the visitor to renderer/
//   licenses.html          Torflix's licence, and FFmpeg's and Emscripten's (the converter)
//   renderer/              the same page as the desktop's, with
//     web.js               the services and `window.tp`, bundled (src/web/main.js)
//     sw.js                the service worker that serves video to the player (src/web/sw.js)
//     audio-worker.js      the worker that converts Dolby and DTS sound, with
//     tfaudio.js, .wasm    FFmpeg's decoders as WebAssembly, when tools/web/build-audio.sh
//                          has built them into dist/wasm (else such videos play silent)
//   shared/, assets/       as the page expects them beside it
//
// The services are the desktop's own modules. Where they import Node, the bundle gives them a
// browser stand-in (src/web/shims), and WebTorrent brings its own browser build.

import path from 'node:path';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const argOut = process.argv.indexOf('--out');
const OUT = argOut > 0 ? path.resolve(process.argv[argOut + 1]) : path.join(ROOT, 'dist', 'web');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const shim = (name) => path.join(ROOT, 'src', 'web', 'shims', name);
const main = (name) => path.join(ROOT, 'src', 'main', name);

/** The desktop's modules that are replaced whole, by the file that imports them. */
const REPLACED = new Map([
  [main('store.js'), shim('store.js')],
  [main('torrent-storage.js'), shim('torrent-storage.js')],
  [main('swarm.js'), shim('swarm.js')],
]);

await fsp.rm(OUT, { recursive: true, force: true });
await fsp.mkdir(path.join(OUT, 'renderer'), { recursive: true });

await build({
  entryPoints: [path.join(ROOT, 'src', 'web', 'main.js')],
  outfile: path.join(OUT, 'renderer', 'web.js'),
  bundle: true,
  platform: 'browser',
  format: 'esm',
  target: ['chrome120', 'firefox120', 'safari17'],
  mainFields: ['browser', 'module', 'main'],
  alias: {
    'node:path': shim('node.js'),
    path: shim('node.js'),
    'node:fs': shim('node.js'),
    'node:child_process': shim('node.js'),
    'node:buffer': 'buffer',
    'node:events': shim('events.js'),
    events: shim('events.js'),
    timers: shim('node.js'),
  },
  plugins: [
    {
      name: 'torflix-web',
      setup(b) {
        b.onResolve({ filter: /^\.\.?\/(store|swarm|torrent-storage)\.js$/ }, (args) => {
          const to = REPLACED.get(path.resolve(args.resolveDir, args.path));
          return to ? { path: to } : null;
        });
      },
    },
  ],
  inject: [shim('globals.js')],
  define: { 'process.env.TORFLIX_VERSION': JSON.stringify(pkg.version), 'process.env.TORRENTPLAYER_DEBUG': '""', global: 'globalThis' },
  minify: true,
  sourcemap: 'linked',
  legalComments: 'eof',
  logLevel: 'warning',
});

await fsp.cp(path.join(ROOT, 'src', 'renderer'), path.join(OUT, 'renderer'), { recursive: true });
await fsp.cp(path.join(ROOT, 'src', 'shared'), path.join(OUT, 'shared'), { recursive: true });
await fsp.copyFile(path.join(ROOT, 'src', 'web', 'sw.js'), path.join(OUT, 'renderer', 'sw.js'));
await fsp.copyFile(path.join(ROOT, 'src', 'web', 'audio-worker.js'), path.join(OUT, 'renderer', 'audio-worker.js'));
const WASM = path.join(ROOT, 'dist', 'wasm');
const converter = ['tfaudio.js', 'tfaudio.wasm', 'FFmpeg-LGPL-2.1.txt'].every((name) => fs.existsSync(path.join(WASM, name)));
if (converter) {
  for (const name of ['tfaudio.js', 'tfaudio.wasm']) await fsp.copyFile(path.join(WASM, name), path.join(OUT, 'renderer', name));
  // FFmpeg's code goes out with its licence and where its source is (licenses.html).
  await fsp.mkdir(path.join(OUT, 'licenses'), { recursive: true });
  await fsp.copyFile(path.join(WASM, 'FFmpeg-LGPL-2.1.txt'), path.join(OUT, 'licenses', 'FFmpeg-LGPL-2.1.txt'));
} else console.warn('[web] dist/wasm has no audio converter (tools/web/build-audio.sh): Dolby and DTS sound will not play.');
await fsp.copyFile(path.join(ROOT, 'src', 'web', 'licenses.html'), path.join(OUT, 'licenses.html'));
await fsp.mkdir(path.join(OUT, 'assets'), { recursive: true });
for (const name of ['mark.svg', 'icon.png', 'icon.ico']) await fsp.copyFile(path.join(ROOT, 'assets', name), path.join(OUT, 'assets', name));

// The desktop page talks to nothing but its own process. This one talks to trackers
// (WebSocket), web seeds and the metadata service (or one run on this computer to try it,
// which Settings accepts at http://127.0.0.1), and plays video from its own address.
// A browser tab shows the page's icon; a page that names none makes the browser ask the
// site's root for one, which on a shared host is somebody else's address.
const icons = (root) => `<link rel="icon" type="image/svg+xml" href="${root}assets/mark.svg" />\n    <link rel="icon" type="image/png" href="${root}assets/icon.png" />`;
const index = path.join(OUT, 'renderer', 'index.html');
const html = await fsp.readFile(index, 'utf8');
const adapted = html
  .replace("script-src 'self'", "script-src 'self' 'wasm-unsafe-eval'")
  .replace("connect-src 'none'", "connect-src 'self' https: wss: http://127.0.0.1:*; worker-src 'self'")
  .replace('media-src http://127.0.0.1:* blob:', "media-src 'self' blob:")
  .replace('<link rel="stylesheet"', `${icons('../')}\n    <link rel="stylesheet"`)
  .replace('<script type="module"', '<script type="module" src="web.js"></script>\n    <script type="module"');
if (!adapted.includes("connect-src 'self' https: wss:") || !adapted.includes("media-src 'self' blob:") || !adapted.includes('src="web.js"') || !adapted.includes('rel="icon"')) {
  throw new Error('index.html no longer has the CSP or module script the web build adapts');
}
await fsp.writeFile(index, adapted);
await fsp.writeFile(
  path.join(OUT, 'index.html'),
  `<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="utf-8" />\n    <meta http-equiv="refresh" content="0; url=renderer/" />\n    ${icons('')}\n    <title>Torflix</title>\n  </head>\n  <body><a href="renderer/">Torflix</a></body>\n</html>\n`,
);

const size = (await fsp.stat(path.join(OUT, 'renderer', 'web.js'))).size;
console.log(`[web] ${path.relative(ROOT, OUT) || OUT}: web.js ${(size / 1048576).toFixed(2)} MiB, renderer, shared, assets${converter ? ', audio converter' : ''}`);
