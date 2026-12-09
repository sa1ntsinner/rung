// SPDX-License-Identifier: BUSL-1.1
import { describe, it, expect } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/main.js";

describe("rung format", () => {
  it("a folder without SCL files says so instead of a clean bill", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rung-format-empty-"));
    for (const args of [["format", "--check"], ["format"]]) {
      let out = "";
      expect(await main(args, { cwd: dir, env: {}, stdout: (s: string) => { out += s; }, stderr: () => {} })).toBe(0);
      expect(out).toBe(`no SCL files in ${dir}\n`);
    }
  });
});
