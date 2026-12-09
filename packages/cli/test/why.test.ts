// SPDX-License-Identifier: BUSL-1.1
import { expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultConfig, formatConfig } from "@rung/core";
import { main } from "../src/main.js";

it("why refuses LAD XML with navigation advice and emits no false explanation", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "rung-why-xml-"));
  writeFileSync(join(cwd, "FB_Lad.xml"), readFileSync(fileURLToPath(new URL("../../lsp/test/vci/Program blocks/Lad/FB_Lad.xml", import.meta.url))));
  const out: string[] = [], err: string[] = [];
  const result = await main(["why", "FB_Lad.xml", "Running", "--json"], { cwd, env: {}, stdout: s => out.push(s), stderr: s => err.push(s) });
  expect(result).toBe(1);
  expect(out).toEqual([]);
  expect(err.join("")).toMatch(/Why.*SCL\/ST.*who.*xref/);
});

it.each([
  { configured: false, message: "no live connection: add [live.plc.PLC_1]" },
  { configured: true, message: "Motor has no instance DB of its own" },
])("explains the FB when a live connection is configured: $configured", async ({ configured, message }) => {
  const cwd = mkdtempSync(join(tmpdir(), "rung-why-fb-"));
  const block = "plc/PLC_1/blocks/Motor.scl";
  mkdirSync(join(cwd, "plc/PLC_1/blocks"), { recursive: true });
  const config = defaultConfig("fixture.ap20", "V20", "", []);
  if (configured) config.live = { plc: { PLC_1: { transport: "s7commplus", address: "192.168.254.1", allowWrites: false } } };
  writeFileSync(join(cwd, "rung.toml"), formatConfig(config));
  writeFileSync(join(cwd, block), 'FUNCTION_BLOCK "Motor"\nVAR_OUTPUT\n  Running : Bool;\nEND_VAR\nBEGIN\n  #Running := TRUE;\nEND_FUNCTION_BLOCK\n');
  const out: string[] = [];
  expect(await main(["why", block, "Running", "--json"], { cwd, env: {}, stdout: (s) => out.push(s), stderr: () => {} })).toBe(0);
  expect(JSON.parse(out.join(""))).toMatchObject({
    source: expect.stringContaining(`code only — ${message}`),
    tree: { children: [expect.objectContaining({ kind: "write", text: "#Running := TRUE;" })] },
  });
});
