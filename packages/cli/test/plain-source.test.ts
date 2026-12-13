// SPDX-License-Identifier: BUSL-1.1
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { main } from "../src/main.js";

it("formats Windows-1252 SCL without changing a literal or its line endings", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rung-ansi-"));
  const file = join(dir, "Price.scl");
  const head = 'FUNCTION_BLOCK "Price"\r\nVAR_OUTPUT\r\n  amount : String;\r\nEND_VAR\r\nBEGIN\r\n';
  const tail = "#amount := '10 \x80';\r\nEND_FUNCTION_BLOCK\r\n";
  const io = { cwd: dir, env: {}, stdout: () => {}, stderr: () => {} };
  try {
    writeFileSync(file, Buffer.from(head + "   " + tail, "latin1"));
    expect(await main(["format"], io)).toBe(0);
    expect(readFileSync(file)).toEqual(Buffer.from(head + "\t" + tail, "latin1"));
    expect(await main(["format", "--check"], io)).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("resolves a UTF-8 call to a Windows-1252 block in a plain folder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rung-ansi-"));
  let out = "";
  const io = { cwd: dir, env: {}, stdout: (s: string) => { out += s; }, stderr: () => {} };
  try {
    writeFileSync(join(dir, "Price.scl"), Buffer.from('FUNCTION "Preis \x80" : Void\nBEGIN\nEND_FUNCTION\n', "latin1"));
    writeFileSync(join(dir, "Call.scl"), 'FUNCTION "Call" : Void\nBEGIN\n  "Preis €"();\nEND_FUNCTION\n');
    expect(await main(["lint", "--json"], io)).toBe(0);
    expect(JSON.parse(out).items).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
