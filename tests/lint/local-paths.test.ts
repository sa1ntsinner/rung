// SPDX-License-Identifier: MIT
// Scripts that run on one developer PC take its paths as parameters: none of that PC's folders goes into the repo.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

// A source archive without .git has no list of tracked files.
it.skipIf(!existsSync(".git"))("tracked files name no folder of a developer PC", () => {
  const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
  const local = /codex[-]queue|[\\/]Users[\\/]smil[e]\b/i; // spelled so this file does not match itself
  expect(files.filter((f) => !/\.(png|gif|jpe?g|ico|vsix|zip|woff2?)$/i.test(f) && local.test(readFileSync(f, "latin1")))).toEqual([]);
});
