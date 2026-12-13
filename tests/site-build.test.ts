// SPDX-License-Identifier: MIT
// The pages workflow builds the playground worker from the language server and simulator sources; a Node-only
// import in them breaks the site only after a push to main.
import { execFileSync } from "node:child_process";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("builds the playground worker for the browser", () => {
  const out = join(mkdtempSync(join(tmpdir(), "rung-site-")), "play-worker.js");
  execFileSync(process.execPath, ["tools/site/build.mjs", out], { stdio: "pipe" });
  expect(statSync(out).size).toBeGreaterThan(0);
}, 60_000);
