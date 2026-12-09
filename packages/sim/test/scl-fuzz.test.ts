// SPDX-License-Identifier: BUSL-1.1
import { expect, it } from "vitest";
import { formatScl, lex, parse, WorkspaceIndex } from "@rung/lsp";
import { parseBody, SclSyntaxError } from "../src/ast.js";
import { Simulator } from "../src/runtime.js";

function random(seed: number) {
  return () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed >>> 0;
  };
}

const source = (body: string, declarations = "") => `FUNCTION_BLOCK "Fuzz"\n${declarations}\nBEGIN\n${body}\nEND_FUNCTION_BLOCK\n`;
const tokens = (text: string) => lex(text).tokens.map((t) => [
  t.kind,
  t.kind === "ident" ? t.upper : t.kind === "comment" && t.text.startsWith("//") ? t.text.replace(/\r$/, "") : t.text,
]);
const comparable = (body: ReturnType<typeof parseBody>) => JSON.stringify(body, (key, value) => (key === "at" || key === "start" ? undefined : value));

it("parses mutations and preserves the tokens and fixed point of formatted SCL", () => {
  const next = random(0x5c1500);
  const bodies = [
    "#i := -5; #r := REAL#1.25e-3 + #r; // units",
    "IF #b THEN #i := #i + 1; ELSE #i := 0; END_IF;",
    "CASE #i OF 0, 1: #b := TRUE; 5..8: ; ELSE #b := FALSE; END_CASE;",
    "#t(IN := #b, PT := T#1s_250ms); #text := 'don$'t';",
    "REGION testing numbers\nREPEAT #i := #i - 1; UNTIL #i = 0 END_REPEAT;\nEND_REGION",
    "#i := 1; (* one\ntwo *) #i := 2; // tail",
    "#i += 2; #i *= 3;",
  ];
  const separators = ["", " ", "\t", "\n", "(* mutation *)", "// mutation\n", ":", "(", "'", "?"];
  for (let n = 0; n < 1600; n++) {
    let body = bodies[n % bodies.length]!;
    if (n >= 800) {
      body = `IF #b THEN\n${body}\nELSE\n${bodies[next() % bodies.length]!}\nEND_IF;`;
    }
    if (n >= bodies.length) {
      const start = next() % (body.length + 1);
      body = body.slice(0, start) + separators[next() % separators.length]! + body.slice(start + next() % 5);
    }
    const text = n % 2 ? source(body).replaceAll("\n", "\r\n") : source(body);
    const label = `seed 0x5c1500, case ${n}: ${JSON.stringify(body)}`;
    expect(() => parse(text), label).not.toThrow();
    let statements: ReturnType<typeof parseBody> | undefined;
    try {
      statements = parseBody(body);
    } catch (error) {
      expect(error, label).toBeInstanceOf(SclSyntaxError);
    }
    const formatted = formatScl(text);
    if (n < bodies.length) expect(formatted, label).toBeDefined();
    if (formatted === undefined) continue;
    expect(tokens(formatted), label).toEqual(tokens(text));
    expect(formatScl(formatted), label).toBe(formatted);
    if (statements) {
      const start = formatted.indexOf("\n", formatted.indexOf("\nBEGIN") + 1) + 1;
      const end = formatted.lastIndexOf("\nEND_FUNCTION_BLOCK") + 1;
      expect(comparable(parseBody(formatted, start, end)), label).toBe(comparable(statements));
    }
  }
});

it("keeps the meaning of compound assignments", () => {
  const body = "#i+=2; #i *= 3;";
  const formatted = formatScl(source(body));
  expect(formatted).toBeDefined();
  const formattedBody = formatted!.split("\n").slice(3, -2).join("\n");
  expect(comparable(parseBody(formattedBody))).toBe(comparable(parseBody(body)));
});

it("reports lexer errors in a malformed body", () => {
  expect(() => parseBody("#s := 'unfinished")).toThrow(SclSyntaxError);
});

it("reports excessive expression nesting without a native stack error", () => {
  const deep = 12_000;
  const body = "#x := " + "(".repeat(deep) + "0" + ")".repeat(deep) + ";";
  expect(() => parseBody(body)).toThrow(SclSyntaxError);
});

it("reports excessive declaration nesting without a native stack error", () => {
  const deep = 12_000;
  const decl = "VAR\n" + "v : Struct\n".repeat(deep) + "END_STRUCT;\n".repeat(deep) + "END_VAR";
  expect(parse(source("", decl)).diagnostics).not.toHaveLength(0);
});

it("matches fixed-width and floating-point results on generated boundary operands", () => {
  const next = random(0x1500);
  const index = new WorkspaceIndex();
  index.set("file:///fixture/plc/PLC_1/blocks/Fuzz.scl", source(
    "#Product := #A * #B;\n#Narrow := DINT_TO_INT(#A);\n#Single := (#R + #S) - #R;\n#Double := (#L + #M) - #L;\n#Ms := TIME_TO_DINT(DINT_TO_TIME(#A));\n#Ns := LTIME_TO_DINT(DINT_TO_LTIME(#A));\n#Prefix := CONCAT(IN1 := #Text, IN2 := 'XYZ');\n#WidePrefix := CONCAT(IN1 := #WideText, IN2 := WSTRING#'雪山');",
    `VAR_INPUT
A : DInt;
B : DInt;
R : Real;
S : Real;
L : LReal;
M : LReal;
Text : String[8];
WideText : WString[8];
END_VAR
VAR_OUTPUT
Product : DInt;
Narrow : Int;
Single : Real;
Double : LReal;
Ms : DInt;
Ns : DInt;
Prefix : String[5];
WidePrefix : WString[5];
END_VAR`,
  ), 0);
  const simulator = new Simulator(index);
  const instance = simulator.newInstance("Fuzz");
  for (let n = 0; n < 160; n++) {
    const a = next() | 0;
    const b = next() | 0;
    const r = 2 ** (23 + next() % 5);
    const s = 1 + next() % 7;
    const l = 2 ** (51 + next() % 5);
    const m = 1 + next() % 7;
    const text = "Ab$cdef".slice(0, next() % 8);
    const wide = "Ab€dé海ß".slice(0, next() % 8);
    simulator.callBlock(instance, { A: a, B: b, R: r, S: s, L: l, M: m, Text: text, WideText: wide });
    expect.soft(instance.mem, `seed 0x1500, case ${n}`).toMatchObject({
      PRODUCT: Number(BigInt.asIntN(32, BigInt(a) * BigInt(b))),
      NARROW: Number(BigInt.asIntN(16, BigInt(a))),
      SINGLE: Math.fround(Math.fround(r + s) - r),
      DOUBLE: (l + m) - l,
      MS: a,
      NS: a,
      PREFIX: (text + "XYZ").slice(0, 5),
      WIDEPREFIX: (wide + "雪山").slice(0, 5),
    });
  }
});
