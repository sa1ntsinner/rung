// SPDX-License-Identifier: BUSL-1.1
// A block rename follows the references to the block in test files, and only those: case names, labels and other
// strings that happen to read like the old name stay as the person wrote them.
import { describe, it, expect } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { renameInTests } from "../src/objects.js";

function renamed(body: string, to: string, from = "Pump") {
  const root = mkdtempSync(join(tmpdir(), "rung-rename-yaml-"));
  mkdirSync(join(root, "tests"));
  writeFileSync(join(root, "tests", "pump.test.yaml"), body);
  return renameInTests(root, from, to, "PLC_1").then(() => readFileSync(join(root, "tests", "pump.test.yaml"), "utf8"));
}

describe("renameInTests", () => {
  it("leaves another block's case names and string values alone, and follows its references", async () => {
    const body = `block: Other\ncases:\n  - name: "Pump"\n    steps:\n      - expect: { Label: "Pump", '"Pump".x': 1 }\n`;
    expect(await renamed(body, "Drive")).toBe(`block: Other\ncases:\n  - name: "Pump"\n    steps:\n      - expect: { Label: "Pump", '"Drive".x': 1 }\n`);
  });

  it("renames the block and an FC's return value in its own tests, not its labels or comments", async () => {
    const body = `block: Pump # the FC\ncases:\n  - name: Pump\n    steps:\n      - expect: { Label: "Pump", Pump: 1 }\n      - expect:\n          Pump: 2 # Pump returns 2\n`;
    expect(await renamed(body, "Drive")).toBe(`block: Drive # the FC\ncases:\n  - name: Pump\n    steps:\n      - expect: { Label: "Pump", Drive: 1 }\n      - expect:\n          Drive: 2 # Pump returns 2\n`);
  });

  it.each(["Pump #1", "A$&B", "it's", 'say "hi"', "true"])("writes the new name %s as YAML that reads back literally", async (name) => {
    const out = await renamed(`block: "Pump" # quoted\ncases:\n  - steps:\n      - expect: { Pump: 1, '"Pump".x': 2 }\n`, name);
    const doc = parse(out);
    expect(doc.block).toBe(name);
    expect(doc.cases[0].steps[0].expect).toEqual({ [name]: 1, [`"${name}".x`]: 2 });
    expect(out).toContain("# quoted");
  });
});
