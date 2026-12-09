// SPDX-License-Identifier: BUSL-1.1
// The parser and the linter take any text: truncated, flipped, nested 10,000 deep, a megabyte on one line, NUL,
// lone surrogates, every kind of line end, BOMs in the middle. They never throw, hang or overflow the stack;
// what is wrong comes out as diagnostics, and no input under 1 MB takes more than 2 s.
import { describe, expect, it } from "vitest";
import { WorkspaceIndex, diagnostics, lex, parse } from "@rung/lsp";
import { SEED, SOAK, corpusOf, describe as show, extremes, mutateMany, rng, rounds, timed } from "./fuzz.js";

const LIMIT = 2000;
const SOURCES = /\.(scl|db|udt|st|awl|s7dcl|tcpou|tcdut|tcgvl)$/i;
const EXTENSIONS = [".scl", ".db", ".udt", ".awl", ".st", ".tags.st", ".TcPOU", ".xml"];
/** The extreme inputs are large: CI lints them as SCL and IEC only, the long mode as every kind of file. */
const EXTREME_EXTENSIONS = SOAK ? EXTENSIONS : [".scl", ".st"];

/** Parses and lints text as each kind of file; returns the diagnostics of the .scl reading. */
function check(text: string, label: string, extensions = EXTENSIONS) {
  timed(`${label}: lex`, LIMIT, () => lex(text));
  timed(`${label}: lex IEC`, LIMIT, () => lex(text, { nestedComments: true }));
  const doc = timed(`${label}: parse`, LIMIT, () => parse(text));
  timed(`${label}: parse IEC`, LIMIT, () => parse(text, { dialect: "iec", unitName: "Fuzz" }));
  timed(`${label}: parse STL`, LIMIT, () => parse(text, { dialect: "stl" }));
  for (const ext of extensions) {
    const index = new WorkspaceIndex();
    const uri = `file:///C:/fuzz/plc/PLC_1/blocks/Fuzz${ext}`;
    timed(`${label}: lint as ${ext}`, LIMIT, () => {
      index.set(uri, text, 0);
      diagnostics(index, uri);
    });
  }
  return doc;
}

describe("parser fuzz", () => {
  it.each(extremes())("reports what is wrong in $name, quickly", ({ name, text }) => {
    const doc = check(text, name, EXTREME_EXTENSIONS);
    expect(doc.diagnostics.length + doc.blocks.length, name).toBeGreaterThan(0);
  });

  it("never throws on mutated corpus files", () => {
    const files = corpusOf(SOURCES).map((f) => f.text);
    expect(files.length).toBeGreaterThan(50);
    for (let n = 0; n < rounds(400); n++) {
      const seed = SEED * 1_000_003 + n;
      const local = rng(seed);
      const text = mutateMany(local, files[local.int(files.length)]!, files);
      try {
        check(text, `seed ${seed}`);
      } catch (e) {
        throw new Error(`seed ${seed} (RUNG_FUZZ_SEED=${SEED}, round ${n}), input ${show(text)}: ${(e as Error).stack}`);
      }
    }
  });
});
