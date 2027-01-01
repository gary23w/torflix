// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The web app's service worker: it stands where the desktop's loopback stream server does. A
// `<video>` element can only play an address, and a web page cannot listen on one, so requests
// for the page's own stream addresses
//
//   <scope>s/<token>/<id>/<name>      the video, by byte range
//   <scope>i/<token>/<id>/media       the same file, for the audio converter's worker
//   <scope>t/<token>/<id>/<n>.srt     one of its subtitle files
//   <scope>a/<token>/<id>?t=&track=   the video's sound converted to AAC (audio-worker.js)
//
// are answered here with bytes the page hands over: each request is passed to the page that
// holds the torrent (stream-server.js), which answers with a status and headers and then with
// the file's bytes, one chunk each time the player is ready for more. Nothing is stored here
// and nothing else is intercepted.
//
// Converted audio comes another way round: the page starts a worker that converts, and the
// worker posts each piece of AAC here (<scope>p/<token>/<conversion>). A post is answered when
// the audio element has taken the piece, so the converter runs only as far ahead as the player
// buffers.

const STREAM = /\/(?:s|t|i|a)\/[0-9a-f]{32}\/\d+(?:\/[^/]*)?$/;
const PUSH = /\/p\/[0-9a-f]{32}\/([0-9a-f]{16})$/;
const KEEPALIVE = /\/keepalive$/;
/** How long a page may take to say whether a stream is its own. */
const ANSWER_MS = 10_000;
/** How long a converter's post waits for the player before it is told to ask again. */
const PUSH_WAIT_MS = 15_000;
/** Pieces of converted audio (about two thirds of a second each) held ahead of the player. */
const PUSH_AHEAD = 6;

/** Running conversions by id: `{ controller, wake }`. */
const conversions = new Map();

// A seek or cancellation must also release a converter waiting on a full queue.
function removeConversion(id) {
  const conversion = conversions.get(id);
  conversions.delete(id);
  conversion?.wake?.();
  return conversion;
}

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (!url.href.startsWith(self.registration.scope)) return;
  // The page asks for this while a video plays: a worker with nothing to do for half a minute
  // is stopped by the browser, and the stream with it.
  if (KEEPALIVE.test(url.pathname)) return event.respondWith(new Response(null, { status: 204 }));
  const push = PUSH.exec(url.pathname);
  if (push && event.request.method === 'POST') return event.respondWith(pushed(event.request, push[1], url.searchParams.has('end')));
  if (!STREAM.test(url.pathname)) return;
  event.respondWith(serve(event));
});

/** A piece of converted audio from the converter's worker: taken when the player has room. */
async function pushed(request, id, end) {
  const conversion = conversions.get(id);
  if (!conversion) return new Response(null, { status: 410 });
  try {
    if (end) {
      removeConversion(id);
      conversion.controller.close();
      return new Response(null, { status: 200 });
    }
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (conversions.get(id) !== conversion) return new Response(null, { status: 410 });
    if (conversion.controller.desiredSize <= 0) {
      await new Promise((resolve) => {
        conversion.wake = () => {
          clearTimeout(timer);
          conversion.wake = null;
          resolve();
        };
        const timer = setTimeout(conversion.wake, PUSH_WAIT_MS);
      });
      if (conversions.get(id) !== conversion) return new Response(null, { status: 410 });
      // Still no room (the video is paused): the worker asks again, and nothing waits long.
      if (conversion.controller.desiredSize <= 0) return new Response(null, { status: 202 });
    }
    conversion.controller.enqueue(bytes);
    return new Response(null, { status: 200 });
  } catch {
    if (conversions.get(id) === conversion) removeConversion(id);
    return new Response(null, { status: 410 });
  }
}

async function serve(event) {
  const request = event.request;
  // The page that asked holds the stream; a player in another tab does not, so every page is
  // asked and the one that knows the token answers.
  // (The converter's worker asks too; it is no page, so its request goes to the pages.)
  const own = event.clientId ? await self.clients.get(event.clientId) : null;
  const pages = own?.type === 'window' ? [own] : await self.clients.matchAll({ type: 'window' });
  for (const page of pages) {
    const response = await ask(page, request);
    if (response) return response;
  }
  return new Response(null, { status: 404 });
}

function ask(page, request) {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const timer = setTimeout(() => {
      port1.close();
      resolve(null);
    }, ANSWER_MS);
    /** Chunks wait here until the player wants them. */
    let controller = null;
    port1.onmessage = ({ data }) => {
      if (data.type === 'head') {
        clearTimeout(timer);
        if (data.status === 404 && data.notMine) {
          port1.close();
          return resolve(null);
        }
        if (!data.body) {
          port1.close();
          return resolve(new Response(null, { status: data.status, headers: data.headers }));
        }
        if (data.conversion) {
          // Converted audio: its bytes come from the worker's posts, not from the page.
          const id = data.conversion;
          const stop = () => {
            if (!removeConversion(id)) return;
            port1.postMessage({ type: 'cancel' });
            port1.close();
          };
          const audio = new ReadableStream(
            {
              start(c) {
                conversions.set(id, { controller: c, wake: null });
              },
              pull() {
                const conversion = conversions.get(id);
                conversion?.wake?.();
              },
              cancel: stop,
            },
            new CountQueuingStrategy({ highWaterMark: PUSH_AHEAD }),
          );
          port1.onmessage = ({ data: later }) => {
            // The page: the conversion failed or its stream closed.
            if (later.type !== 'end') return;
            const conversion = removeConversion(id);
            try {
              conversion?.controller.close();
            } catch {
              // closed already
            }
            port1.close();
          };
          return resolve(new Response(audio, { status: data.status, headers: data.headers }));
        }
        const body = new ReadableStream({
          start(c) {
            controller = c;
          },
          // One chunk per pull: the page reads the torrent only as fast as the player plays.
          pull() {
            port1.postMessage({ type: 'pull' });
          },
          cancel() {
            port1.postMessage({ type: 'cancel' });
            port1.close();
          },
        });
        resolve(new Response(body, { status: data.status, headers: data.headers }));
      } else if (data.type === 'chunk') {
        controller?.enqueue(new Uint8Array(data.bytes));
      } else if (data.type === 'end') {
        try {
          if (data.error) controller?.error(new Error(data.error));
          else controller?.close();
        } catch {
          // cancelled already
        }
        port1.close();
      }
    };
    page.postMessage({ type: 'tp-stream', url: request.url, method: request.method, range: request.headers.get('range') }, [port2]);
  });
}
