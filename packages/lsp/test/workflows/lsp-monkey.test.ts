// SPDX-License-Identifier: BUSL-1.1
// Monkey test of the language server: seeded random sequences of what people do in an editor (edit, save, undo,
// format, rename, open and close, files created, deleted and moved outside, a branch switch) on a generated
// workspace, with rung watch running. After every step: the server answers, every file's published diagnostics
// are what rung lint says about the same text, format is idempotent and agrees with rung format, and no file was
// lost or changed behind the editor's back. A failing run prints its seed and a reduced replay.
//
//   RUNG_MONKEY_SEEDS=1,2,3   seeds to run (default: a fixed few, fast enough for CI)
//   RUNG_SOAK=1               many seeds and long runs (RUNG_SOAK_SEEDS, RUNG_SOAK_STEPS)
import { describe, it, expect } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { formatSclOrWhy } from "@rung/lsp";
import { generateProject, rng, writeWorkspace, type Rng } from "./gen.js";
import { Editor, cliLint, expectedDiagnostics, sameDiags, uriKey } from "./lsp-harness.js";
import { pathToFileURL } from "node:url";

const SOAK = process.env.RUNG_SOAK === "1";
const SEEDS = (process.env.RUNG_MONKEY_SEEDS ?? (SOAK ? Array.from({ length: Number(process.env.RUNG_SOAK_SEEDS ?? 40) }, (_, i) => i + 100).join(",") : "1,2,3"))
  .split(",")
  .map(Number);
const STEPS = Number(process.env.RUNG_SOAK_STEPS ?? (SOAK ? 150 : 30));

type Mutation =
  | { op: "insertLine"; at: number; line: string }
  | { op: "deleteLine"; at: number }
  | { op: "replace"; from: string; to: string; nth: number }
  | { op: "garbage"; at: number; text: string };

export type Action =
  | { a: "open"; file: string }
  | { a: "edit"; file: string; m: Mutation }
  | { a: "save"; file: string }
  | { a: "undo"; file: string }
  | { a: "close"; file: string }
  | { a: "external"; file: string; m: Mutation }
  | { a: "create"; file: string; text: string }
  | { a: "delete"; file: string }
  | { a: "move"; file: string; to: string }
  | { a: "format"; file: string }
  | { a: "rename"; file: string; from: string; to: string }
  | { a: "branch"; changes: { file: string; m?: Mutation; remove?: boolean }[] }
  | { a: "saveAll" };

const STATEMENTS = ["#count := #count + 1;", "#undeclared := TRUE;", '"Global".go := FALSE;', "#running := NOT #start;", '"Nope_DB"(start := TRUE);', "#state.value := 3;", "#state.missing := 1;", 'IF #start THEN\n\t#count := 0;\nEND_IF;'];
const DECLS = ["      extra : Int;", "      speed : Int;", '      other : "T_Missing";', "      t : TON;", "      flag : Bool := TRUE;"];

function mutate(text: string, m: Mutation): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const i = Math.min(lines.length - 1, Math.floor(m.op === "replace" ? 0 : m.at * lines.length));
  switch (m.op) {
    case "insertLine":
      lines.splice(i, 0, ...m.line.split("\n"));
      return lines.join(eol);
    case "deleteLine":
      lines.splice(i, 1);
      return lines.join(eol);
    case "garbage": {
      const at = Math.floor(m.at * text.length);
      return text.slice(0, at) + m.text + text.slice(at);
    }
    case "replace": {
      let n = 0;
      let idx = -1;
      for (let k = text.indexOf(m.from); k >= 0; k = text.indexOf(m.from, k + 1)) if (n++ === m.nth) idx = k;
      return idx < 0 ? text : text.slice(0, idx) + m.to + text.slice(idx + m.from.length);
    }
  }
}

function randomMutation(r: Rng, text: string): Mutation {
  const k = r.int(10);
  if (k < 3) return { op: "insertLine", at: r.next(), line: "\t" + r.pick(STATEMENTS) };
  if (k < 5) return { op: "insertLine", at: r.next(), line: r.pick(DECLS) };
  if (k < 7) return { op: "deleteLine", at: r.next() };
  if (k < 9) {
    const names = [...new Set(text.match(/"[^"\r\n]+"/g) ?? [])];
    const from = names.length ? r.pick(names) : '"Global"';
    return { op: "replace", from, to: r.chance(0.5) ? '"Renamed_' + r.int(5) + '"' : from.toUpperCase(), nth: 0 };
  }
  return { op: "garbage", at: r.next(), text: r.pick(["(", "END_IF;", "'", "/*", ":=", "ä", " "]) };
}

class World {
  disk = new Map<string, string>();
  constructor(readonly root: string) {}
  scan(): Map<string, string> {
    const out = new Map<string, string>();
    const walk = (dir: string, rel: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(join(dir, e.name), r);
        else out.set(r, readFileSync(join(dir, e.name), "utf8"));
      }
    };
    walk(join(this.root, "plc"), "plc");
    return out;
  }
  write(rel: string, text: string) {
    mkdirSync(dirname(join(this.root, rel)), { recursive: true });
    writeFileSync(join(this.root, rel), text);
    this.disk.set(rel, text);
  }
  remove(rel: string) {
    unlinkSync(join(this.root, rel)); // not rmSync: Node 24.11 leaves files with non-ASCII paths in place on Windows
    this.disk.delete(rel);
  }
}

/** Picks the next action from the current state. */
function nextAction(r: Rng, ed: Editor, w: World): Action {
  const files = [...w.disk.keys()];
  const open = [...ed.buffers.keys()];
  const closed = files.filter((f) => !ed.buffers.has(f));
  const k = r.int(100);
  if (k < 12 || !open.length) return { a: "open", file: r.pick(files.filter((f) => /\.(scl|db|udt)$/.test(f))) };
  const f = r.pick(open);
  if (k < 40) return { a: "edit", file: f, m: randomMutation(r, ed.buffers.get(f)!.text) };
  if (k < 50) return { a: "save", file: f };
  if (k < 55) return { a: "undo", file: f };
  if (k < 60) return { a: "close", file: f };
  if (k < 66) {
    const g = r.chance(0.7) && closed.length ? r.pick(closed) : f;
    return { a: "external", file: g, m: randomMutation(r, w.disk.get(g) ?? "") };
  }
  if (k < 70) {
    const n = `New_${r.int(1000)}`;
    const folder = r.pick(["", "10 Drives/", "Новая папка/", "a b/"]);
    return { a: "create", file: `plc/PLC_1/blocks/${folder}${n}.scl`, text: `FUNCTION_BLOCK "${n}"\nVERSION : 0.1\n   VAR_INPUT\n      start : Bool;\n   END_VAR\n\nBEGIN\n\t"${r.pick(files.filter((x) => x.endsWith(".scl"))).split("/").pop()!.replace(/\.scl$/, "")}_DB"(start := #start);\nEND_FUNCTION_BLOCK\n` };
  }
  if (k < 74 && closed.length) return { a: "delete", file: r.pick(closed) };
  if (k < 78 && closed.length) {
    const g = r.pick(closed);
    return { a: "move", file: g, to: g.replace(/\/([^/]+)$/, `/${r.pick(["moved", "Ordner mit Leerzeichen", "ü"])}/$1`) };
  }
  if (k < 86 && f.endsWith(".scl")) return { a: "format", file: f };
  if (k < 92) return { a: "rename", file: f, from: r.pick(["count", "speed", "start", "running", "state"]), to: r.pick(["total", "Drehzahl", "läuft", "count2"]) };
  if (k < 95) {
    const changes = files.filter(() => r.chance(0.2)).map((file) => (r.chance(0.15) ? { file, remove: true } : { file, m: randomMutation(r, w.disk.get(file)!) }));
    return { a: "branch", changes };
  }
  return { a: "saveAll" };
}

async function apply(act: Action, ed: Editor, w: World, problems: string[]): Promise<boolean> {
  const has = (f: string) => w.disk.has(f);
  switch (act.a) {
    case "open":
      if (!has(act.file)) return false;
      await ed.openDoc(act.file);
      return true;
    case "edit": {
      const b = ed.buffers.get(act.file);
      if (!b) return false;
      await ed.change(act.file, mutate(b.text, act.m));
      return true;
    }
    case "save": {
      const b = ed.buffers.get(act.file);
      if (!b) return false;
      w.write(act.file, b.text);
      return true;
    }
    case "undo": {
      const b = ed.buffers.get(act.file);
      if (!b?.undo.length) return false;
      await ed.change(act.file, b.undo.pop()!, false);
      return true;
    }
    case "close":
      if (!ed.buffers.has(act.file)) return false;
      await ed.closeDoc(act.file);
      return true;
    case "external": {
      if (!has(act.file)) return false;
      const before = w.disk.get(act.file)!;
      const b = ed.buffers.get(act.file);
      const clean = b && b.text === before;
      w.write(act.file, mutate(before, act.m));
      // VS Code reloads a file changed on disk when its buffer has no unsaved edits
      if (clean) await ed.change(act.file, w.disk.get(act.file)!, false);
      return true;
    }
    case "create":
      if (has(act.file)) return false;
      w.write(act.file, act.text);
      return true;
    case "delete":
      if (!has(act.file) || ed.buffers.has(act.file)) return false;
      w.remove(act.file);
      return true;
    case "move":
      if (!has(act.file) || ed.buffers.has(act.file) || has(act.to)) return false;
      mkdirSync(dirname(join(w.root, act.to)), { recursive: true });
      renameSync(join(w.root, act.file), join(w.root, act.to));
      w.disk.set(act.to, w.disk.get(act.file)!);
      w.disk.delete(act.file);
      return true;
    case "format": {
      const b = ed.buffers.get(act.file);
      if (!b) return false;
      const once = await ed.format(act.file);
      if (once === undefined) return true;
      const cli = formatSclOrWhy(b.text);
      if (!("text" in cli) || cli.text !== once) problems.push(`format: the editor and rung format disagree on ${act.file}`);
      await ed.change(act.file, once);
      const twice = await ed.format(act.file);
      if (twice !== undefined) problems.push(`format is not idempotent on ${act.file}`);
      return true;
    }
    case "rename": {
      const b = ed.buffers.get(act.file);
      if (!b) return false;
      const at = b.text.search(new RegExp(`#${act.from}\\b`));
      if (at < 0) return false;
      const before = b.text.slice(0, at + 1).split(/\r?\n/);
      const res = await ed.renameAt(act.file, before.length - 1, before.at(-1)!.length, act.to);
      if (typeof res === "string") return true; // refused, with a message
      for (const [uri, edits] of Object.entries(res)) {
        const rel = ed.rel(uri);
        if (!w.disk.has(rel) && !ed.buffers.has(rel)) {
          problems.push(`rename edits a file that is not there: ${rel}`);
          continue;
        }
        const buf = ed.buffers.get(rel) ?? (await ed.openDoc(rel));
        const lines = buf.text.split(/(?<=\n)/);
        const off = (p: { line: number; character: number }) => lines.slice(0, p.line).join("").length + p.character;
        let text = buf.text;
        for (const e of [...edits].sort((x, y) => off(y.range.start) - off(x.range.start))) text = text.slice(0, off(e.range.start)) + e.newText + text.slice(off(e.range.end));
        await ed.change(rel, text);
      }
      return true;
    }
    case "branch": {
      let any = false;
      for (const c of act.changes) {
        if (!has(c.file)) continue;
        any = true;
        const b = ed.buffers.get(c.file);
        const clean = b && b.text === w.disk.get(c.file);
        if (c.remove) {
          w.remove(c.file);
          if (b) await ed.closeDoc(c.file); // VS Code closes a clean editor of a file git removed
        } else {
          w.write(c.file, mutate(w.disk.get(c.file)!, c.m!));
          if (clean) await ed.change(c.file, w.disk.get(c.file)!, false);
        }
      }
      return any;
    }
    case "saveAll":
      for (const [f, b] of ed.buffers) if (w.disk.get(f) !== b.text) w.write(f, b.text);
      return true;
  }
}

async function check(ed: Editor, w: World, problems: string[], cli: boolean): Promise<void> {
  if (!(await ed.alive())) problems.push("the language server does not answer");
  const want = await expectedDiagnostics(w.root, new Map([...ed.buffers.values()].map((b) => [b.uri, b])));
  for (const [key, got] of ed.published) {
    const exp = want.get(key);
    if (!exp) {
      if (got.length) problems.push(`stale diagnostics on a file that is gone: ${key.split("/").pop()} (${got.map((d) => d.message).join("; ")})`);
      continue;
    }
    if (!sameDiags(got, exp)) problems.push(`${decodeURIComponent(key.split("/").slice(-1)[0]!)}: editor shows [${got.map((d) => `${d.line} ${d.message}`).join("; ")}], rung lint [${exp.map((d) => `${d.line} ${d.message}`).join("; ")}]`);
  }
  for (const [key, exp] of want) if (exp.length && !ed.published.has(key)) problems.push(`never published: ${decodeURIComponent(key.split("/").pop()!)} has ${exp.length} diagnostics`);
  const disk = w.scan();
  for (const [f, t] of w.disk) if (disk.get(f) !== t) problems.push(`file ${disk.has(f) ? "changed" : "lost"} behind the editor: ${f}`);
  for (const f of disk.keys()) if (!w.disk.has(f)) problems.push(`file appeared: ${f}`);
  if (cli && ![...ed.buffers.values()].some((b) => w.disk.get(ed.rel(b.uri)) !== b.text)) {
    const lint = await cliLint(w.root);
    for (const [key, exp] of want) {
      const rel = ed.rel(key);
      if (!sameDiags(lint.get(rel), exp)) problems.push(`rung lint and the editor's checks disagree on ${rel}`);
    }
  }
}

export async function runMonkey(seed: number, steps: number, replay?: Action[]): Promise<{ problems: string[]; actions: Action[]; step: number }> {
  const root = mkdtempSync(join(tmpdir(), `rung monkey ü ${seed} `));
  const w = new World(root);
  const objects = generateProject(seed, 12);
  writeWorkspace(root, objects);
  for (const o of objects) w.disk.set(o.path, o.text);
  const r = rng(seed * 7919 + 1);
  const ed = await Editor.open(root);
  const actions: Action[] = [];
  const problems: string[] = [];
  let step = 0;
  try {
    await check(ed, w, problems, true);
    for (; step < (replay ? replay.length : steps) && !problems.length; step++) {
      const act = replay ? replay[step]! : nextAction(r, ed, w);
      const applied = await apply(act, ed, w, problems);
      if (!applied) continue;
      actions.push(act);
      await ed.settle();
      await check(ed, w, problems, step % 8 === 7);
    }
  } finally {
    await ed.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
  return { problems, actions, step };
}

/** Drops actions one at a time while the run still fails: the replay printed for a failure. */
async function reduce(seed: number, actions: Action[]): Promise<Action[]> {
  let cur = actions;
  for (let i = cur.length - 1; i >= 0; i--) {
    const trial = cur.filter((_, k) => k !== i);
    if ((await runMonkey(seed, 0, trial)).problems.length) cur = trial;
  }
  return cur;
}

const show = (a: Action) => JSON.stringify(a);

describe("language server monkey", () => {
  for (const seed of SEEDS)
    it(`seed ${seed}: ${STEPS} random editor actions keep the editor and rung lint in agreement`, { timeout: STEPS * 4000 + 900_000 }, async () => {
      const heap0 = process.memoryUsage().heapUsed;
      const run = await runMonkey(seed, STEPS);
      if (run.problems.length) {
        const min = await reduce(seed, run.actions);
        const again = await runMonkey(seed, 0, min);
        expect.fail(`seed ${seed} failed at step ${run.step}:\n  ${run.problems.join("\n  ")}\nreplay (${min.length} actions; runMonkey(${seed}, 0, replay)):\n  ${min.map(show).join("\n  ")}\nreplay gives:\n  ${again.problems.join("\n  ")}`);
      }
      if (SOAK) {
        global.gc?.();
        const grown = (process.memoryUsage().heapUsed - heap0) / 1e6;
        expect(grown, `heap grew by ${grown.toFixed(0)} MB`).toBeLessThan(300);
      }
    });
});

