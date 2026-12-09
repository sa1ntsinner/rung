// SPDX-License-Identifier: BUSL-1.1
import { describe, it, expect, vi } from "vitest";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { scopedTo, WorkspaceIndex } from "@rung/lsp";
import { runTestFile, runTests, toJUnit } from "../src/index.js";

const fx = (f: string) => readFileSync(fileURLToPath(new URL(`../../../tools/fixtures/scl/${f}`, import.meta.url)), "utf8");
function index() {
  const idx = new WorkspaceIndex();
  for (const f of ["Fx_Motor.scl", "Fx_Valve.scl", "Fx_Counter.scl", "Fx_Global.db", "Fx_Types.udt"]) idx.set(`file:///w/plc/P/blocks/${f}`, fx(f), 0);
  return idx;
}

const MOTOR = `
block: Fx_Motor
cases:
  - name: starts, latches and stops
    steps:
      - set: { Start: true, SpeedSetpoint: 1500 }
      - cycle: 1
      - expect: { Running: true, SpeedOut: 1500 }
      - set: { Start: false }
      - cycle: 1
      - expect: { Running: true }
      - set: { Stop: true }
      - cycle: 1
      - expect: { Running: false, SpeedOut: 0 }
  - name: clamps the setpoint
    steps:
      - set: { Start: true, SpeedSetpoint: 9999 }
      - cycle: 1
      - expect: { SpeedOut: 3000 }
  - name: a wrong expectation fails with details
    steps:
      - set: { Start: true }
      - cycle: 1
      - expect: { Running: false, Latch: true }
`;

describe("rung test runner", () => {
  it("runs cases on an indexed block without walking every document again", async () => {
    const idx = index();
    expect(idx.global("Fx_Motor")?.block).toBeDefined();
    const iterate = vi.spyOn(idx.docs, "values");
    try {
      const report = await runTestFile(idx, "motor.test.yaml", MOTOR);
      expect(report.cases[0]?.passed).toBe(true);
      expect(iterate).not.toHaveBeenCalled();
    } finally {
      iterate.mockRestore();
    }
  });

  it("reuses a PLC's symbol list between tests and invalidates it when a source changes", () => {
    const idx = index();
    const shared = "file:///w/shared/Fx_Valve.scl";
    idx.set(shared, fx("Fx_Valve.scl"), 0);
    const seen = scopedTo(idx, "file:///w/plc/P/blocks/Fx_Motor.scl");
    const lookup = vi.spyOn(idx, "global");
    try {
      expect(seen.allGlobals().some((s) => s.uri === shared)).toBe(false);
      expect(seen.allGlobals().some((s) => s.uri === shared)).toBe(false);
      expect(lookup).toHaveBeenCalledTimes(1);
      idx.remove("file:///w/plc/P/blocks/Fx_Valve.scl");
      expect(seen.allGlobals().some((s) => s.uri === shared)).toBe(true);
    } finally {
      lookup.mockRestore();
    }
  });

  it("accepts TIA-quoted nested members and quotes suggestions", async () => {
    const idx = new WorkspaceIndex();
    idx.set("file:///w/plc/P/blocks/Motor.scl", 'FUNCTION_BLOCK "Motor"\nVAR\n Pid : Struct\n "idb_PI-Control" : Struct\n Controller_Response_Integral : Real;\n END_STRUCT;\n END_STRUCT;\nEND_VAR\nBEGIN\nEND_FUNCTION_BLOCK\n', 0);
    for (const key of ['Pid.idb_PI-Control.Controller_Response_Integral', 'Pid."idb_PI-Control".Controller_Response_Integral']) {
      const r = await runTestFile(idx, "t.yaml", `block: Motor\ncases:\n  - name: quoted\n    steps:\n      - set: { '${key}': 2 }\n      - expect: { '${key}': 2 }\n`);
      expect(r.cases[0]).toMatchObject({ passed: true });
    }
    const typo = await runTestFile(idx, "t.yaml", `block: Motor\ncases:\n  - name: typo\n    steps:\n      - set: { 'Pid.idb_PI-Control.Controller_Response_Integra': 2 }\n`);
    expect(typo.cases[0]?.error).toContain('did you mean Pid."idb_PI-Control".Controller_Response_Integral?');
  });
  it("runs FB cases and reports failures per step", async () => {
    const r = await runTestFile(index(), "tests/motor.test.yaml", MOTOR);
    expect(r.cases.map((c) => [c.name, c.passed])).toEqual([
      ["starts, latches and stops", true],
      ["clamps the setpoint", true],
      ["a wrong expectation fails with details", false],
    ]);
    expect(r.cases[2]!.failures).toEqual([{ step: 3, name: "Running", expected: false, actual: true, line: 24 }]);
  });

  it("uses virtual time for timers (advance) and TIME literals in expectations", async () => {
    const r = await runTestFile(
      index(),
      "t.yaml",
      `block: Fx_Counter\ncycle: 5ms\ncases:\n  - name: debounced count\n    steps:\n      - set: { Pulse: true }\n      - advance: 15ms\n      - expect: { Count: 0 }\n      - advance: 10ms\n      - expect: { Count: 1, Elapsed: "T#20ms", Debounce.Q: true }\n`,
    );
    expect(r.cases[0]).toMatchObject({ passed: true });
  });

  it("tests FCs and global DB members", async () => {
    const r = await runTestFile(index(), "v.yaml", `block: Fx_Valve\ncases:\n  - name: case 1\n    steps:\n      - set: { Enable: true, Mode: 1 }\n      - cycle: 1\n      - expect: { Open: true }\n      - set: { Mode: 2 }\n      - cycle: 1\n      - expect: { Open: false }\n`);
    expect(r.cases[0]!.passed).toBe(true);
    const g = await runTestFile(index(), "g.yaml", `block: Fx_Motor\ncases:\n  - name: case 2\n    steps:\n      - set: { '"Fx_Global".Station.Mode': 3 }\n      - expect: { '"Fx_Global".Station.Mode': 3, '"Fx_Global".Count': 0 }\n`);
    expect(g.cases[0]!.passed).toBe(true);
  });

  it("expects an FC's ENO (ENO := in SCL, SAVE in STL); a stub's named parameter is an output of an STL CALL", async () => {
    const idx = index();
    idx.set("file:///w/plc/P/blocks/Fx_Div.scl", 'FUNCTION "Fx_Div" : Int\nVAR_INPUT\n  a : Int;\n  b : Int;\nEND_VAR\nBEGIN\n  IF #b = 0 THEN\n    ENO := FALSE;\n  ELSE\n    #Fx_Div := #a / #b;\n  END_IF;\nEND_FUNCTION\n', 0);
    idx.set("file:///w/plc/P/blocks/Fx_Pow.awl", 'FUNCTION "Fx_Pow" : Void\nVAR_OUTPUT\n  r : Real;\nEND_VAR\nBEGIN\nNETWORK\nTITLE = power\n      CALL "Lib_Pow" (\n           x := 1.000000e+001,\n           y := #r);\n      CLR;\n      SAVE;\nEND_FUNCTION\n', 0);
    const div = await runTestFile(idx, "d.yaml", "block: Fx_Div\ncases:\n  - name: by zero\n    steps:\n      - set: { a: 4, b: 0 }\n      - cycle: 1\n      - expect: { ENO: false }\n      - set: { b: 2 }\n      - cycle: 1\n      - expect: { ENO: true, Fx_Div: 2 }\n");
    expect(div.cases[0]).toMatchObject({ passed: true });
    const pow = await runTestFile(idx, "p.yaml", "block: Fx_Pow\nstubs:\n  Lib_Pow: { y: 100.0 }\ncases:\n  - name: stub output\n    steps:\n      - cycle: 1\n      - expect: { r: 100.0, ENO: false }\n");
    expect(pow.cases[0]).toMatchObject({ passed: true });
  });

  it("reports unknown blocks, bad YAML and unknown steps clearly", async () => {
    expect((await runTestFile(index(), "a.yaml", "block: Nope\ncases: []\n")).error).toMatch(/not found/);
    expect((await runTestFile(index(), "b.yaml", "block: [unclosed")).error).toMatch(/invalid YAML/);
    const r = await runTestFile(index(), "c.yaml", "block: Fx_Motor\ncases:\n  - name: case 3\n    steps:\n      - jump: 1\n");
    expect(r.cases[0]!.error).toMatch(/unknown step "jump"/);
    expect(r.cases[0]).toMatchObject({ errorStep: 1, errorLine: 5 });
  });

  it("keeps the step an error stopped in, and its line", async () => {
    const r = await runTestFile(index(), "e.yaml", "block: Fx_Motor\ncases:\n  - name: typo in step 2\n    steps:\n      - set: { Start: true }\n      - set: { Strat: false }\n      - cycle: 1\n");
    expect(r.cases[0]).toMatchObject({ passed: false, error: "Strat does not exist (did you mean Start?)", errorStep: 2, errorLine: 6, line: 3 });
    // an error before any step (a block the tests cannot call) has no step
    const idx = index();
    idx.set("file:///w/plc/P/blocks/Fx_Ob.scl", 'DATA_BLOCK "Fx_Ob"\nBEGIN\nEND_DATA_BLOCK\n', 0);
    const ob = await runTestFile(idx, "o.yaml", "block: Fx_Ob\ncases:\n  - name: case 4\n    steps:\n      - cycle: 1\n");
    expect(ob.cases[0]!.error).toMatch(/tests call FBs, FCs, OB bodies or PROGRAMs/);
    expect(ob.cases[0]).not.toHaveProperty("errorStep");
    expect(toJUnit([r])).toContain('<error message="step 2: Strat does not exist (did you mean Start?)"/>');
  });

  it("runs every key of a multi-key step in the order set, cycle, advance, expect", async () => {
    const r = await runTestFile(index(), "m.yaml", "block: Fx_Motor\ncases:\n  - name: case 5\n    steps:\n      - expect: { Running: true }\n        cycle: 1\n        set: { Start: true }\n  - name: case 6\n    steps:\n      - cycle: 1\n        expect: { Running: true }\n");
    expect(r.cases.map((c) => [c.passed, c.error])).toEqual([
      [true, undefined],
      [false, undefined],
    ]);
    expect(r.cases[1]!.failures).toEqual([{ step: 1, name: "Running", expected: true, actual: false, line: 10 }]);
    const bad = await runTestFile(index(), "m.yaml", "block: Fx_Motor\ncases:\n  - name: case 7\n    steps:\n      - cycle: 1\n        expct: { Running: true }\n");
    expect(bad.cases[0]!.error).toMatch(/unknown step "expct"/);
  });

  it("names the block, variable or member a misspelt name most likely meant", async () => {
    const idx = index();
    idx.set("file:///w/plc/P/blocks/Fx_Drive.scl", 'FUNCTION_BLOCK "Fx_Drive"\nVAR\n  drive : Struct\n    speed : Int;\n  END_STRUCT;\n  axes : Array[1..2] of "Fx_Types";\nEND_VAR\nBEGIN\nEND_FUNCTION_BLOCK\n', 0);
    const one = (steps: string, block = "Fx_Motor") => runTestFile(idx, "t.yaml", `block: ${block}\ncases:\n  - name: case 8\n    steps:\n${steps}`);
    expect((await runTestFile(index(), "t.yaml", "block: Fx_Motr\ncases: []\n")).error).toBe("block Fx_Motr not found (did you mean Fx_Motor?)");
    expect((await one("      - set: { Strat: true }\n")).cases[0]!.error).toBe("Strat does not exist (did you mean Start?)");
    expect((await one("      - cycle: 1\n      - expect: { Runing: false }\n")).cases[0]!.error).toBe("Runing does not exist (did you mean Running?)");
    expect((await one("      - set: { '\"Fx_Global\".Cout': 1 }\n")).cases[0]!.error).toBe('"Fx_Global".Cout does not exist (did you mean "Fx_Global".Count?)');
    expect((await one("      - set: { '\"Fx_Globl\".Count': 1 }\n")).cases[0]!.error).toMatch(/ \(did you mean "Fx_Global"\.Count\?\)$/);
    expect((await one("      - set: { drive.sped: 1 }\n", "Fx_Drive")).cases[0]!.error).toBe("drive.sped does not exist (did you mean drive.speed?)");
    expect((await one("      - set: { 'axes[2].Mdoe': 1 }\n", "Fx_Drive")).cases[0]!.error).toBe("axes[2].Mdoe does not exist (did you mean axes[2].Mode?)");
    // the block's own variable written with quotes, as a global
    expect((await one("      - set: { '\"drive\".speed': 1 }\n", "Fx_Drive")).cases[0]!.error).toMatch(/\(did you mean drive\.speed\?\)$/);
    // an FC: inputs for set, outputs for expect
    expect((await one("      - set: { Enabel: true }\n      - cycle: 1\n", "Fx_Valve")).cases[0]!.error).toBe("Enabel does not exist (did you mean Enable?)");
    expect((await one("      - cycle: 1\n      - expect: { Opn: true }\n", "Fx_Valve")).cases[0]!.error).toBe("Opn does not exist (did you mean Open?)");
    // nothing close: the message stays as it was
    expect((await one("      - set: { Throttle: 1 }\n")).cases[0]!.error).toBe("Throttle does not exist");
  });

  it("runs an STL FC: set the globals it reads, advance virtual time, expect what it wrote", async () => {
    const idx = new WorkspaceIndex();
    idx.set("file:///w/plc/P/tags/Fx_Tags.tags.st", "VAR_GLOBAL\n    Fx_Delay AT %T3 : Timer;\nEND_VAR\n", 0);
    idx.set("file:///w/plc/P/blocks/Fx_Io.db", 'DATA_BLOCK "Fx_Io"\nVERSION : 0.1\n   VAR\n      start : Bool;\n      lamp : Bool;\n   END_VAR\nBEGIN\nEND_DATA_BLOCK\n', 0);
    const stl = 'FUNCTION "Fx_Lamp" : Void\n{ S7_Optimized_Access := \'TRUE\' }\nVERSION : 0.1\nBEGIN\nNETWORK\nTITLE = delay\n      A     "Fx_Io".start;\n      L     S5T#1S;\n      SD    "Fx_Delay";\nNETWORK\nTITLE = lamp\n      A     "Fx_Delay";\n      =     "Fx_Io".lamp;\nEND_FUNCTION\n';
    idx.set("file:///w/plc/P/blocks/Fx_Lamp.awl", stl, 0);
    const yaml = [
      "block: Fx_Lamp",
      "cycle: 100ms",
      "cases:",
      "  - name: lights one second after start, goes out with it",
      "    steps:",
      "      - set: { '\"Fx_Io\".start': true }",
      "      - advance: 900ms",
      "      - expect: { '\"Fx_Io\".lamp': false }",
      "      - advance: 200ms",
      "      - expect: { '\"Fx_Io\".lamp': true }",
      "      - set: { '\"Fx_Io\".start': false }",
      "      - cycle: 1",
      "      - expect: { '\"Fx_Io\".lamp': false }",
    ].join("\n");
    const r = await runTestFile(idx, "tests/lamp.test.yaml", yaml);
    expect(r.cases.map((c) => [c.passed, c.error, c.failures])).toEqual([[true, undefined, []]]);
  });

  it("addresses array elements in set/expect and keeps FC IN_OUT values between cycles", async () => {
    const idx = index();
    idx.set("file:///w/plc/P/blocks/Arr.scl", 'FUNCTION_BLOCK "Arr"\nVAR\n  pts : Array[1..3] of "Fx_Types";\n  grid : Array[0..1, 0..2] of Int;\n  sum : Int;\nEND_VAR\nBEGIN\n  #sum := #pts[2].Mode + #grid[1, 2];\nEND_FUNCTION_BLOCK\n', 0);
    idx.set("file:///w/plc/P/blocks/Inc.scl", 'FUNCTION "Inc" : Void\nVAR_IN_OUT\n  acc : Int;\nEND_VAR\nBEGIN\n  #acc := #acc + 1;\nEND_FUNCTION\n', 0);
    const a = await runTestFile(idx, "a.yaml", "block: Arr\ncases:\n  - name: case 9\n    steps:\n      - set: { 'pts[2].Mode': 3, 'grid[1,2]': 4 }\n      - cycle: 1\n      - expect: { sum: 7, 'pts[2].Mode': 3, pts.2.Mode: 3 }\n");
    expect(a.cases.map((c) => [c.passed, c.error, c.failures])).toEqual([[true, undefined, []]]);
    const f = await runTestFile(idx, "f.yaml", "block: Inc\ncases:\n  - name: case 10\n    steps:\n      - set: { acc: 0 }\n      - cycle: 3\n      - expect: { acc: 3 }\n");
    expect(f.cases.map((c) => [c.passed, c.error, c.failures])).toEqual([[true, undefined, []]]);
  });

  it("rejects set values of the wrong kind", async () => {
    const r = await runTestFile(index(), "t.yaml", "block: Fx_Motor\ncases:\n  - name: case 11\n    steps:\n      - set: { Start: 1 }\n");
    expect(r.cases[0]!.error).toMatch(/Start expects a BOOL \(true\/false\), got 1/);
  });

  it("rejects values the declared type cannot hold, also for an FC's inputs before the first cycle", async () => {
    const idx = new WorkspaceIndex();
    idx.set("file:///w/Fx_Add.scl", 'FUNCTION "Fx_Add" : Int\nVAR_INPUT\n  a : Int;\n  on : Bool;\nEND_VAR\nBEGIN\n  #Fx_Add := #a + 1;\nEND_FUNCTION\n', 0);
    const run = async (set: string) => (await runTestFile(idx, "t.yaml", `block: Fx_Add\ncases:\n  - name: case 12\n    steps:\n      - set: ${set}\n`)).cases[0]!.error;
    expect(await run("{ a: 40000 }")).toMatch(/a is Int: 40000 is outside -32768\.\.32767/);
    expect(await run("{ a: 1.5 }")).toMatch(/a is Int: expects a whole number, got 1\.5/);
    expect(await run("{ on: 1 }")).toMatch(/on expects a BOOL \(true\/false\), got 1/);
    expect(await run("{ a: 32767, on: true }")).toBeUndefined();
  });

  it("sets a 64-bit word past 2^53 exactly as 16#..., such as a CANopen word in an LWord's top word", async () => {
    const idx = new WorkspaceIndex();
    idx.set("file:///w/Fx_Top.scl", 'FUNCTION_BLOCK "Fx_Top"\nVAR_INPUT\n  raw : LWord;\nEND_VAR\nVAR_OUTPUT\n  top : Word;\nEND_VAR\nBEGIN\n  #top := #raw.%W3;\nEND_FUNCTION_BLOCK\n', 0);
    const run = async (raw: string) => (await runTestFile(idx, "t.yaml", `block: Fx_Top\ncases:\n  - name: top word\n    steps:\n      - set: { raw: ${raw} }\n      - cycle: 1\n      - expect: { top: 12405 }\n`)).cases[0]!;
    expect([(await run("'16#3075_0000_0000_0000'")).passed, (await run("'16#3075_0000_0000_0000'")).error]).toEqual([true, undefined]);
    expect((await run("'16#3075_0000_0000_0001'")).error).toMatch(/16#3075_0000_0000_0001 cannot be held exactly/);
    expect((await run("3491697086095687680")).error).toMatch(/is past 2\^53 and may not be what was written; write it as 16#/);
    expect((await run("'16#1_0000_0000_0000_0000'")).error).toMatch(/raw is LWord: .* is outside/);
  });

  it("with two PLCs, the test says which PLC's block (plc: or tests/<PLC>/), never a guess", async () => {
    const idx = new WorkspaceIndex();
    for (const [plc, add] of [["PLC_A", 1], ["PLC_B", 2]] as const)
      idx.set(`file:///w/plc/${plc}/blocks/Fx_Add.scl`, `FUNCTION "Fx_Add" : Int\nVAR_INPUT\n  a : Int;\nEND_VAR\nBEGIN\n  #Fx_Add := #a + ${add};\nEND_FUNCTION\n`, 0);
    const test = (extra: string) => `block: Fx_Add\n${extra}cases:\n  - name: case 13\n    steps:\n      - { set: { a: 1 }, cycle: 1, expect: { Fx_Add: 3 } }\n`;
    expect((await runTestFile(idx, "tests/add.test.yaml", test(""))).error).toMatch(/Fx_Add is in several PLCs \(PLC_A, PLC_B\): add `plc: PLC_A`/);
    expect((await runTestFile(idx, "tests/add.test.yaml", test("plc: PLC_B\n"))).cases[0]!.passed).toBe(true);
    expect((await runTestFile(idx, "tests/PLC_B/add.test.yaml", test(""))).cases[0]!.passed).toBe(true);
    expect((await runTestFile(idx, "tests/PLC_A/add.test.yaml", test(""))).cases[0]!.passed).toBe(false);
  });

  it("a bare GVL name in a step means the test's PLC's list", async () => {
    const idx = new WorkspaceIndex();
    for (const [plc, list] of [["PLC_A", "GVL_A"], ["PLC_B", "GVL_B"]] as const) {
      idx.set(`file:///w/plc/${plc}/tags/${list}.st`, "VAR_GLOBAL\n  x : INT;\nEND_VAR\n", 0);
      idx.set(`file:///w/plc/${plc}/blocks/FB_R.st`, "FUNCTION_BLOCK FB_R\nVAR_OUTPUT\n  y : INT;\nEND_VAR\ny := x * 2;\nEND_FUNCTION_BLOCK\n", 0);
    }
    const r = await runTestFile(idx, "tests/PLC_B/r.test.yaml", "block: FB_R\ncases:\n  - name: case 14\n    steps:\n      - { set: { x: 5 }, cycle: 1, expect: { y: 10 } }\n");
    expect(r.error).toBeUndefined();
    expect(r.cases[0]).toMatchObject({ passed: true });
  });

  it("discovers tests/**/*.test.yaml and renders JUnit XML", async () => {
    const root = mkdtempSync(join(tmpdir(), "rung-tests-"));
    mkdirSync(join(root, "tests", "drives"), { recursive: true });
    writeFileSync(join(root, "tests", "drives", "motor.test.yaml"), MOTOR);
    const results = await runTests(root, index());
    expect(results.map((r) => r.file)).toEqual(["tests/drives/motor.test.yaml"]);
    const xml = toJUnit(results);
    expect(xml).toContain('tests="3" failures="1"');
    expect(xml).toContain("step 3: Running expected false got true");
  });

  it("--filter matches the block under test as well as the file path", async () => {
    const root = mkdtempSync(join(tmpdir(), "rung-tests-"));
    mkdirSync(join(root, "tests"), { recursive: true });
    writeFileSync(join(root, "tests", "motor.test.yaml"), MOTOR); // block: Fx_Motor
    expect((await runTests(root, index(), "Fx_Motor")).map((r) => r.file)).toEqual(["tests/motor.test.yaml"]);
    expect((await runTests(root, index(), "motor")).map((r) => r.file)).toEqual(["tests/motor.test.yaml"]);
    expect(await runTests(root, index(), "Fx_Valve")).toEqual([]);
  });
});
