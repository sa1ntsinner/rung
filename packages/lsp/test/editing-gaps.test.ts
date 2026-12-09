// SPDX-License-Identifier: BUSL-1.1
// What TIA Portal's SCL editor gives every day, through the language server: members past an array index, start
// values on hover, statement templates, PLC tags without the quote typed first.
import { describe, it, expect } from "vitest";
import { WorkspaceIndex, complete, diagnostics, hover, signatureHelp } from "../src/index.js";

const P = "file:///w/plc/PLC_1";
const MOTOR = `TYPE "UDT_Motor"
VERSION : 0.1
   STRUCT
      Speed : Real := 1.5;   // set speed
      Fault : Struct
         Code : Int := 7;
      END_STRUCT;
   END_STRUCT;

END_TYPE
`;
const LINE = `TYPE "UDT_Line"
VERSION : 0.1
   STRUCT
      Motors : Array[1..4] of "UDT_Motor";
      Grid : Array[0..1, 0..1] of "UDT_Motor";
   END_STRUCT;

END_TYPE
`;
const DB = `DATA_BLOCK "Line_DB"
{ S7_Optimized_Access := 'TRUE' }
VERSION : 0.1
NON_RETAIN
   VAR
      Line : "UDT_Line";
      Total : DInt := 100;   // parts counted
   END_VAR

BEGIN

END_DATA_BLOCK
`;
const FB = `FUNCTION_BLOCK "FB_Motor"
{ S7_Optimized_Access := 'TRUE' }
VERSION : 0.1
   VAR_INPUT
      SetSpeed : Real := 2.5;
   END_VAR
   VAR
      Steps : Array[0..3] of "UDT_Motor";
      i : Int;
   END_VAR

BEGIN
\t;
END_FUNCTION_BLOCK
`;
const IDB = `DATA_BLOCK "Motor_DB"
{ S7_Optimized_Access := 'TRUE' }
VERSION : 0.1
NON_RETAIN
"FB_Motor"

BEGIN
   SetSpeed := 3.0;

END_DATA_BLOCK
`;
const TAGS = `VAR_GLOBAL
    StartButton AT %I0.0 : Bool;  // green start button
END_VAR

VAR_GLOBAL CONSTANT
    MaxMotors : Int := 4;  // drives per line
END_VAR
`;

function workspace() {
  const idx = new WorkspaceIndex();
  idx.set(`${P}/types/UDT_Motor.udt`, MOTOR, 0);
  idx.set(`${P}/types/UDT_Line.udt`, LINE, 0);
  idx.set(`${P}/blocks/Line_DB.db`, DB, 0);
  idx.set(`${P}/blocks/FB_Motor.scl`, FB, 0);
  idx.set(`${P}/blocks/Motor_DB.db`, IDB, 0);
  idx.set(`${P}/tags/Inputs.tags.st`, TAGS, 0);
  return idx;
}
const FBURI = `${P}/blocks/FB_Motor.scl`;

/** Completion labels with `typed` written where the body's `;` is. */
function typing(typed: string, snippets = false) {
  const idx = workspace();
  const text = FB.replace("\t;", `\t${typed}`);
  idx.set(FBURI, text, 1);
  return complete(idx, FBURI, text.indexOf(`\t${typed}`) + 1 + typed.length, snippets);
}
const labels = (typed: string) => typing(typed).map((c) => c.label);

describe("completion past an array index", () => {
  it("lists the element's members", () => {
    expect(labels('"Line_DB".Line.Motors[1].')).toEqual(["Speed", "Fault"]);
    expect(labels("#Steps[#i].")).toEqual(["Speed", "Fault"]);
    expect(labels('"Line_DB".Line.Motors[#i + 1].Fault.')).toEqual(["Code"]);
    expect(labels('"Line_DB".Line.Grid[0, #Steps[1].Fault.Code].')).toEqual(["Speed", "Fault"]);
  });
});

describe("hover", () => {
  const at = (idx: WorkspaceIndex, uri: string, needle: string, delta = 1) => hover(idx, uri, idx.docs.get(uri)!.text.indexOf(needle) + delta)?.markdown;
  const body = (code: string) => {
    const idx = workspace();
    idx.set(FBURI, FB.replace("\t;", code), 1);
    return idx;
  };
  it("shows a member's start value, through arrays and structs", () => {
    const idx = body('\t#i := "Line_DB".Total + "Line_DB".Line.Motors[1].Fault.Code;\n\t#SetSpeed := "Line_DB".Line.Motors[2].Speed;');
    expect(at(idx, FBURI, "Total")).toBe("VAR **Total** : `DInt` — parts counted\n\nStart value: `100`");
    expect(at(idx, FBURI, "Code")).toBe("Member **Code** : `Int`\n\nStart value: `7`");
    expect(at(idx, FBURI, "Speed;")).toBe("Member **Speed** : `Real` — set speed\n\nStart value: `1.5`");
  });
  it("in an instance DB, the start value that DB has, and the FB's", () => {
    const idx = workspace();
    expect(at(idx, `${P}/blocks/Motor_DB.db`, "SetSpeed :=")).toBe("VAR_INPUT **SetSpeed** : `Real`\n\nStart value: `3.0` in Motor_DB (`2.5` in FB_Motor)");
  });
  it("shows a PLC tag's and a constant's comment", () => {
    const idx = body('\tIF "StartButton" THEN #i := "MaxMotors"; END_IF;');
    expect(at(idx, FBURI, "StartButton")).toBe("PLC tag **StartButton** : `Bool` at `%I0.0` (table Inputs) — green start button");
    expect(at(idx, FBURI, "MaxMotors")).toBe("PLC constant **MaxMotors** : `Int` = `4` (table Inputs) — drives per line");
  });
  it("an instance DB in a call shows its FB's interface", () => {
    const idx = body('\t"Motor_DB"(SetSpeed := 1.0);');
    expect(at(idx, FBURI, "Motor_DB")).toBe('**DB Motor_DB** (of "FB_Motor")\n\n- VAR_INPUT SetSpeed : Real');
  });
});

describe("completion where a statement starts", () => {
  it("offers IF, CASE, FOR, WHILE, REPEAT and REGION as templates", () => {
    const items = typing("IF", true);
    expect(items.find((c) => c.label === "IF")).toMatchObject({ kind: "keyword", snippet: true, insertText: "IF ${1:condition} THEN\n\t$0\nEND_IF;" });
    for (const k of ["CASE", "FOR", "WHILE", "REPEAT", "REGION"]) expect(items.find((c) => c.label === k)?.snippet).toBe(true);
    // without snippets, and inside an expression, the plain keyword
    expect(typing("IF").find((c) => c.label === "IF")).toEqual({ label: "IF", kind: "keyword" });
    expect(typing("#i := #i + RE", true).find((c) => c.label === "REGION")).toEqual({ label: "REGION", kind: "keyword" });
  });
});

describe("completion of PLC tags, constants, DBs and FCs by name", () => {
  it("lists them before a quote is typed, and writes the quotes", () => {
    const items = typing("#i := Ma");
    expect(items.find((c) => c.label === "MaxMotors")).toMatchObject({ kind: "constant", insertText: '"MaxMotors"' });
    expect(items.find((c) => c.label === "Line_DB")).toMatchObject({ kind: "module", insertText: '"Line_DB"' });
    // a data type is no value
    expect(items.find((c) => c.label === "UDT_Motor")).toBeUndefined();
    // an instance DB where a statement starts: its call with every parameter
    expect(typing("Mo", true).find((c) => c.label === "Motor_DB")).toMatchObject({ snippet: true, insertText: '"Motor_DB"(SetSpeed := ${1})' });
  });
});

describe("system instructions engineers call every day", () => {
  it("get signature help, hover, completion with every parameter, and checked argument names", () => {
    const idx = workspace();
    const code = "\tMOVE_BLK(IN := #Steps[0], COUNT := 2, OUT => #Steps[2]);\n\t#i := T_DIFF(IN1 := #a, IN2 := #b);\n\tFILL_BLK(IN := #Steps[0], CNT := 2, OUT => #Steps[1]);";
    const text = FB.replace("\t;", code);
    idx.set(FBURI, text, 1);
    const sig = signatureHelp(idx, FBURI, text.indexOf("COUNT :="));
    expect(sig?.signatures[0]!.label).toBe("MOVE_BLK(IN : ANY, COUNT : UDInt, OUT => ANY)");
    expect(sig?.activeParameter).toBe(1);
    expect(hover(idx, FBURI, text.indexOf("T_DIFF") + 1)?.markdown).toMatch(/^\*\*T_DIFF\*\*\(IN1 : DTL\/DT\/LDT\/TOD\/LTOD, IN2 : DTL\/DT\/LDT\/TOD\/LTOD\) : Time\/LTime/);
    expect(diagnostics(idx, FBURI).filter((d) => d.code === "UNKNOWN_PARAMETER").map((d) => d.message)).toEqual(["CNT is not a parameter of FILL_BLK (quick fix: remove it)"]);
    expect(typing("MOVE", true).find((c) => c.label === "MOVE_BLK")).toMatchObject({ insertText: "MOVE_BLK(IN := ${1}, COUNT := ${2}, OUT => ${3})", snippet: true });
  });
});
