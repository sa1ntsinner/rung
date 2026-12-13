// SPDX-License-Identifier: BUSL-1.1
import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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

  it("exits 1 when it left a file as it is, as --check does, names it and formats the rest", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rung-format-refused-"));
    const bad = "FUNCTION \"Bad\" : Void\nBEGIN\nIF #a THEN\n#b := 1;\nEND_FUNCTION\n";
    writeFileSync(join(dir, "bad.scl"), bad);
    writeFileSync(join(dir, "good.scl"), "FUNCTION \"Good\" : Void\nBEGIN\n#b:=1;\nEND_FUNCTION\n");
    for (const args of [["format", "bad.scl"], ["format"], ["format", "--check"]]) {
      let out = "";
      let err = "";
      expect(await main(args, { cwd: dir, env: {}, stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; } }), args.join(" ")).toBe(1);
      expect(err).toContain("bad.scl: left as it is");
      expect(out).toMatch(/left as they are/);
    }
    expect(readFileSync(join(dir, "bad.scl"), "utf8")).toBe(bad);
    expect(readFileSync(join(dir, "good.scl"), "utf8")).not.toContain("#b:=1;");
  });

  it("exits 0 when every file was formatted or already was", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rung-format-clean-"));
    writeFileSync(join(dir, "good.scl"), "FUNCTION \"Good\" : Void\nBEGIN\n#b:=1;\nEND_FUNCTION\n");
    for (const args of [["format"], ["format", "--check"]]) expect(await main(args, { cwd: dir, env: {}, stdout: () => {}, stderr: () => {} })).toBe(0);
  });
});
