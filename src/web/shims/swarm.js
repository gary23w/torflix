// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The web app's stand-in for src/main/swarm.js. That module speeds up dialling TCP peers and
// their encrypted handshakes; a browser dials nobody (its peers come as WebRTC offers and
// answers through the trackers), so there is nothing to tune.

export const PENDING_CONNECTS = 0;
export const dialWide = () => {};
export const quickConnect = () => {};
export const quickKeys = () => true;
export const quickRamp = () => {};
