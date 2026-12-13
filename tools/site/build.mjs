// SPDX-License-Identifier: MIT
// Builds what the site runs from rung's own code: the playground (the simulator and test runner) as one
// browser worker.  node tools/site/build.mjs [outfile]  -> site/assets/play-worker.js
import { build } from "esbuild";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
// the workspace loader and the test-folder walk read files; the playground gives the index its one file itself
const nodeStub = join(root, "tools", "site", "node-stub.mjs");

await build({
  entryPoints: [join(root, "tools", "site", "play-worker.ts")],
  bundle: true,
  platform: "browser",
  // a classic worker script: module workers came to Firefox only in 2023
  format: "iife",
  target: "es2022",
  minify: true,
  legalComments: "none",
  outfile: process.argv[2] ?? join(root, "site", "assets", "play-worker.js"),
  alias: {
    "@rung/lsp": join(root, "tools", "site", "lsp-lite.ts"),
    "@rung/sim": join(root, "packages", "sim", "src", "index.ts"),
    // the language server parses addresses with core's pure parser; the rest of core is Node-only
    "@rung/core": join(root, "tools", "site", "core-lite.ts"),
    "node:crypto": nodeStub,
    "node:util": nodeStub,
    "node:fs/promises": nodeStub,
    "node:fs": nodeStub,
    "node:path": nodeStub,
    "node:url": nodeStub,
  },
  logLevel: "warning",
  banner: { js: "// rung's simulator and test runner, built for the browser from https://github.com/sa1ntsinner/rung (BUSL-1.1; yaml: ISC)" },
});
