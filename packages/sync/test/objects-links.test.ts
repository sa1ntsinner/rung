// SPDX-License-Identifier: BUSL-1.1
import { it, expect } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renameInTests, stageExport, stageForImport } from "../src/objects.js";
import { FakeBridge } from "./fake-bridge.js";

it.each(["export", "import"])("never stages a block for %s outside the workspace", async direction => {
  const root = mkdtempSync(join(tmpdir(), "rung-stage-"));
  const outside = mkdtempSync(join(tmpdir(), "rung-out-"));
  mkdirSync(join(root, ".rung"));
  symlinkSync(outside, join(root, ".rung", "tmp"), "junction");
  const bridge = new FakeBridge();
  const address = "plc:PLC_1/blocks/Pump";
  bridge.add(address, { content: "// project source" });
  const result = direction === "export"
    ? stageExport(root, bridge, address, "plc/PLC_1/blocks/Pump")
    : stageForImport(root, "scl", { ".scl": "// project source" });
  await expect(result).rejects.toMatchObject({ code: "PATH_ESCAPE" });
  expect(bridge.exportCalls).toEqual([]);
  expect(readdirSync(outside)).toEqual([]);
});

it("leaves tests outside the workspace alone on a block rename", async () => {
  const root = mkdtempSync(join(tmpdir(), "rung-rename-"));
  const outside = mkdtempSync(join(tmpdir(), "rung-out-"));
  const file = join(outside, "pump.test.yaml");
  writeFileSync(file, "block: Pump\n");
  symlinkSync(outside, join(root, "tests"), "junction");
  expect(await renameInTests(root, "Pump", "Drive", "PLC_1")).toEqual([]);
  expect(readFileSync(file, "utf8")).toBe("block: Pump\n");
});
