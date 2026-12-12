// SPDX-License-Identifier: MIT OR Apache-2.0
//
// A stream that first carries messages, one JSON object a line, and then, when both ends say
// so, bytes as they are: how an ask and its answer travel on the very connection that then
// becomes the tab's connection to the torrent (a QUIC stream; see main/quic.js, web/quic.js).
//
// `transport` is `{ onData(fn), write(bytes), onDrain(fn), pause(), resume(), onClose(fn),
// close() }` (stream-end.js makes one). The result is a channel as bridge-swarm.js makes them,
// with `raw()` to take the stream over, in the same shape, once the messages are done.

const NONE = new Uint8Array(0);
const join = (a, b) => {
  if (a.length === 0) return b;
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
};

export function lineChannel(transport, { maxLine = 16 * 1024 } = {}) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let held = NONE;
  let onMessage = null;
  let onRaw = null;
  transport.onData((bytes) => {
    if (onRaw) return onRaw(bytes);
    held = join(held, bytes);
    for (;;) {
      if (onRaw) {
        // What came after the last message is the stream's first bytes.
        const rest = held;
        held = NONE;
        if (rest.length) onRaw(rest);
        return;
      }
      const at = held.indexOf(10);
      if (at < 0) {
        if (held.length > maxLine) transport.close();
        return;
      }
      const line = held.subarray(0, at);
      held = held.subarray(at + 1);
      let message = null;
      try {
        message = JSON.parse(decoder.decode(line));
      } catch {
        // not a message
      }
      if (!message || typeof message !== 'object' || !onMessage) return transport.close();
      onMessage(message);
    }
  });
  return {
    id: null,
    send: (message) => void transport.write(encoder.encode(`${JSON.stringify(message)}\n`)),
    onMessage: (fn) => (onMessage = fn),
    onClose: (fn) => transport.onClose(fn),
    close: () => transport.close(),
    raw: () => ({
      ...transport,
      onData(fn) {
        onRaw = fn;
        if (held.length) {
          const rest = held;
          held = NONE;
          fn(rest);
        }
      },
    }),
  };
}
