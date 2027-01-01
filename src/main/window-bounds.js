// SPDX-License-Identifier: MIT OR Apache-2.0

// Electron already reports both rectangles in device-independent pixels, including at
// fractional scale factors. The work area also excludes the taskbar or dock.
export function windowSize(area) {
  return {
    width: Math.min(1280, area.width),
    height: Math.min(800, area.height),
    minWidth: Math.min(960, area.width),
    minHeight: Math.min(600, area.height),
  };
}

export function fitWindow(bounds, area) {
  const { minWidth, minHeight } = windowSize(area);
  const width = Math.max(minWidth, Math.min(bounds.width, area.width));
  const height = Math.max(minHeight, Math.min(bounds.height, area.height));
  const x = Math.max(area.x, Math.min(bounds.x, area.x + area.width - width));
  const y = Math.max(area.y, Math.min(bounds.y, area.y + area.height - height));
  return { x, y, width, height };
}

function sameRect(a, b) {
  return a && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

export function watchWindowDisplay(win, screen) {
  let previous;
  let timer;
  function update() {
    if (win.isDestroyed() || win.isMaximized() || win.isMinimized() || win.isFullScreen()) return;
    const bounds = win.getBounds();
    const area = screen.getDisplayMatching(bounds).workArea;
    // Leave normal dragging and resizing on the same monitor to the window manager.
    if (area.width <= 0 || area.height <= 0) return;
    if (sameRect(previous, area) && bounds.x < area.x + area.width && bounds.x + bounds.width > area.x &&
        bounds.y < area.y + area.height && bounds.y + bounds.height > area.y) return;
    previous = area;
    const { minWidth, minHeight } = windowSize(area);
    const next = fitWindow(bounds, area);
    win.setMinimumSize(minWidth, minHeight);
    if (!sameRect(bounds, next)) win.setBounds(next);
  }
  function onRemoval() {
    // Even an unchanged work area can lose the part of a window on a second screen.
    previous = undefined;
    update();
  }
  function afterMove() {
    clearTimeout(timer);
    timer = setTimeout(update, 150);
  }
  win.on('move', afterMove);
  win.on('restore', update);
  win.on('unmaximize', update);
  win.on('leave-full-screen', update);
  screen.on('display-metrics-changed', update);
  screen.on('display-removed', onRemoval);
  win.once('closed', () => {
    clearTimeout(timer);
    win.off('move', afterMove);
    win.off('restore', update);
    win.off('unmaximize', update);
    win.off('leave-full-screen', update);
    screen.off('display-metrics-changed', update);
    screen.off('display-removed', onRemoval);
  });
  update();
}
