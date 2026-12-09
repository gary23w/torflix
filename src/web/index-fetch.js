// SPDX-License-Identifier: MIT OR Apache-2.0
//
// How the web app reaches the torrent indexes: the `fetch` given to the search service
// (src/main/search.js). The indexes do not answer pages of other sites, so each request
// indexers.js makes is sent to the Torflix metadata service instead, which passes it on
// (src/shared/meta/indexes.js). The answer is the index's own, so indexers.js reads it as usual.

import { encodeRequest } from '../shared/meta/indexes.js';

/** @param {() => string|null} serviceOf the metadata service's address (Settings → Browse) */
export function indexFetch(serviceOf) {
  return async (url, init = {}) => {
    const service = String(serviceOf() ?? '').replace(/\/+$/, '');
    if (!service) throw new Error('searching from a browser needs the Torflix metadata service (Settings)');
    const u = new URL(url);
    let source;
    let req;
    if (u.host === 'api.knaben.org') {
      source = 'knaben';
      req = JSON.parse(init.body);
    } else if (u.host === 'apibay.org') {
      source = 'tpb';
      req = { q: u.searchParams.get('q') ?? '', cat: u.searchParams.get('cat') ?? '' };
    } else throw new Error(`${u.host} is not an index the service passes on`);
    return fetch(`${service}/v1/index/${source}/${encodeRequest(req)}`, { headers: { Accept: 'application/json' }, signal: init.signal });
  };
}
