// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The shared services name Torflix in a User-Agent header on every request they make. A page
// cannot choose its User-Agent, and trying turns each request into one the browser first asks
// permission for, which the title sources (TVmaze) refuse. So in the web app the header is
// left off: the browser sends its own. Imported first, before anything fetches.

const plain = globalThis.fetch.bind(globalThis);

globalThis.fetch = (input, init) => {
  if (!init?.headers) return plain(input, init);
  const headers = new Headers(init.headers);
  headers.delete('User-Agent');
  return plain(input, { ...init, headers });
};
