// SPDX-License-Identifier: MIT
// rung on Windows is a .cmd shim (the extension's own copy, npm's global install): every argument passes cmd.exe
// twice, once for `cmd /c` and once for the shim's %*. Names come from the workspace (a quoted SCL name such as
// "a&b".x, a file path), so no argument may end a quote and run what follows, and every one must arrive unchanged.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { buildInvocation } from "../src/core/exec";

const ARGS = [
  'live', 'watch',
  '"x&echo PWNED>pwned1.txt&".Run',
  '"x"&echo PWNED>pwned2.txt',
  'a"|echo PWNED>pwned3.txt',
  '"Fx_Global".Counter',
  "C:\\a b\\x.scl",
  "C:\\a b\\",
  "%PATH%",
  "%",
  "50%",
  "!PATH!",
  "x^y",
  "(a)",
  "a,b;c=d",
  "<in>",
  "\\\\server\\share",
  'tail\\"',
  "",
  "ünïcödé Ə",
];

it.runIf(process.platform === "win32")("passes every argument through a .cmd shim unchanged and runs nothing of it", () => {
  const dir = mkdtempSync(join(tmpdir(), "rung cmd-"));
  const out = join(dir, "argv.json");
  writeFileSync(join(dir, "echo.cjs"), `require("fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));`);
  // the same shape as the extension's shim and npm's: a quoted node, a quoted script, then %*
  writeFileSync(join(dir, "rung.cmd"), `@echo off\r\nsetlocal\r\n"${process.execPath}" "%~dp0echo.cjs" %*\r\n`);
  const inv = buildInvocation([join(dir, "rung.cmd")], ARGS, { platform: "win32", env: process.env, isFile: existsSync, cwd: dir });
  expect(inv.shell).toBe(true);
  const r = spawnSync(inv.file, inv.args, { cwd: dir, windowsVerbatimArguments: true, windowsHide: true, encoding: "utf8" });
  for (const n of [1, 2, 3]) expect(existsSync(join(dir, `pwned${n}.txt`))).toBe(false);
  expect(r.status, r.stderr).toBe(0);
  expect(JSON.parse(readFileSync(out, "utf8"))).toEqual(ARGS);
});

it("refuses a line break in an argument for a .cmd shim (cmd.exe would end the command there)", () => {
  expect(() => buildInvocation(["C:\\bin\\rung.cmd"], ["a\nb"], { platform: "win32", env: {}, isFile: () => true })).toThrow(/line break/);
});

it.runIf(process.platform === "win32")("does the same through the extension's own shim", async () => {
  const { shimText, versionDir } = await import("../src/bundled");
  const { mkdirSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "rung shim-"));
  const out = join(dir, "argv.json");
  mkdirSync(join(dir, versionDir("9.9.9")));
  writeFileSync(join(dir, versionDir("9.9.9"), "rung.cjs"), `require("fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));`);
  writeFileSync(join(dir, "rung.cmd"), shimText(process.execPath, "9.9.9", "win32", {}));
  const inv = buildInvocation([join(dir, "rung.cmd")], ARGS, { platform: "win32", env: process.env, isFile: existsSync, cwd: dir });
  const r = spawnSync(inv.file, inv.args, { cwd: dir, windowsVerbatimArguments: true, windowsHide: true, encoding: "utf8" });
  for (const n of [1, 2, 3]) expect(existsSync(join(dir, `pwned${n}.txt`))).toBe(false);
  expect(r.status, r.stderr).toBe(0);
  expect(JSON.parse(readFileSync(out, "utf8"))).toEqual(ARGS);
});
