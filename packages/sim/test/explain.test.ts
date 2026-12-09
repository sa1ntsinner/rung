// SPDX-License-Identifier: BUSL-1.1
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { WorkspaceIndex } from "@rung/lsp";
import { explainStatic, type WhyNode } from "../src/index.js";

const MOTOR = readFileSync(fileURLToPath(new URL("../../../tools/fixtures/scl/Fx_Motor.scl", import.meta.url)), "utf8");
const show = (n: WhyNode, pad = ""): string[] => [`${pad}${n.kind}: ${n.text}${n.value !== undefined ? ` = ${n.value}` : ""}${n.at ? ` @${n.at.line}` : ""}`, ...n.children.flatMap((c) => show(c, pad + "  "))];

describe("Why? from the values a PLC has now", () => {
  const idx = new WorkspaceIndex();
  idx.set("file:///w/plc/P/blocks/Fx_Motor.scl", MOTOR, 0);
  const now: Record<string, unknown> = { "#START": false, "#STOP": true, "#LATCH": false, "#RUNNING": false, "#SPEEDSETPOINT": 1500, "#SPEEDOUT": 0 };
  const value = (label: string) => now[label.toUpperCase()];

  it("follows a value to its writer and that writer's operands", () => {
    expect(show(explainStatic(idx, "file:///w/plc/P/blocks/Fx_Motor.scl", "Running", value, 2))).toEqual([
      "value: #Running = FALSE",
      "  write: #Running := #Latch; @23",
      "    value: #Latch = FALSE",
      "      write: #Latch := (#Start OR #Latch) AND NOT #Stop; @22",
      "        value: #Start = FALSE",
      "        value: #Latch = FALSE",
      "        value: #Stop = TRUE",
    ]);
  });

  it("lists every writer with the branch it stands in, worked out from the values now", () => {
    expect(show(explainStatic(idx, "file:///w/plc/P/blocks/Fx_Motor.scl", "#SpeedOut", value, 1))).toEqual([
      "value: #SpeedOut = 0",
      "  note: 2 statements write it; of those that run in a cycle, the last one decides",
      "  write: #SpeedOut := LIMIT(MN := 0.0, IN := #SpeedSetpoint, MX := 3000.0); @25",
      "    value: #SpeedSetpoint = 1500",
      "    condition: IF #Running THEN = FALSE now @24",
      "      value: #Running = FALSE",
      "  write: #SpeedOut := 0.0; @27",
      "    condition: IF #Running THEN = ELSE: every condition is FALSE now @24",
    ]);
  });

  it("an input stands alone; a value the block does not write says so", () => {
    expect(show(explainStatic(idx, "file:///w/plc/P/blocks/Fx_Motor.scl", "#Start", value))).toEqual(["value: #Start = FALSE"]);
    expect(show(explainStatic(idx, "file:///w/plc/P/blocks/Fx_Motor.scl", '"Plant".Ready', value))[1]).toMatch(/note: not written in Fx_Motor/);
  });

  it("refuses graphical XML rather than claiming that its output has no writer", () => {
    const xml = readFileSync(fileURLToPath(new URL("../../lsp/test/vci/Program blocks/Lad/FB_Lad.xml", import.meta.url)), "utf8");
    const uri = "file:///w/plc/P/blocks/FB_Lad.xml";
    const index = new WorkspaceIndex();
    index.set(uri, xml, 0);
    expect(() => explainStatic(index, uri, "Running", () => undefined)).toThrow(/Why.*SCL\/ST.*who.*xref/);
  });

  it("refuses STL rather than treating an unanalysed body as no writes", () => {
    const uri = "file:///w/plc/P/blocks/Main.awl";
    const index = new WorkspaceIndex();
    index.set(uri, 'ORGANIZATION_BLOCK "Main"\nBEGIN\n SET;\n = "Pump_1";\nEND_ORGANIZATION_BLOCK\n', 0);
    expect(() => explainStatic(index, uri, '"Pump_1"', () => undefined)).toThrow(/Why.*SCL\/ST/);
  });

  it("explains each variable once, so a block where everything reads everything stays small", () => {
    const n = 12;
    const vars = Array.from({ length: n }, (_, i) => `  v${i} : Int;`);
    const body = Array.from({ length: n }, (_, i) => `  #v${i} := ${Array.from({ length: n }, (_, j) => `#v${j}`).filter((_, j) => j !== i).join(" + ")};`);
    const uri = "file:///w/plc/P/blocks/Dense.scl";
    const index = new WorkspaceIndex();
    index.set(uri, ['FUNCTION_BLOCK "Dense"', "VAR", ...vars, "END_VAR", "BEGIN", ...body, "END_FUNCTION_BLOCK", ""].join("\n"), 0);
    const size = (w: WhyNode): number => 1 + w.children.reduce((sum, c) => sum + size(c), 0);
    // every variable once: n writes with n-1 operands each, and the value nodes around them
    expect(size(explainStatic(index, uri, "v0", () => undefined, 6))).toBeLessThan(n * n * 2);
  });

  it("names a variable the block does not have", () => {
    expect(() => explainStatic(idx, "file:///w/plc/P/blocks/Fx_Motor.scl", "Runing", value)).toThrow("Fx_Motor has no variable Runing: did you mean Running?");
  });
});
