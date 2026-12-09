// SPDX-License-Identifier: BUSL-1.1
// rung format on any text: formatting twice changes nothing more than formatting once; the code means what it
// meant (the parse is the same but for positions, white space and the case of keywords); no comment or pragma is
// lost. Text the formatter will not touch it leaves exactly as it was.
import { describe, expect, it } from "vitest";
import { formatSclOrWhy, lex, parse, type ParsedDocument } from "@rung/lsp";
import { SEED, corpusOf, describe as show, mutateMany, rng, rounds } from "./fuzz.js";

const ws = (s: string | undefined) => s?.replace(/\s+/g, " ").trim().toUpperCase();

/** The parse without positions: what the code says, not where. */
export function meaning(doc: ParsedDocument) {
  const vars = (vs: ParsedDocument["blocks"][number]["vars"]): unknown[] =>
    vs.map((v) => [v.name, ws(v.type), v.section, ws(v.init), v.at, v.comment, v.members ? vars(v.members) : null]);
  return {
    blocks: doc.blocks.map((b) => ({
      kind: b.kind,
      name: b.name,
      vars: vars(b.vars),
      regions: b.regions.map((r) => r.name),
      refs: b.refs.map((r) => [r.kind, r.name.toUpperCase(), r.members.map((m) => m.name.toUpperCase()), r.access]),
      returnType: ws(b.returnType),
      dbOf: b.dbOf,
    })),
    diagnostics: doc.diagnostics.map((d) => `${d.severity} ${d.message.replace(/line \d+/g, "line n")}`).sort(),
  };
}

/** Comments and pragmas in order (a // comment without the CR of its line end). */
const notes = (text: string) => lex(text).tokens.filter((t) => t.kind === "comment" || t.kind === "pragma").map((t) => t.text.replace(/\r$/, ""));

export function checkFormat(text: string, label: string) {
  const once = formatSclOrWhy(text);
  if (!("text" in once)) return false;
  const f = once.text;
  const twice = formatSclOrWhy(f);
  expect("text" in twice ? twice.text : twice.reason, `${label}: format(format(x)) == format(x)`).toBe(f);
  expect(notes(f), `${label}: comments and pragmas kept`).toEqual(notes(text));
  expect(meaning(parse(f)), `${label}: the same parse`).toEqual(meaning(parse(text)));
  return true;
}

describe("formatter fuzz", () => {
  const files = corpusOf(/\.scl$/i).map((f) => f.text);

  it("formats every corpus file idempotently and keeps its meaning", () => {
    expect(files.length).toBeGreaterThan(30);
    let formatted = 0;
    for (const [i, text] of files.entries()) if (checkFormat(text, `corpus file ${i}`)) formatted++;
    expect(formatted).toBeGreaterThan(files.length / 2);
  });

  it("formats mutated files idempotently and keeps their meaning", () => {
    let formatted = 0;
    const n = rounds(500);
    for (let k = 0; k < n; k++) {
      const seed = SEED * 1_000_003 + k;
      const r = rng(seed);
      const text = mutateMany(r, files[r.int(files.length)]!, files, 3);
      try {
        if (checkFormat(text, `seed ${seed}`)) formatted++;
      } catch (e) {
        throw new Error(`seed ${seed} (RUNG_FUZZ_SEED=${SEED}, round ${k}), input ${show(text)}: ${(e as Error).message}`);
      }
    }
    // most mutations keep a file the formatter takes: the properties are not vacuous
    expect(formatted).toBeGreaterThan(n / 5);
  });
});
