// SPDX-License-Identifier: BUSL-1.1
// The first module rung.cjs runs. Before Node.js 20.12 a module rung loads at start stops with a TypeError and a
// stack trace; this says which Node.js runs rung and what to do instead.
import * as util from "node:util";

export function oldNodeMessage(nodeUtil: object, version: string): string | undefined {
  if (typeof (nodeUtil as { styleText?: unknown }).styleText === "function") return undefined;
  return `rung needs Node.js 22 or newer, and this is Node.js ${version}. Install a newer one from https://nodejs.org and run rung again.\n`;
}

const message = oldNodeMessage(util, process.versions.node);
if (message) {
  process.stderr.write(message);
  process.exit(1);
}
