// SPDX-License-Identifier: MIT OR Apache-2.0
//
// One end of a WebTransport stream (a readable and a writable of bytes), in the shape the pipes
// and line channels take: `{ onData(fn), write(bytes), onDrain(fn), pause(), resume(),
// onClose(fn), close() }`. The same in a bridge (Node) and in a tab.

/** Writes not yet taken by the stream before the writer is asked to wait. */
const AHEAD = 4;

export function streamEnd({ readable, writable }) {
  const reader = readable.getReader();
  const writer = writable.getWriter();
  const closing = [];
  let onData = null;
  let onDrain = () => {};
  let closed = false;
  let reading = false;
  let waiting = 0;
  let full = false;
  let gate = null;
  let open = null;

  const close = () => {
    if (closed) return;
    closed = true;
    open?.();
    reader.cancel().catch(() => {});
    writer.close().catch(() => {});
    for (const fn of closing.splice(0)) fn();
  };
  const read = async () => {
    try {
      for (;;) {
        if (gate) await gate;
        if (closed) return;
        const { value, done } = await reader.read();
        if (done) break;
        onData(value);
      }
    } catch {
      // the stream was reset
    }
    close();
  };
  return {
    /** Reading starts with the first listener; a later one takes its place. */
    onData(fn) {
      onData = fn;
      if (!reading) {
        reading = true;
        read();
      }
    },
    write(bytes) {
      if (closed) return true;
      waiting += 1;
      writer.write(bytes).then(() => {
        waiting -= 1;
        if (full && waiting === 0) {
          full = false;
          onDrain();
        }
      }, close);
      if (waiting >= AHEAD) full = true;
      return !full;
    },
    onDrain: (fn) => (onDrain = fn),
    pause() {
      gate ??= new Promise((resolve) => (open = resolve));
    },
    resume() {
      open?.();
      gate = open = null;
    },
    onClose: (fn) => (closed ? fn() : closing.push(fn)),
    close,
  };
}
