// SPDX-License-Identifier: BUSL-1.1
import { describe, expect, it } from "vitest";
import { diagnostics, WorkspaceIndex } from "../src/index.js";

const uri = "file:///w/plc/P/blocks/X.scl";

function setup(text: string, codes: string[], path = uri) {
  const index = new WorkspaceIndex();
  index.set(path, text, 0);
  return {
    index,
    problems: () => diagnostics(index, path).filter((d) => codes.includes(d.code))
      .map((d) => [d.code, d.severity, text.slice(d.start, d.end), d.tiaLine]),
  };
}

describe("TIA SCL lint", () => {
  it("flags EN and ENO on the block interface", () => {
    const text = `FUNCTION_BLOCK "X"
VAR_INPUT
  en : Bool;
  config : Struct
    eno : Bool;
  END_STRUCT;
END_VAR
VAR_OUTPUT
  eNo : Bool;
END_VAR
VAR_IN_OUT
  "EN" : Bool;
END_VAR
VAR_TEMP
  eno : Bool;
  enabled : Bool;
END_VAR
BEGIN
END_FUNCTION_BLOCK
`;
    expect(setup(text, ["RESERVED_PARAMETER"]).problems()).toEqual([
      ["RESERVED_PARAMETER", "error", "en", undefined],
      ["RESERVED_PARAMETER", "error", "eNo", undefined],
      ["RESERVED_PARAMETER", "warning", '"EN"', undefined],
    ]);
  });

  it("flags EN input arguments inside calls, including nested and unavailable calls", () => {
    const codes = ["EN_ARGUMENT", "UNKNOWN_PARAMETER"];
    const text = `FUNCTION "X" : Void
VAR_TEMP
  ok : Bool;
END_VAR
VAR
  motors : Array[0..1] of "Motor";
END_VAR
BEGIN
  "F"(en (* enable *) := TRUE, ENO => #ok);
  "F"(ENO => #ok);
  "Outer"(arg := "F"(En := TRUE));
  "Unmirrored"(EN := FALSE);
  ENO := FALSE;
  // "F"(EN := TRUE);
  #motors[0](EN := TRUE);
END_FUNCTION
`;
    const t = setup(text, codes);
    t.index.set("file:///w/plc/P/blocks/F.scl", 'FUNCTION "F" : Bool\nBEGIN\n  #F := TRUE;\nEND_FUNCTION\n', 0);
    expect(t.problems()).toEqual([
      ["EN_ARGUMENT", "error", "en", 1],
      ["EN_ARGUMENT", "error", "En", 3],
      ["EN_ARGUMENT", "warning", "EN", 4],
      ["EN_ARGUMENT", "warning", "EN", 7],
    ]);
  });

  it("flags only zero divisors in constant arithmetic", () => {
    const text = `FUNCTION "X" : Void
VAR_TEMP
  x : DInt;
  r : Real;
  y : DInt;
END_VAR
VAR CONSTANT
  Zero : DInt := 0;
END_VAR
BEGIN
  #x := #x / 0 + 1;
  #x := #x / (1 / 159);
  #x := #x / (2 * (3 + 1) - 8);
  #x := #x / (DINT#16#0000);
  #x := #x / (#Zero + "GlobalZero");
  #r := #r / (REAL#1.5 - REAL#1.5);
  #x /= -0;
  #x := #x / (1 / 0);
  #x := #x / (0 + #y);
  #x := #x / (#y - #y);
  #x := #x / (2 + 3 * 4 - 20);
  #x := #x / 2 ** 0;
  #x := #x / (2 ** 0);
  #r := #r / (1.0 / 159);
  #x := #x / "F"(0);
  #x := #x / #y[0];
  #x := #x / (SINT#127 + 1 - SINT#127 - 1);
  REGION Caption / 0
    // #x := #x / 0;
  END_REGION Caption / 0
  #x := #x / (DINT#3 - SINT#3);
  #x := #x / (-3 MOD 3);
END_FUNCTION
`;
    const t = setup(text, ["DIVISION_BY_ZERO"]);
    t.index.set("file:///w/plc/P/tags/Tags.tags.st", "VAR_GLOBAL CONSTANT\n  GlobalZero : DInt := 0;\nEND_VAR\n", 0);
    expect(t.problems()).toEqual([
      ["DIVISION_BY_ZERO", "error", "0", 1],
      ["DIVISION_BY_ZERO", "error", "(1 / 159)", 2],
      ["DIVISION_BY_ZERO", "error", "(2 * (3 + 1) - 8)", 3],
      ["DIVISION_BY_ZERO", "error", "(DINT#16#0000)", 4],
      ["DIVISION_BY_ZERO", "warning", '(#Zero + "GlobalZero")', 5],
      ["DIVISION_BY_ZERO", "warning", "(REAL#1.5 - REAL#1.5)", 6],
      ["DIVISION_BY_ZERO", "error", "-0", 7],
      ["DIVISION_BY_ZERO", "error", "0", 8],
      ["DIVISION_BY_ZERO", "warning", "(DINT#3 - SINT#3)", 21],
      ["DIVISION_BY_ZERO", "error", "(-3 MOD 3)", 22],
    ]);
  });

  it("keeps Siemens compile rules out of IEC ST", () => {
    const text = "FUNCTION X : DINT\nVAR_INPUT\n  en : BOOL;\nEND_VAR\nX := F(EN := en) / (1 / 159);\nEND_FUNCTION\n";
    expect(setup(text, ["RESERVED_PARAMETER", "EN_ARGUMENT", "DIVISION_BY_ZERO"], "file:///w/X.st").problems()).toEqual([]);
  });
});
