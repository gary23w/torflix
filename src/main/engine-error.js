// SPDX-License-Identifier: MIT OR Apache-2.0

export class EngineError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}
