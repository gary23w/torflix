// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Bundles the TV bridge's page half (src/android/tv-bridge.js) for the app's WebView: one
// classic script, with the tracker client it needs to wait in the bridge swarm.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const shim = (name) => path.join(ROOT, 'src', 'web', 'shims', name);

export function buildTvBridge(outfile) {
  return build({
    entryPoints: [path.join(ROOT, 'src', 'android', 'tv-bridge.js')],
    outfile,
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: ['chrome100'],
    mainFields: ['browser', 'module', 'main'],
    alias: { 'node:buffer': 'buffer', 'node:events': shim('events.js'), events: shim('events.js'), 'node:path': shim('node.js'), path: shim('node.js') },
    inject: [shim('globals.js')],
    define: { global: 'globalThis', 'process.env.TORRENTPLAYER_DEBUG': '""' },
    minify: true,
    legalComments: 'eof',
    logLevel: 'warning',
  });
}
