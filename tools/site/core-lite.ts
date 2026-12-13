// SPDX-License-Identifier: MIT
// What the playground needs of @rung/core: the pure address parser. The rest of core is Node-only, and the
// playground gives the language server its one file itself, so reading a source is never reached.
export * from "../../packages/core/src/address.js";

export function readSourceText(): Promise<string> {
  throw new Error("no file system in the browser");
}
