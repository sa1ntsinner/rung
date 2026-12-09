// SPDX-License-Identifier: BUSL-1.1
// The editor features on a workspace whose files are being typed in: lint, hover, completion, definition,
// references, rename, semantic tokens, folding, outline, code actions and the rest never throw, at any position of
// any mutated file. A rename of a variable leaves every file parseable and lint says what it said before, but for
// the name.
import { describe, expect, it } from "vitest";
import {
  WorkspaceIndex, codeActions, complete, declarationModel, definition, diagnostics, documentHighlights, foldingRanges, hover,
  incomingCalls, outgoingCalls, outline, prepareCallHierarchy, references, rename, renameTarget, semanticTokens, signatureHelp,
  testModel, testSkeleton, usagesAt, workspaceSymbols, type TextEdit,
} from "@rung/lsp";
import { generateProject } from "../../packages/lsp/test/workflows/gen.js";
import { SEED, corpusOf, describe as show, mutateMany, rng, rounds, timed, type Rng } from "./fuzz.js";

const ROOT = "file:///C:/fuzz/";

/** A generated PLC plus the repository's SCL sources, tag tables and tests, as one workspace. */
function workspace(seed: number): Map<string, string> {
  const files = new Map<string, string>();
  for (const o of generateProject(seed, 6)) files.set(ROOT + o.path, o.text);
  corpusOf(/\.(scl|db|udt|tags\.st|test\.yaml)$/i).forEach((f, i) => {
    const name = f.path.split("/").pop()!;
    files.set(ROOT + (f.path.endsWith(".yaml") ? `tests/${i}_${name}` : `plc/PLC_1/blocks/corpus/${i}_${name}`), f.text);
  });
  return files;
}

function indexOf(files: Map<string, string>): WorkspaceIndex {
  const index = new WorkspaceIndex();
  for (const [uri, text] of files) index.set(uri, text, 0);
  return index;
}

/** Every feature at offset; each must answer without throwing. */
function everyFeature(index: WorkspaceIndex, uri: string, offset: number, r: Rng) {
  hover(index, uri, offset);
  complete(index, uri, offset, r.chance(0.5));
  definition(index, uri, offset);
  references(index, uri, offset, r.chance(0.5));
  signatureHelp(index, uri, offset);
  documentHighlights(index, uri, offset);
  usagesAt(index, uri, offset);
  renameTarget(index, uri, offset);
  rename(index, uri, offset, r.pick(["x", "Renamed", "Ä_1", "IF", "two words", "", '"q"']));
  codeActions(index, uri, offset, offset + r.int(40));
  const item = prepareCallHierarchy(index, uri, offset);
  if (item) {
    incomingCalls(index, item);
    outgoingCalls(index, item);
  }
}

/** The whole-file features. */
function fileFeatures(index: WorkspaceIndex, uri: string) {
  diagnostics(index, uri);
  semanticTokens(index, uri);
  outline(index, uri);
  const doc = index.docs.get(uri)!;
  foldingRanges(doc);
  if (doc.parsed) testSkeleton(declarationModel(uri, 0, doc.text, doc.parsed, 0), { plc: "PLC_1", severalPlcs: true });
  if (uri.endsWith(".yaml")) testModel(doc.text);
}

describe("editor features fuzz", () => {
  it("answer at any position of mutated files", () => {
    const files = workspace(SEED);
    const index = indexOf(files);
    const uris = [...files.keys()];
    const donors = [...files.values()];
    for (let n = 0; n < rounds(150); n++) {
      const seed = SEED * 1_000_003 + n;
      const r = rng(seed);
      const uri = r.pick(uris);
      const text = mutateMany(r, files.get(uri)!, donors, 3);
      try {
        timed(`seed ${seed}`, 2000, () => {
          index.set(uri, text, n);
          fileFeatures(index, uri);
          workspaceSymbols(index, r.pick(["", "mot", "Ü", "_", "\uD800"]));
          const offsets = [0, text.length, text.length + 3, ...Array.from({ length: 25 }, () => r.int(text.length + 1))];
          for (const offset of offsets) everyFeature(index, uri, offset, r);
        });
      } catch (e) {
        throw new Error(`seed ${seed} (RUNG_FUZZ_SEED=${SEED}, round ${n}), ${uri}, input ${show(text)}: ${(e as Error).stack}`);
      } finally {
        index.set(uri, files.get(uri)!, n);
      }
    }
  });

  it("answer at every position of a few files", () => {
    const files = workspace(SEED);
    const index = indexOf(files);
    const r = rng(SEED);
    const uris = [...files.keys()].filter((u) => /\.(scl|db|udt|tags\.st)$/i.test(u));
    for (let n = 0; n < (rounds(3) > 3 ? 40 : 3); n++) {
      const uri = r.pick(uris);
      const text = files.get(uri)!;
      for (let offset = 0; offset <= text.length; offset++) everyFeature(index, uri, offset, r);
    }
  });

  it("rename keeps the workspace parseable and lint the same but for the name", () => {
    const files = workspace(SEED);
    const before = indexOf(files);
    const lint = (index: WorkspaceIndex, from: string, to: string) =>
      [...index.docs.keys()].flatMap((u) => diagnostics(index, u).map((d) => `${u} ${d.code} ${d.severity} ${d.message.replaceAll(from, to)}`)).sort();
    const r = rng(SEED);
    const targets = [...before.docs.values()].filter((d) => /\.(scl|db|udt)$/i.test(d.uri)).flatMap((d) => (d.parsed?.blocks ?? []).flatMap((b) => b.vars.map((v) => ({ uri: d.uri, v }))));
    let renamed = 0;
    for (let n = 0; n < rounds(40); n++) {
      const { uri, v } = r.pick(targets);
      const name = `Renamed_${n}`;
      const edits = rename(before, uri, v.start, name);
      if ("error" in edits) continue;
      const after = new Map(files);
      for (const [u, list] of Map.groupBy(edits, (e: TextEdit) => e.uri)) {
        let text = after.get(u)!;
        for (const e of [...list].sort((a, b) => b.start - a.start)) text = text.slice(0, e.start) + e.newText + text.slice(e.end);
        after.set(u, text);
      }
      const index = indexOf(after);
      const label = `rename of ${v.name} in ${uri} (seed ${SEED}, round ${n})`;
      expect(lint(index, name, v.name), label).toEqual(lint(before, name, v.name));
      renamed++;
    }
    expect(renamed).toBeGreaterThan(rounds(40) / 4);
  });
});
