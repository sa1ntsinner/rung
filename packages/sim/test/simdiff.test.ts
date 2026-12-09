// SPDX-License-Identifier: BUSL-1.1
// Differential testing against PLCSIM Advanced V21, replayed offline: tests/simdiff holds generated programs
// (tools/prove/gen.mjs) and hand-picked edge cases with what the CPU gave for each step (tools/prove/prove.mjs
// --record). The simulator must give the same, so CI needs no TIA Portal. Rules as prove.mjs: booleans, integers and
// texts exact, reals to 1e-5 relative, times to one cycle.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, beforeAll } from "vitest";
import { WorkspaceIndex } from "@rung/lsp";
import { runTestFile } from "../src/index.js";

const dir = fileURLToPath(new URL("../../../tests/simdiff", import.meta.url));
const names = readdirSync(join(dir, "tests"))
  .filter((f) => f.endsWith(".test.yaml"))
  .map((f) => f.replace(/\.test\.yaml$/, ""))
  .sort();

const ms = (text: string): number => {
  const t = text.trim().replace(/^(T|TIME|LT|LTIME)#/i, "").replace(/_/g, "");
  let total = 0;
  for (const m of t.matchAll(/(\d+(?:\.\d+)?)\s*(ms|d|h|m|s)/gi)) total += Number(m[1]) * { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 }[m[2]!.toLowerCase() as "ms"]!;
  return t.startsWith("-") ? -total : total;
};

/** Whether rung's value and the CPU's differ (a time is milliseconds on the CPU, an infinity or NaN a text). */
function differs(rung: unknown, plc: unknown, cycle: number): boolean {
  if (typeof rung === "string" && /^L?T(IME)?#/i.test(rung) && typeof plc === "number") return Math.abs(ms(rung) - plc) > cycle;
  if (typeof plc === "string" && /^(-?Infinity|NaN)$/.test(plc)) return !Object.is(rung, Number(plc));
  if (typeof rung === "number" && typeof plc === "number") return Math.abs(rung - plc) > 1e-5 * Math.abs(rung);
  return rung !== plc;
}

// In elit the wide product is used before assignment, so the simulator cannot narrow it to the destination type.
const refused: Record<string, RegExp> = { elit: /cannot be held exactly/ };

describe("rung simulate against recorded PLCSIM Advanced V21 runs", () => {
  const index = new WorkspaceIndex();
  beforeAll(async () => {
    await index.load(dir);
  });

  it.each(names)("%s behaves as the CPU did", async (name) => {
    const recorded = JSON.parse(readFileSync(join(dir, "plcsim", `${name}.json`), "utf8")) as {
      cycle: string;
      cases: { name: string; steps: { step: number; values: Record<string, unknown> }[] }[];
    };
    const cycle = ms(recorded.cycle);
    const r = await runTestFile(index, `${name}.test.yaml`, readFileSync(join(dir, "tests", `${name}.test.yaml`), "utf8"), undefined, { observe: true });
    expect(r.error).toBeUndefined();
    if (refused[name]) {
      for (const c of r.cases) expect(c.error).toMatch(refused[name]!);
      return;
    }
    if (name === "sd53") {
      // The recording has no values for this case. (2^31 - 1)^2 wraps to 1 in the DInt output.
      expect(r.cases.map((c) => c.name)).toEqual(recorded.cases.map((c) => c.name));
      for (const c of r.cases) {
        expect(c.error).toBeUndefined();
        expect(c.observed?.length).toBeGreaterThan(0);
        for (const step of c.observed!) expect(step.values.out4).toBe(1);
      }
      return;
    }
    const diffs: string[] = [];
    let compared = 0;
    for (const c of recorded.cases) {
      const ran = r.cases.find((x) => x.name === c.name);
      if (ran?.error) diffs.push(`${c.name}: ${ran.error}`);
      for (const s of c.steps) {
        const got = ran?.observed?.find((o) => o.step === s.step)?.values ?? {};
        for (const [k, v] of Object.entries(s.values)) {
          if (!(k in got)) continue;
          compared++;
          if (differs(got[k], v, cycle)) diffs.push(`${c.name}, step ${s.step}: ${k} rung ${String(got[k])}, PLCSIM ${String(v)}`);
        }
      }
    }
    expect(diffs).toEqual([]);
    expect(compared).toBeGreaterThan(0);
  });
});
