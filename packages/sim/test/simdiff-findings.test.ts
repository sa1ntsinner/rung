// SPDX-License-Identifier: BUSL-1.1
// What differential testing against PLCSIM Advanced V21 found (tools/prove/gen.mjs, tests/simdiff): each value
// here is what the S7-1500 runtime gave.
import { describe, it, expect } from "vitest";
import { WorkspaceIndex } from "@rung/lsp";
import { runTestFile } from "../src/index.js";

const fb = (decl: string, body: string) => `FUNCTION_BLOCK "FB_T"\n${decl}\nBEGIN\n${body}\nEND_FUNCTION_BLOCK\n`;
async function run(decl: string, body: string, set: string, extra: Record<string, string> = {}) {
  const idx = new WorkspaceIndex();
  idx.set("file:///w/plc/P/blocks/FB_T.scl", fb(decl, body), 0);
  for (const [name, text] of Object.entries(extra)) idx.set(`file:///w/plc/P/blocks/${name}.scl`, text, 0);
  const r = await runTestFile(idx, "t.yaml", `block: FB_T\ncases:\n  - name: one\n    steps:\n      - set: ${set}\n        cycle: 1\n`, undefined, { observe: true });
  return { error: r.error ?? r.cases[0]?.error, values: r.cases[0]?.observed?.[0]?.values };
}

describe("found by differential testing against PLCSIM Advanced V21", () => {
  it("integer arithmetic wraps in the operands' type at every step, not only when stored", async () => {
    const decl = "VAR_INPUT\n  us : USInt;\n  us2 : USInt;\n  ui : UInt;\n  si : SInt;\n  ud : UDInt;\nEND_VAR\nVAR_OUTPUT\n  m : USInt;\n  gt : Bool;\n  q : SInt;\n  p : UDInt;\n  h : Int;\nEND_VAR";
    const body = "  #m := MAX(IN1 := (#us + 255), IN2 := #us2);\n  #gt := (#ui + 8) > 65535;\n  #q := (#si * #si) / 2;\n  #p := #ud * #ud;\n  #h := USINT_TO_INT(#us + #us);";
    const r = await run(decl, body, "{ us: 254, us2: 254, ui: 65535, si: 62, ud: 4294967295 }");
    expect(r.error).toBeUndefined();
    // 254 + 255 is 253 in a USInt; 65535 + 8 is 7 in a UInt; 62 * 62 = 3844 is 4 in a SInt; the UDInt product is 1
    expect(r.values).toEqual({ m: 254, gt: false, q: 2, p: 1, h: 252 });
  });

  it("arithmetic of untyped literals is not cut to Int: it is wrapped only where it is stored", async () => {
    const decl = "VAR_INPUT\n  g : Bool;\nEND_VAR\nVAR_OUTPUT\n  l2 : LInt;\n  d2 : DInt;\n  b1 : Bool;\n  l4 : LInt;\n  d5 : DInt;\nEND_VAR";
    const body = "  #l2 := 100000 * 100000;\n  #d2 := 200 * 200;\n  #b1 := (30000 + 30000) > 0;\n  #l4 := SEL(G := #g, IN0 := 100000, IN1 := 3) * 100000;\n  #d5 := SEL(G := #g, IN0 := 2147483647, IN1 := 3) * 3;";
    const r = await run(decl, body, "{ g: false }");
    expect(r.error).toBeUndefined();
    expect(r.values).toEqual({ l2: 10000000000, d2: 40000, b1: true, l4: 10000000000, d5: 2147483645 });
  });

  it("a negative untyped literal takes the other operands' integer type as a positive one does", async () => {
    const r = await run("VAR_INPUT\n  d : DInt;\nEND_VAR\nVAR_OUTPUT\n  m : DInt;\nEND_VAR", "  #m := #d * MAX(IN1 := #d, IN2 := (-2147483647));", "{ d: 2147483647 }");
    expect(r.error).toBeUndefined();
    expect(r.values).toEqual({ m: 1 });
  });

  it("ABS of the most negative integer wraps back to it", async () => {
    const r = await run("VAR_INPUT\n  i : Int;\n  s : SInt;\nEND_VAR\nVAR_OUTPUT\n  m : Int;\n  a : SInt;\nEND_VAR", "  #m := MIN(IN1 := 0, IN2 := ABS(#i));\n  #a := ABS(#s);", "{ i: -32768, s: -128 }");
    expect(r.error).toBeUndefined();
    expect(r.values).toEqual({ m: -32768, a: -128 });
  });

  it("MIN, MAX, LIMIT and SEL keep their inputs' integer type, so a product of them wraps too", async () => {
    const decl = "VAR_INPUT\n  ud : UDInt;\n  g : Bool;\nEND_VAR\nVAR_OUTPUT\n  p : UDInt;\n  s : UDInt;\n  l : UDInt;\nEND_VAR";
    const body = "  #p := MAX(IN1 := #ud, IN2 := 1) * #ud;\n  #s := SEL(G := #g, IN0 := #ud, IN1 := #ud) * #ud;\n  #l := LIMIT(MN := 1, IN := #ud, MX := #ud) * #ud;";
    const r = await run(decl, body, "{ ud: 4294967295, g: true }");
    expect(r.error).toBeUndefined();
    expect(r.values).toEqual({ p: 1, s: 1, l: 1 });
  });

  it("a REAL division past the range and LN(0) give NaN, a subnormal counts as 0", async () => {
    const decl = "VAR_INPUT\n  r : Real;\n  r2 : Real;\n  lr : LReal;\nEND_VAR\nVAR_OUTPUT\n  q : Real;\n  big : Bool;\n  nan : Bool;\n  ln : Real;\n  s : LReal;\n  over : Bool;\nEND_VAR";
    const body = "  #q := #r / #r2;\n  #big := #q > 3.0E38;\n  #nan := #q <> #q;\n  #ln := LN(#r2);\n  #s := SIN(#lr);\n  #over := LREAL_TO_REAL(#lr) > 3.0E38;";
    const r = await run(decl, body, "{ r: 0.5, r2: 0.0, lr: 1.0e-310 }");
    expect(r.error).toBeUndefined();
    // PLCSIM: 0.5 / 0.0 and 3.0E38 / 1.0E-38 are NaN, not +Inf; LN(0.0) is NaN; SIN(1.0E-310) is 0
    expect(r.values).toMatchObject({ q: NaN, big: false, nan: true, ln: NaN, s: 0 });
    const o = await run(decl, body, "{ r: 3.0e38, r2: 1.0e-38, lr: 3.4e39 }");
    // LREAL_TO_REAL past the range stays +Inf
    expect(o.values).toMatchObject({ q: NaN, big: false, nan: true, over: true });
  });

  it("a FOR counter must be an integer: TIA Portal V21 does not compile a REAL one", async () => {
    const r = await run("VAR_OUTPUT\n  x : Real;\n  n : Int;\nEND_VAR", "  FOR #x := 0.0 TO 1.0 BY 0.1 DO\n    #n := #n + 1;\n  END_FOR;", "{}");
    expect(r.error).toMatch(/Invalid data type in the FOR instruction/);
  });

  it("a REAL input past 2^53 is a real, not an integer that lost digits", async () => {
    const r = await run("VAR_INPUT\n  r : Real;\n  lr : LReal;\nEND_VAR\nVAR_OUTPUT\n  big : Bool;\nEND_VAR", "  #big := #r > 1.0E37 AND #lr > 1.0E19;", "{ r: 3.0e38, lr: 1.0e20 }");
    expect(r.error).toBeUndefined();
    expect(r.values).toEqual({ big: true });
  });

  it("a text that is no number converts to 0", async () => {
    const r = await run("VAR_INPUT\n  s : String;\nEND_VAR\nVAR_OUTPUT\n  i : Int;\n  d : DInt;\nEND_VAR", "  #i := STRING_TO_INT(#s);\n  #d := STRING_TO_DINT(#s);", '{ s: "Grüße" }');
    expect(r.error).toBeUndefined();
    expect(r.values).toEqual({ i: 0, d: 0 });
  });

  it("an FB reads its own ENO, TRUE unless the block cleared it", async () => {
    const r = await run("VAR_OUTPUT\n  before : Bool;\n  after : Bool;\nEND_VAR", "  #before := ENO;\n  ENO := FALSE;\n  #after := ENO;", "{}");
    expect(r.error).toBeUndefined();
    expect(r.values).toEqual({ before: true, after: false });
  });

  it("string positions at and past the ends give what the CPU gives", async () => {
    const decl = "VAR_INPUT\n  ws : WString[20];\n  p : Int;\nEND_VAR\nVAR_OUTPUT\n  rep : WString[24];\n  del : WString[20];\n  ins : WString[24];\n  mid : WString[10];\nEND_VAR";
    const body = "  #rep := REPLACE(IN1 := #ws, IN2 := WSTRING#'Ä', L := 1, P := #p);\n  #del := DELETE(IN := #ws, L := 2, P := #p);\n  #ins := INSERT(IN1 := #ws, IN2 := WSTRING#'Ö', P := #p);\n  #mid := MID(IN := #ws, L := 2, P := #p);";
    expect((await run(decl, body, '{ ws: "abc", p: 3 }')).values).toEqual({ rep: "abÄ", del: "ab", ins: "abcÖ", mid: "c" });
    expect((await run(decl, body, '{ ws: "abc", p: 4 }')).values).toEqual({ rep: "abcÄ", del: "abc", ins: "abcÖ", mid: "" });
    expect((await run(decl, body, '{ ws: "Preis 5€", p: 0 }')).values).toEqual({ rep: "", del: "", ins: "ÖPreis 5€", mid: "" });
    expect((await run(decl, body, '{ ws: "日本", p: -1 }')).values).toEqual({ rep: "", del: "", ins: "", mid: "" });
  });

  it("WSTRING_TO_STRING keeps the low byte of each character", async () => {
    const r = await run("VAR_INPUT\n  ws : WString;\nEND_VAR\nVAR_OUTPUT\n  s : String;\nEND_VAR", "  #s := WSTRING_TO_STRING(#ws);", '{ ws: "Preis 5€ 日本 äß" }');
    expect(r.error).toBeUndefined();
    expect(r.values).toEqual({ s: "Preis 5¬ å, äß" });
  });
});
