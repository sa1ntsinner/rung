// SPDX-License-Identifier: BUSL-1.1
import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/main.js";

function folder(body: string, env: NodeJS.ProcessEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rung-lint-"));
  mkdirSync(join(dir, "plc", "PLC_1", "blocks"), { recursive: true });
  writeFileSync(join(dir, "plc", "PLC_1", "blocks", "Fx.scl"), `FUNCTION "Fx" : Void\nVAR_TEMP\n  x : Int;\n  r : Real;\nEND_VAR\nBEGIN\n${body}\nEND_FUNCTION\n`);
  let out = "", err = "";
  const io = { cwd: dir, env, stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; } };
  return { dir, run: (...args: string[]) => main(["lint", ...args], io), out: () => out, err: () => err };
}

describe("rung lint", () => {
  it("reports an invalid rung.toml as a JSON diagnostic in an agent environment", async () => {
    const workspace = folder("  #x := 1;", { RUNG_AGENT: "1" });
    writeFileSync(join(workspace.dir, "rung.toml"), 'format = 1\n[project]\npath = "demo.ap20"\ntiaVersion = "V22"\n');
    expect(await workspace.run("--json")).toBe(1);
    expect(workspace.err()).toBe("");
    expect(JSON.parse(workspace.out()).items).toContainEqual({
      path: "rung.toml", line: 4, severity: "error", code: "CONFIG_INVALID",
      message: "rung.toml: project.tiaVersion must be V18, V19, V20, V21 or CODESYS",
    });
  });

  it("exits 1 on errors, prints a summary, and fails on more warnings than --max-warnings", async () => {
    const bad = folder("  #y := 1;");
    expect(await bad.run()).toBe(1);
    expect(bad.out()).toMatch(/Fx\.scl:7: error UNDECLARED[^\n]*\(TIA line 1\)\n(?:[^\n]*\n)*1 error, 0 warnings, \d+ notes? in 1 file\n$/);
    const json = folder("\n  #y := 1;");
    expect(await json.run("--json")).toBe(1);
    expect(JSON.parse(json.out()).items).toContainEqual(expect.objectContaining({ code: "UNDECLARED", line: 8, tiaLine: 2 }));

    // Int := Real is a warning (TIA Portal warns when compiling)
    const warned = folder("  #r := 1.5;\n  #x := #r;");
    expect(await warned.run()).toBe(0);
    expect(warned.out().trim().split("\n").at(-1)).toBe("0 errors, 1 warning in 1 file");
    expect(await warned.run("--max-warnings", "0")).toBe(1);
    expect(warned.out()).toContain("0 errors, 1 warning in 1 file (more than --max-warnings 0)");
    expect(await warned.run("--max-warnings", "1")).toBe(0);
    expect(await warned.run("--max-warnings", "many")).toBe(1);
    expect(warned.err()).toContain("--max-warnings is a number of warnings");
  });

  it("a folder without sources says so instead of a clean bill", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rung-lint-empty-"));
    let out = "";
    expect(await main(["lint"], { cwd: dir, env: {}, stdout: (s: string) => { out += s; }, stderr: () => {} })).toBe(0);
    expect(out).toBe(`no PLC sources in ${dir}: rung lint checks the .scl, .db, .udt and SimaticML files of a workspace (rung pull brings them)
`);
  });
});
