// SPDX-License-Identifier: BUSL-1.1
// A seeded monkey: random valid and invalid arguments for every tool over stdio. Whatever it sends, the server
// answers within a time limit, keeps running, touches no file outside the workspace, never shows what lies
// outside it, and keeps every answer bounded. RUNG_MONKEY_SEED=<n> replays one run; RUNG_MONKEY_CALLS sets its length.
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { session } from "./stdio-session.js";

const SECRET = "OUTSIDE_TOKEN_7731";
/** The largest answer any tool may give, in characters (rung_diff's own page is 20000). */
const MAX_ANSWER = 64_000;
const CALL_TIMEOUT = 15_000;

function mulberry32(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Every file under dir (but the skipped ones) with its content, to compare before and after. */
function snapshot(dir: string, skip: (rel: string) => boolean): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      const rel = relative(dir, p).replace(/\\/g, "/");
      if (skip(rel)) continue;
      if (e.isDirectory()) walk(p);
      else out.set(rel, `${statSync(p).size}:${readFileSync(p, "utf8")}`);
    }
  };
  walk(dir);
  return out;
}

type Schema = { properties?: Record<string, { type?: string | string[]; enum?: unknown[]; items?: { type?: string } }> };

describe("rung mcp under a monkey", () => {
  const seeds = process.env.RUNG_MONKEY_SEED ? [Number(process.env.RUNG_MONKEY_SEED)] : [1, 2, 3];
  const calls = Number(process.env.RUNG_MONKEY_CALLS ?? 250);

  it.each(seeds)("seed %i: no crash, no hang, nothing outside the workspace, bounded answers", async (seed) => {
    const s = await session();
    try {
      const outside = join(s.base, "ghost.scl");
      writeFileSync(outside, `FUNCTION_BLOCK "Ghost"\nVAR_OUTPUT\n  Q : Bool;\nEND_VAR\nBEGIN\n  #Q := "${SECRET}".x > 1;\nEND_FUNCTION_BLOCK\n`);
      writeFileSync(join(s.base, "secret.txt"), SECRET + "\n");
      // everything beside the workspace: the fake bridge's own file is the "TIA project" and may change
      const skip = (rel: string) => rel === "a/ws" || rel.startsWith("a/ws/") || rel === "fake-objects.json";
      const before = snapshot(s.base, skip);

      const rnd = mulberry32(seed);
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
      const strings = [
        "FB_Conveyor", "Limits", "FC_Setup", "Main", "PLC_1", "Running", "#Running", '"Limits".MaxSpeed', "MaxSpeed",
        "plc/PLC_1/blocks/FB_Conveyor.scl", "plc/PLC_1/blocks/Limits.db", "plc:PLC_1/blocks/FC_Setup", "plc/PLC_1/blocks/", "tests/conveyor.test.yaml#0",
        "../ghost.scl", "../../ghost.scl", "../../secret.txt", outside, join(s.base, "secret.txt"), "..\\..\\ghost.scl", "plc/../../../ghost.scl",
        "plc:PLC_1/blocks/../../evil", "--help", "-rf", "--output=x", "HEAD", "HEAD~1", "", " ", "*", "%", "\u0000", "a".repeat(5000), "Ünïcødé/块", "C:\\Windows\\win.ini", "file:///etc/passwd",
      ];
      const value = (type: string | undefined, prop: { enum?: unknown[]; items?: { type?: string } }): unknown => {
        if (rnd() < 0.1) return pick([null, 42, true, "x", [], {}, -1]); // the wrong type now and then
        if (prop.enum) return rnd() < 0.9 ? pick(prop.enum) : "nope";
        switch (type) {
          case "string": return pick(strings);
          case "integer": case "number": return pick([0, 1, 2, 5, 50, 100, -1, 1e9, 0.5]);
          case "boolean": return rnd() < 0.5;
          case "array": return Array.from({ length: Math.floor(rnd() * 3) + (rnd() < 0.1 ? 120 : 0) }, () => value(prop.items?.type ?? "string", {}));
          default: return pick(strings);
        }
      };
      // rung_check probes the real PC: tools.test covers it with fake probes
      const tools = (await s.client.listTools()).tools.filter((t) => t.name !== "rung_check");
      for (let i = 0; i < calls; i++) {
        const tool = pick(tools);
        const args: Record<string, unknown> = {};
        for (const [name, prop] of Object.entries((tool.inputSchema as Schema).properties ?? {})) if (rnd() < 0.7) args[name] = value(Array.isArray(prop.type) ? prop.type[0] : prop.type, prop);
        if (rnd() < 0.05) args.unexpected = "x";
        const where = `seed ${seed} call ${i}: ${tool.name} ${JSON.stringify(args).slice(0, 300)}`;
        let timer: NodeJS.Timeout | undefined;
        const answer = await Promise.race([
          s.client.callTool({ name: tool.name, arguments: args }).then((r) => ({ r }), (error: Error) => ({ error })),
          new Promise<{ hang: true }>((done) => { timer = setTimeout(() => done({ hang: true }), CALL_TIMEOUT); }),
        ]).finally(() => clearTimeout(timer));
        expect("hang" in answer ? `hang: ${where}` : "", s.stderr()).toBe("");
        // an argument the schema refuses is a protocol answer; nothing else may throw at the client
        if ("error" in answer) {
          expect(answer.error.message, where).toMatch(/Invalid arguments|Input validation error|MCP error -32602/);
          continue;
        }
        const r = (answer as { r: { content: { text?: string }[] } }).r;
        const text = r.content.map((c) => c.text ?? "").join("\n");
        expect(text.length, where).toBeLessThanOrEqual(MAX_ANSWER);
        expect(text.includes(SECRET), where).toBe(false);
      }
      // still serving
      expect((await s.call("rung_rules")).isError).toBe(false);
      expect(snapshot(s.base, skip)).toEqual(before);
    } finally {
      await s.close();
    }
  }, 300_000);
});
