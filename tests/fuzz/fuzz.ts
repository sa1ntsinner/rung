// SPDX-License-Identifier: BUSL-1.1
// Seeded inputs for the fuzz suites: the repository's own sources as a corpus, and mutations of them that an
// editor, a bad copy or a broken disk produce. Every input comes from a seed, so a failure replays exactly.
//
//   RUNG_FUZZ_SEED=n   start seed (default 1)
//   RUNG_SOAK=1        long mode: RUNG_SOAK_ROUNDS rounds (default 200000) instead of the CI few hundred;
//                      run it as RUNG_SOAK=1 pnpm vitest run tests/fuzz --testTimeout=0
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { rng, type Rng } from "../../packages/lsp/test/workflows/gen.js";

export { rng, type Rng };

export const SOAK = process.env.RUNG_SOAK === "1";
export const SEED = Number(process.env.RUNG_FUZZ_SEED ?? 1);
/** How many mutated inputs a property sees: a few hundred in CI, many in the long mode. */
export const rounds = (ci: number) => (SOAK ? Number(process.env.RUNG_SOAK_ROUNDS ?? 200_000) : ci);

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SKIP = /(^|\/)(node_modules|dist|out|bin|obj|target|site|\.git|\.rung)(\/|$)|pnpm-lock|Cargo\.toml$|extension\.toml$/;
const SOURCE = /\.(scl|db|udt|st|awl|s7dcl|tcpou|tcdut|tcgvl|tcio|xml|toml|yaml|yml)$/i;

export interface CorpusFile {
  /** Repository-relative path with forward slashes. */
  path: string;
  text: string;
}

let corpus: CorpusFile[] | undefined;
/** Every PLC source, SimaticML file, test YAML and rung.toml in the repository. */
export function loadCorpus(): CorpusFile[] {
  if (corpus) return corpus;
  const out: CorpusFile[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const rel = relative(ROOT, full).split(sep).join("/");
      if (SKIP.test(rel)) continue;
      if (statSync(full).isDirectory()) walk(full);
      else if (SOURCE.test(name)) out.push({ path: rel, text: readFileSync(full, "utf8") });
    }
  };
  walk(ROOT);
  return (corpus = out);
}

/** Corpus files whose path matches. */
export const corpusOf = (re: RegExp) => loadCorpus().filter((f) => re.test(f.path));

/** Characters that break lexers: NUL, lone surrogates, a BOM, odd line ends, quotes and brackets, non-ASCII. */
const NASTY = ["\0", "\uD800", "\uDC00", "﻿", "\r", "\n", "\r\n", "\t", "'", '"', "#", "%", "$", "{", "}", "(", ")", "[", "]", "(*", "*)", "/*", "*/", "//", ":=", ";", ":", ".", "..", "ä", "€", " ", "￿", "😀", "\\", "&", "<", ">", "16#", "T#", "E", "-"];
const WORDS = ["IF", "THEN", "END_IF", "ELSE", "ELSIF", "CASE", "OF", "END_CASE", "FOR", "TO", "DO", "END_FOR", "WHILE", "END_WHILE", "REPEAT", "UNTIL", "END_REPEAT", "REGION", "END_REGION", "BEGIN", "VAR", "VAR_INPUT", "VAR_TEMP", "END_VAR", "STRUCT", "END_STRUCT", "ARRAY[0..3] OF", "FUNCTION_BLOCK", "END_FUNCTION_BLOCK", "FUNCTION", "END_FUNCTION", "DATA_BLOCK", "END_DATA_BLOCK", "TYPE", "END_TYPE", "METHOD", "PROPERTY", "GET", "END_GET", "CONSTANT", "RETAIN", "AT", "NOT", "AND", "TITLE", "NETWORK", "#x", '"DB".a', "#t(IN := TRUE)", "x : Int;", "VAR_GLOBAL", "PROGRAM", "END_PROGRAM", "INTERFACE", "EXTENDS"];

/** One random mutation of text, the kind that keeps most of it (so the parser gets deep before it breaks). */
export function mutate(r: Rng, text: string, donors: readonly string[] = []): string {
  const at = r.int(text.length + 1);
  const len = 1 + r.int(Math.min(64, text.length + 1));
  switch (r.int(12)) {
    case 0: // truncated, as a half-written file
      return text.slice(0, at);
    case 1: // a character replaced
      return text.slice(0, at) + r.pick(NASTY) + text.slice(at + 1);
    case 2: // a character inserted
      return text.slice(0, at) + r.pick(NASTY) + text.slice(at);
    case 3: // a range deleted
      return text.slice(0, at) + text.slice(at + len);
    case 4: // a range repeated
      return text.slice(0, at + len) + text.slice(at, at + len) + text.slice(at + len);
    case 5: // a keyword or snippet inserted
      return text.slice(0, at) + (r.chance(0.5) ? " " : "\n") + r.pick(WORDS) + " " + text.slice(at);
    case 6: { // a piece of another file spliced in
      const d = donors.length ? r.pick(donors) : text;
      const from = r.int(d.length + 1);
      return text.slice(0, at) + d.slice(from, from + 1 + r.int(400)) + text.slice(at);
    }
    case 7: // line ends of every kind mixed
      return text.replace(/\r?\n/g, () => r.pick(["\n", "\r\n", "\r", "\n\r"]));
    case 8: // a BOM in the middle
      return text.slice(0, at) + "﻿" + text.slice(at);
    case 9: // a random code unit, including lone surrogates and controls
      return text.slice(0, at) + String.fromCharCode(r.int(0x10000)) + text.slice(at);
    case 10: // case flipped in a range: SCL is case-insensitive
      return text.slice(0, at) + flipCase(text.slice(at, at + len)) + text.slice(at + len);
    default: // two lines swapped
    {
      const lines = text.split("\n");
      const a = r.int(lines.length);
      const b = r.int(lines.length);
      [lines[a], lines[b]] = [lines[b]!, lines[a]!];
      return lines.join("\n");
    }
  }
}

const flipCase = (s: string) => [...s].map((c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())).join("");

/** 1 to `most` mutations in a row. */
export function mutateMany(r: Rng, text: string, donors: readonly string[] = [], most = 4): string {
  for (let n = 1 + r.int(most); n > 0; n--) text = mutate(r, text, donors);
  return text;
}

/** Inputs that go deep or long: what a generator, a paste or a hostile file can hold. */
export function extremes(depth = 10_000): { name: string; text: string }[] {
  const fb = (body: string, decls = "") => `FUNCTION_BLOCK "Deep"\n${decls}\nBEGIN\n${body}\nEND_FUNCTION_BLOCK\n`;
  const line = "#x := #x + 1; ".repeat(70_000);
  return [
    { name: "parentheses", text: fb("#x := " + "(".repeat(depth) + "1" + ")".repeat(depth) + ";") },
    { name: "open parentheses", text: fb("#x := " + "(".repeat(depth) + ";") },
    { name: "IF", text: fb("IF TRUE THEN\n".repeat(depth) + "END_IF;\n".repeat(depth)) },
    { name: "unclosed IF", text: fb("IF TRUE THEN\n".repeat(depth)) },
    { name: "CASE", text: fb("CASE #i OF 1:\n".repeat(depth) + "END_CASE;\n".repeat(depth)) },
    { name: "REGION", text: fb("REGION r\n".repeat(depth) + "END_REGION\n".repeat(depth)) },
    { name: "brackets", text: fb("#x := " + "#a[".repeat(depth) + "0" + "]".repeat(depth) + ";") },
    { name: "open brackets", text: fb("#x := " + "#a[".repeat(depth)) },
    { name: "calls", text: fb("#x := " + "f(".repeat(depth) + "1" + ")".repeat(depth) + ";") },
    { name: "members", text: fb("#x := #a" + ".b".repeat(depth) + ";") },
    { name: "STRUCT", text: fb("", "VAR\n" + "s : Struct\n".repeat(depth) + "END_STRUCT;\n".repeat(depth) + "END_VAR") },
    { name: "ARRAY", text: fb("", "VAR\n a : " + "Array[0..1] of ".repeat(depth) + "Int;\nEND_VAR") },
    { name: "REF_TO", text: fb("", "VAR\n a : " + "REF_TO ".repeat(depth) + "Int;\nEND_VAR") },
    { name: "array dimension", text: fb("", "VAR\n a : Array[" + "[".repeat(depth) + "0..1" + "]".repeat(depth) + "] of Int;\nEND_VAR") },
    { name: "IEC comments", text: "PROGRAM P\n" + "(*".repeat(depth) + "*)".repeat(depth) + "\nEND_PROGRAM\n" },
    { name: "unclosed IEC comments", text: "PROGRAM P\n" + "(*".repeat(depth) },
    { name: "pragmas", text: fb("{".repeat(depth)) },
    { name: "a huge line", text: fb(line) },
    { name: "a huge comment", text: fb("// " + "x".repeat(1_000_000)) },
    { name: "a huge string", text: fb("#s := '" + "$'".repeat(400_000) + "';") },
    { name: "a huge name", text: fb("#" + "x".repeat(1_000_000) + " := 1;") },
    { name: "many blocks", text: 'FUNCTION "F" : Void\nBEGIN\nEND_FUNCTION\n'.repeat(depth * 2) },
    { name: "many headers", text: "FUNCTION_BLOCK ".repeat(depth * 5) },
    { name: "many END_", text: fb("END_IF;\n".repeat(depth * 5)) },
    { name: "NUL", text: fb("\0".repeat(depth * 10)) },
    { name: "lone surrogates", text: fb("\uD800#x\uDC00 := '\uD800';".repeat(depth)) },
    { name: "BOMs", text: fb("﻿#x := 1;﻿\r".repeat(depth)) },
    { name: "CR only", text: fb("#x := 1;\r".repeat(depth * 5)) },
    { name: "many declarations with comments", text: fb("", "VAR\n" + Array.from({ length: depth * 3 }, (_, i) => `v${i} : Int; // c${i}`).join("\n") + "\nEND_VAR") },
    { name: "many REGIONs", text: fb("REGION r\n#x := 1;\nEND_REGION\n".repeat(depth * 3)) },
    { name: "many CASE labels", text: fb("CASE #i OF\n" + Array.from({ length: depth * 3 }, (_, i) => `${i % 50}: ;`).join("\n") + "\nEND_CASE;") },
    { name: "many statements", text: fb("#x := 1;\n".repeat(depth * 10)) },
    { name: "many missing semicolons", text: fb("#x := 1\n".repeat(depth * 10)) },
    { name: "many errors", text: fb("§\n".repeat(depth * 10)) },
  ];
}

/** Runs fn and fails with the label when it takes longer than limit ms. */
export function timed<T>(label: string, limit: number, fn: () => T): T {
  const t0 = performance.now();
  const out = fn();
  const ms = performance.now() - t0;
  if (ms > limit) throw new Error(`${label}: took ${Math.round(ms)} ms (limit ${limit} ms)`);
  return out;
}

/** The input of a failure, short enough to read: the whole text when small, else its length and the seed. */
export const describe = (text: string) => (text.length < 400 ? JSON.stringify(text) : `${text.length} characters`);
