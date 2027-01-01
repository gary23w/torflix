// SPDX-License-Identifier: MIT OR Apache-2.0

/** CSS owns the layout. Recheck the display scale on each stats update so a window
 * moved between screens gets a sharp map without a permanent resize listener. */
export function drawPieceMap(canvas, stats, debug = false, scale = globalThis.devicePixelRatio || 1) {
  const width = Math.round(canvas.clientWidth * scale);
  const height = Math.round(canvas.clientHeight * scale);
  if (!width || !height) return;
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (debug) {
    ctx.fillStyle = '#222';
    ctx.fillRect(0, 0, width, height);
  } else ctx.clearRect(0, 0, width, height);
  const pieces = stats?.pieceMap;
  if (!pieces?.length) return;
  const cell = width / pieces.length;
  for (let i = 0; i < pieces.length; i++) {
    const v = pieces[i];
    if (!v) continue;
    ctx.fillStyle = debug
      ? (v === 255 ? '#57b26f' : `rgba(217,180,74,${0.3 + 0.7 * (v / 255)})`)
      : `rgba(255,255,255,${0.18 + 0.42 * (v / 255)})`;
    ctx.fillRect(Math.floor(i * cell), 0, Math.ceil(cell), height);
  }
  if (debug && stats.fileLength > 0) {
    const marker = Math.max(1, Math.round(2 * scale));
    ctx.fillStyle = '#f2b45a';
    ctx.fillRect(Math.floor(stats.positionBytes / stats.fileLength * width - marker / 2), 0, marker, height);
  }
}
