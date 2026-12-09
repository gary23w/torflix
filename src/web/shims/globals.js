// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Node's globals the shared services (and some of WebTorrent's dependencies) expect, injected
// into the web app's bundle wherever they are named.

import { Buffer as NodeBuffer } from 'buffer';
import { process as webProcess } from './node.js';

export const Buffer = NodeBuffer;
export const process = webProcess;
