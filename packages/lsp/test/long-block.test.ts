// SPDX-License-Identifier: BUSL-1.1
// A block of 20,000 lines: checking, completing in and formatting it take time in proportion to its length, so the
// editor keeps up with typing in it. The budgets are several times what a laptop needs; before the fix a check took
// 4 s and a format 11 s.
import { describe, it, expect } from "vitest";
import { WorkspaceIndex, complete, diagnostics, formatScl } from "@rung/lsp";
import { longBlock } from "./workflows/gen.js";

const LINES = 20_000;
const BUDGET = 1500;
const uri = "file:///w/plc/PLC_1/blocks/Long.scl";

function workspace(): WorkspaceIndex {
  const index = new WorkspaceIndex();
  index.set("file:///w/plc/PLC_1/blocks/Global.db", `DATA_BLOCK "Global"\n{ S7_Optimized_Access := 'TRUE' }\nVERSION : 0.1\nNON_RETAIN\n   VAR\n      go : Bool;\n      speed : Int;\n   END_VAR\n\n\nBEGIN\n\nEND_DATA_BLOCK\n`, 0);
  for (let i = 0; i < 50; i++)
    index.set(`file:///w/plc/PLC_1/blocks/Calc_${i}.scl`, `FUNCTION "Calc_${i}" : Int\n{ S7_Optimized_Access := 'TRUE' }\nVERSION : 0.1\n   VAR_INPUT\n      x : Int;\n   END_VAR\n\nBEGIN\n\t#Calc_${i} := #x * 2;\nEND_FUNCTION\n`, 0);
  index.set(uri, longBlock("Long", LINES), 1);
  return index;
}

const timed = <T>(f: () => T): [T, number] => {
  const t0 = performance.now();
  const r = f();
  return [r, performance.now() - t0];
};

describe("a block of 20,000 lines", () => {
  it("is checked in under 1.5 s", () => {
    const index = workspace();
    const [found, ms] = timed(() => diagnostics(index, uri));
    expect(found).toEqual([]);
    expect(ms, `${Math.round(ms)} ms`).toBeLessThan(BUDGET);
  });

  it("completes a name in its code in under 150 ms", () => {
    const index = workspace();
    const text = index.docs.get(uri)!.text;
    const at = text.indexOf("#v", text.length / 2) + 2;
    complete(index, uri, at); // the global table, once
    const times = Array.from({ length: 5 }, () => timed(() => complete(index, uri, at))[1]).sort((a, b) => a - b);
    expect(complete(index, uri, at).length).toBeGreaterThan(200);
    expect(times[2]!, `${Math.round(times[2]!)} ms`).toBeLessThan(150);
  });

  it("is formatted in under 1.5 s", () => {
    const text = longBlock("Long", LINES);
    const [formatted, ms] = timed(() => formatScl(text));
    expect(formatted).toBeDefined();
    expect(ms, `${Math.round(ms)} ms`).toBeLessThan(BUDGET);
  });
});
