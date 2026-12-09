// SPDX-License-Identifier: MIT
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { blockOf, casesIn, failureText, noTestsHint, parseResults, resultText } from "../src/core/testItems";

describe("test explorer model", () => {
  it("shows the no-tests hint from the CLI exit code, with both filter match rules", () => {
    expect(noTestsHint("Plant_DB", 3)).toBe("No tests for Plant_DB. --filter matches a test path substring or the exact block name. Add tests/Plant_DB.test.yaml with block: Plant_DB.");
    for (const code of [0, 1, 2, null]) expect(noTestsHint("Plant_DB", code)).toBeUndefined();
  });
  it("finds the cases of a test file, block and flow style, with their lines", () => {
    const text = [
      "block: Fx_Motor # the FB",
      "cycle: 10ms",
      "cases:",
      "  - name: starts, latches and stops",
      "    steps:",
      "      - set: { Start: true }",
      "      - { cycle: 1, expect: { Running: true } }",
      "  - { name: 'clamps', steps: [{ cycle: 1 }] }",
      "  - steps:",
      "      - cycle: 1",
      '  - name: "quoted # not a comment"  # a comment',
      "plc: PLC_1",
      "  - name: not a case",
    ].join("\n");
    expect(casesIn(text)).toEqual([
      { name: "starts, latches and stops", line: 3 },
      { name: "clamps", line: 7 },
      { name: "case 3", line: 8 },
      { name: "quoted # not a comment", line: 10 },
    ]);
    expect(casesIn("block: X\n")).toEqual([]);
  });

  it("reads rung test --json out of the process output, warnings before it included", () => {
    const json = JSON.stringify({ files: [{ file: "tests/a.test.yaml", block: "A", cases: [{ name: "x", passed: true, failures: [], ms: 1, line: 4 }] }] }, null, 2);
    expect(parseResults(`rung: note: something\n${json}\n`)?.[0]?.cases[0]?.line).toBe(4);
    expect(parseResults("FAIL something")).toBeUndefined();
    expect(parseResults("{ not json }")).toBeUndefined();
  });

  it("shows a failure like the terminal does, with both values for the diff", () => {
    expect(failureText({ step: 3, name: "Running", expected: false, actual: true })).toEqual({ message: "step 3: Running expected false got true", expected: "false", actual: "true" });
    expect(failureText({ step: 1, name: "Runing", expected: false, actual: "<Runing does not exist>" }).message).toBe("step 1: Runing expected false got <Runing does not exist>");
  });

  it("gives the Test Results panel the lines the terminal prints, so a run never shows as without output", () => {
    const file = { file: "tests/conveyor.test.yaml", block: "FB_Conveyor", cases: [
      { name: "starts", passed: true, failures: [], assertions: 2, ms: 1, line: 3 },
      { name: "faults", passed: false, failures: [{ step: 7, name: "Motor", expected: false, actual: true }], ms: 1, line: 25 },
      { name: "stops", passed: false, failures: [], error: "no such input Stopp", errorStep: 2, ms: 1, line: 40 },
    ] };
    expect(resultText(file)).toBe(
      "ok   FB_Conveyor: starts\r\n" +
        "FAIL tests/conveyor.test.yaml:25 FB_Conveyor: faults\r\n       step 7: Motor expected false got true\r\n" +
        "FAIL tests/conveyor.test.yaml:40 FB_Conveyor: stops — step 2: no such input Stopp\r\n",
    );
    expect(resultText({ file: "tests/x.test.yaml", block: "X", cases: [], error: "block X not found" })).toBe("FAIL tests/x.test.yaml: block X not found\r\n");
    expect(readFileSync(join(__dirname, "..", "src", "testing.ts"), "utf8")).toMatch(/run\.appendOutput\(resultText\(f\)/);
  });
});

describe("blockOf", () => {
  it("reads the block under test, quoted or not, with a comment after it", () => {
    expect(blockOf("block: Fx_Motor\ncases: []\n")).toBe("Fx_Motor");
    expect(blockOf("# tests\nblock: \"Fx Motor\"   # the motor\n")).toBe("Fx Motor");
    expect(blockOf("cases: []\n")).toBeUndefined();
  });
});
