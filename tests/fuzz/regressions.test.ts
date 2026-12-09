// SPDX-License-Identifier: BUSL-1.1
// What the fuzz suites found, each reduced to the smallest input that showed it. The timed ones are a megabyte or
// less and took from 5 s to minutes before their fix; each now takes a fraction of the 2 s it is allowed.
import { describe, expect, it } from "vitest";
import { WorkspaceIndex, codeActions, declarationModel, diagnostics, formatSclOrWhy, parse, testSkeleton } from "@rung/lsp";
import { WorkspaceError, parseConfig, toYaml } from "@rung/core";
import { runTestFile } from "@rung/sim";
import { timed } from "./fuzz.js";

const fb = (body: string, decls = "") => `FUNCTION_BLOCK "F"\n${decls}\nBEGIN\n${body}\nEND_FUNCTION_BLOCK\n`;
const lint = (text: string, file = "F.scl") => {
  const index = new WorkspaceIndex();
  const uri = `file:///C:/fuzz/plc/PLC_1/blocks/${file}`;
  index.set(uri, text, 0);
  return diagnostics(index, uri);
};

describe("fuzz regressions", () => {
  it("reports array indexes nested 10,000 deep instead of overflowing the stack", () => {
    const doc = parse(fb("#x := " + "#a[".repeat(10_000) + "0" + "]".repeat(10_000) + ";"));
    expect(doc.diagnostics.map((d) => d.message)).toContain("Array indexes nest deeper than 256 levels");
    expect(doc.blocks[0]!.refs.length).toBe(10_001);
  });

  it("lints half a megabyte of assignments in time (the type check looked for each one's next token from the start)", () => {
    const text = fb("#x := #y; ".repeat(50_000), "VAR\n x : Int;\n y : Int;\nEND_VAR");
    expect(timed("lint", 2000, () => lint(text))).toEqual([]);
  });

  it("parses many declarations with comments in time (each looked for its comment from the first)", () => {
    const decls = Array.from({ length: 40_000 }, (_, i) => `v${i} : Int; // c${i}`).join("\n");
    const doc = timed("parse", 2000, () => parse(fb("", `VAR\n${decls}\nEND_VAR`)));
    expect(doc.blocks[0]!.vars[39_999]!.comment).toBe("c39999");
  });

  it("parses many REGIONs in time (each token was checked against every region name)", () => {
    const doc = timed("parse", 2000, () => parse(fb("REGION r\n#x := 1;\nEND_REGION\n".repeat(30_000))));
    expect(doc.blocks[0]!.regions).toHaveLength(30_000);
    expect(doc.blocks[0]!.regions[29_999]!.end).toBeGreaterThan(doc.blocks[0]!.regions[29_999]!.start + 6);
  });

  it("parses a long line of IEC headers in time (each looked back to the start of the line)", () => {
    timed("parse", 2000, () => parse("FUNCTION_BLOCK ".repeat(50_000), { dialect: "iec" }));
  });

  it("lints a file of 20,000 blocks in time (each check walked every block's tokens, each diagnostic every block)", () => {
    const text = 'FUNCTION "F" : Void\nBEGIN\nEND_FUNCTION\n'.repeat(20_000);
    expect(timed("lint", 2000, () => lint(text))).toHaveLength(39_999);
  });

  it("lints half a megabyte of reads of a temporary in time (each read looked for its token from the start)", () => {
    const fc = (body: string, decls: string) => `FUNCTION "F" : Void\n${decls}\nBEGIN\n${body}\nEND_FUNCTION\n`;
    const text = fc("#x := #t; ".repeat(50_000), "VAR_TEMP\n t : Int;\n x : Int;\nEND_VAR");
    expect(timed("lint", 2000, () => lint(text)).map((d) => d.code)).toEqual(["TEMP_READ_BEFORE_WRITE"]);
  });

  it("lints 40,000 unused temporaries in time (each looked through every name of the block)", () => {
    const temps = Array.from({ length: 40_000 }, (_, i) => ` t${i} : Int;`).join("\n");
    const text = `FUNCTION "F" : Void\nVAR_TEMP\n${temps}\nEND_VAR\nBEGIN\nEND_FUNCTION\n`;
    expect(timed("lint", 2000, () => lint(text))).toHaveLength(40_000);
  });

  it("lints 5,000 ignored findings in time (each finding counted the lines of the file for each rung-ignore)", () => {
    const temps = Array.from({ length: 5_000 }, (_, i) => ` t${i} : Int; // rung-ignore`).join("\n");
    const text = `FUNCTION "F" : Void\nVAR_TEMP\n${temps}\nEND_VAR\nBEGIN\nEND_FUNCTION\n`;
    expect(timed("lint", 2000, () => lint(text))).toEqual([]);
  });

  it("offers no new instance DB file for a block whose name holds a lone surrogate (no file can have that name)", () => {
    const index = new WorkspaceIndex();
    index.set("file:///C:/fuzz/plc/PLC_1/blocks/M.scl", 'FUNCTION_BLOCK "M\uDC00"\nBEGIN\nEND_FUNCTION_BLOCK\n', 0);
    const uri = "file:///C:/fuzz/plc/PLC_1/blocks/Main.scl";
    const text = 'FUNCTION_BLOCK "Main"\nBEGIN\n\t"M\uDC00"();\nEND_FUNCTION_BLOCK\n';
    index.set(uri, text, 0);
    const at = text.indexOf('\t"') + 1;
    const fixes = codeActions(index, uri, at, at + 2);
    expect(fixes.some((f) => f.create)).toBe(false);
    expect(fixes.map((f) => f.code)).toContain("NO_INSTANCE");
  });

  it("writes the first test of a block whose name holds a lone surrogate", () => {
    const text = 'FUNCTION_BLOCK "M\uDC00"\nBEGIN\nEND_FUNCTION_BLOCK\n';
    const model = declarationModel("file:///C:/fuzz/plc/PLC_1/blocks/M.scl", 0, text, parse(text));
    expect(testSkeleton(model, { severalPlcs: false }).path).toBe("tests/M\uFFFD.test.yaml");
  });

  it("leaves an ELSIF without THEN as it is instead of running the next lines into a REGION's name", () => {
    const text = fb("REGION Fault\n\tIF #a THEN\n\t\t#b := 1;\n\tELSIF #c FALSE;\n\tEND_IF;\nEND_REGION\nREGION Run\n\tIF #a THEN\n\t\t#b := 2;\n\tEND_IF;\nEND_REGION");
    expect(formatSclOrWhy(text)).toEqual({ reason: "ELSIF without THEN" });
  });

  it("leaves a ']' without its '[' as it is instead of running the next lines into one", () => {
    const text = fb("IF #a THEN\n\t#M]tor := TRUE;\nEND_IF;\nIF #b THEN\n\t#c := 1;\nEND_IF;");
    expect(formatSclOrWhy(text)).toEqual({ reason: "a ']' without its '[' on line 5" });
  });

  it("leaves a '[' without its ']' as it is instead of running the next lines into one", () => {
    const text = fb("IF #a THEN\n\t#c := 1;\nEND_IF[;\nIF #b THEN\n\t#c := 1;\nEND_IF;");
    expect(formatSclOrWhy(text)).toEqual({ reason: "a '[' without its ']' on line 6" });
  });

  it("reports a missing ';' before an IF on the same line instead of formatting it into code that does not parse", () => {
    const text = fb("#t(IN := TRUE) IF #a THEN\n\t#c := 1;\nEND_IF;");
    expect(parse(text).diagnostics.map((d) => d.message)).toEqual(["Missing ';'"]);
    expect(formatSclOrWhy(text)).toEqual({ reason: "a syntax error on line 4: Missing ';'" });
  });

  it("writes the first test of a block without a name yet", () => {
    const text = "FUNCTION_BLOCK ";
    const model = declarationModel("file:///C:/fuzz/plc/PLC_1/blocks/M.scl", 0, text, parse(text));
    expect(testSkeleton(model, { severalPlcs: false }).path).toBe("tests/Block.test.yaml");
  });

  it("names the line of a YAML alias without its anchor in a test file", async () => {
    const r = await runTestFile(new WorkspaceIndex(), "t.test.yaml", "block: F\ncases:\n  - name: a\n    steps:\n      - set: { x: *)alse }\n");
    expect([r.error, r.errorLine]).toEqual(["invalid YAML: *)alse names no anchor (&)alse) before it; write a value in quotes if that * is part of it", 5]);
  });

  it("reports a table where rung.toml wants a value instead of throwing a TypeError", () => {
    const head = 'format = 1\n[project]\npath = "p.ap20"\ntiaVersion = "V20"\n';
    expect(() => parseConfig('format.rsion = "V20"\n')).toThrow(new WorkspaceError("CONFIG_INVALID", 'rung.toml: unsupported format {"rsion":"V20"}', { line: 1 }));
    expect(() => parseConfig(head + "[sync]\npollMs.x = 1\n")).toThrow(new WorkspaceError("CONFIG_INVALID", "rung.toml: sync.pollMs must be >= 250", { line: 6 }));
    expect(() => parseConfig(head + "[bridge]\nargs = [{ a = 1 }]\n")).toThrow(new WorkspaceError("CONFIG_INVALID", "rung.toml: bridge.args must be a list of strings", { line: 6 }));
  });

  it("ends a statement without its ';' at the END_REGION after it, not at the next ';'", () => {
    const text = fb("REGION A\n\tIF #a THEN\n\t    #b := 1;\n\tEND_IF;\nEND_REGION\n\nREGION B\n\t#b := 2;\nEND_REGION");
    expect(formatSclOrWhy(text)).toEqual({ text: fb("\tREGION A\n\t    IF #a THEN\n\t        #b := 1;\n\t    END_IF;\n\t    \n\tEND_REGION\n\t\n\tREGION B\n\t    #b := 2;\n\tEND_REGION") });
  });

  it("leaves code with a syntax error as it is instead of running its statements into one line", () => {
    const text = fb("IF #j = 0 THEN*)\n\tCONTINUE;\nEND_IF;\n#s := 1;");
    expect(formatSclOrWhy(text)).toEqual({ reason: "a syntax error on line 4: Unbalanced ')'" });
  });

  it("writes a list inside a list as YAML, not as an empty list", () => {
    expect(toYaml({ root: [[1, "a"], [], {}, [[2]]] })).toBe("root:\n  -\n    - 1\n    - a\n  - []\n  - {}\n  -\n    -\n      - 2\n");
  });

  it("quotes a YAML key that starts or ends with a space", () => {
    expect(toYaml({ "true ": 1, " x": 2 })).toBe('"true ": 1\n" x": 2\n');
  });

  it("names the line of an unclosed statement, not its offset", () => {
    const doc = parse(fb("IF #a THEN\n  #b := 1;\nEND_FOR;"));
    expect(doc.diagnostics.map((d) => d.message)).toContain("Expected END_IF (for IF on line 4) but found END_FOR");
  });
});
