// SPDX-License-Identifier: MIT
// Node 24.11 fs.rmSync leaves files and folders in place, without an error, on Windows paths with non-ASCII
// letters (a checkout under C:\Users\Jürgen): release/package.mjs would then ship the stale stage of the last
// build. Scripts remove with fs.promises.rm or unlinkSync, which work.
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

function scripts(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? scripts(join(dir, e.name)) : /\.[cm]?js$/.test(e.name) ? [join(dir, e.name)] : []));
}

describe("tools scripts", () => {
  it("do not remove with fs.rmSync", () => {
    expect(scripts("tools").filter((f) => /\brmSync\b/.test(readFileSync(f, "utf8")))).toEqual([]);
  });
});
