// SPDX-License-Identifier: BUSL-1.1
// Whole workflows through the CLI, as an engineer runs them, on the fake bridge (packages/cli/test/fake-bridge.mjs):
// a generated project with non-ASCII names, folders with spaces, CRLF and LF files, UDTs and multi-instances.
// Each journey asserts what the person sees: exit codes, messages, file contents and what "TIA Portal" holds.
import { describe, it, expect } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../../src/main.js";
import { generateProject, type GenObject } from "../../../lsp/test/workflows/gen.js";

const fakeScript = fileURLToPath(new URL("../fake-bridge.mjs", import.meta.url));

interface Tia {
  project: { name: string; path: string; tiaVersion: string; devices: string[]; isLocalSession: boolean };
  objects: { address: string; content: string; form?: string }[];
}

export function bench(objects: GenObject[], opts: { version?: string; folder?: string } = {}) {
  const base = mkdtempSync(join(tmpdir(), "rung-journey-"));
  const dir = join(base, opts.folder ?? "Anlage Förderband ü");
  mkdirSync(dir, { recursive: true });
  const tiaFile = join(base, "tia.json");
  const v = opts.version ?? "V20";
  const tia: Tia = {
    project: { name: "Line", path: `C:\\fx\\Line\\Line.ap${v.slice(1)}`, tiaVersion: v, devices: ["PLC_1"], isLocalSession: false },
    objects: objects.map((o) => ({ address: o.address, content: o.text, ...(o.kind === "DB" || o.kind === "IDB" ? { form: "db" } : {}) })),
  };
  writeFileSync(tiaFile, JSON.stringify(tia));
  let out = "";
  const run = async (...args: string[]) => {
    out = "";
    const code = await main(args, {
      cwd: dir,
      stdout: (s) => (out += s),
      stderr: (s) => (out += s),
      env: { RUNG_BRIDGE: process.execPath, RUNG_BRIDGE_ARGS: JSON.stringify([fakeScript]), FAKE_OBJECTS: tiaFile },
    });
    return { code, out };
  };
  return {
    base,
    dir,
    run,
    tia: () => JSON.parse(readFileSync(tiaFile, "utf8")) as Tia,
    setTia: (t: Tia) => writeFileSync(tiaFile, JSON.stringify(t)),
    file: (rel: string) => join(dir, ...rel.split("/")),
    read: (rel: string) => readFileSync(join(dir, ...rel.split("/")), "utf8"),
    write: (rel: string, text: string) => writeFileSync(join(dir, ...rel.split("/")), text),
    done: () => rm(base, { recursive: true, force: true, maxRetries: 5 }),
  };
}

// A source with non-ASCII text goes to TIA Portal with a UTF-8 BOM, in CRLF (packages/sync/test/sync.test.ts checks
// the bytes); the files in the workspace keep their own bytes. The journeys compare what TIA Portal holds as text.
const plain = (s: string) => s.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
const tiaText = (t: Tia, address: string) => {
  const content = t.objects.find((o) => o.address === address)?.content;
  return content === undefined ? undefined : plain(content);
};

describe("journey: init, pull, lint, format, edit, sync, rename, test, compare", () => {
  it("keeps the files, TIA Portal and every check in step", { timeout: 120_000 }, async () => {
    const objects = generateProject(42, 10);
    const b = bench(objects);
    try {
      expect((await b.run("init", "--writes")).code).toBe(0);
      const pull = await b.run("pull");
      expect(pull.code, pull.out).toBe(0);
      // every object lands where its address says, with TIA Portal's text in LF
      for (const o of objects) expect(b.read(o.path), o.path).toBe(o.text.replace(/\r\n/g, "\n"));

      const lint = await b.run("lint", "--json");
      const report = JSON.parse(lint.out) as { files: number; errors: number; items: unknown[] };
      expect(report.files).toBe(objects.length + 1); // includes rung.toml
      expect(report.errors, JSON.stringify(report.items, null, 1)).toBe(0);

      // format, then send it: TIA Portal's export of the formatted text comes back unchanged
      expect((await b.run("format")).code).toBe(0);
      const again = await b.run("format");
      expect(again.out).toMatch(/^formatted 0 of/);
      expect((await b.run("format", "--check")).code).toBe(0);
      const formatted = new Map(objects.map((o) => [o.path, b.read(o.path)]));
      const s1 = await b.run("sync");
      expect(s1.code, s1.out).toBe(0);
      expect((await b.run("pull")).code).toBe(0);
      for (const [p, text] of formatted) expect(b.read(p), `${p} after sync and pull`).toBe(text);

      // an edit goes to TIA Portal; a second sync has nothing to do
      const fb = objects.find((o) => o.kind === "FB" && o.path.includes("Ü"))!;
      const edited = b.read(fb.path).replace(/(#count := #count \+ 1;)/, "$1\n\t    #count := #count + 2;");
      expect(edited).not.toBe(b.read(fb.path));
      b.write(fb.path, edited);
      const s2 = await b.run("sync");
      expect(s2.code, s2.out).toBe(0);
      expect(tiaText(b.tia(), fb.address)).toBe(edited);
      const s3 = await b.run("sync", "--preview", "--json");
      expect(s3.code, s3.out).toBe(0);

      // a change in TIA Portal reaches the file
      const t = b.tia();
      const calc = objects.find((o) => o.kind === "FC")!;
      const fromTia = tiaText(t, calc.address)!.replace("#x * 2", "#x * 3");
      t.objects.find((o) => o.address === calc.address)!.content = fromTia;
      b.setTia(t);
      const s4 = await b.run("sync");
      expect(s4.code, s4.out).toBe(0);
      expect(b.read(calc.path)).toBe(fromTia);

      // rename a multi-instance FB used in another FB, its instance DB and Main: everything follows
      const inner = objects.find((o) => o.kind === "FB" && objects.some((x) => x.kind === "FB" && x.text.includes(`inner : "${o.name}"`)))!;
      const r = await b.run("rename", inner.path, "Antrieb_Neu");
      expect(r.code, r.out).toBe(0);
      expect(existsSync(b.file(inner.path))).toBe(false);
      const renamed = inner.path.replace(`${inner.name}.scl`, "Antrieb_Neu.scl");
      expect(b.read(renamed)).toContain('FUNCTION_BLOCK "Antrieb_Neu"');
      const user = objects.find((x) => x.kind === "FB" && x.text.includes(`inner : "${inner.name}"`))!;
      expect(b.read(user.path)).toContain('inner : "Antrieb_Neu"');
      expect(b.read(objects.find((o) => o.name === `${inner.name}_DB`)!.path)).toContain('"Antrieb_Neu"');
      const lint2 = JSON.parse((await b.run("lint", "--json")).out) as { errors: number; items: unknown[] };
      expect(lint2.errors, JSON.stringify(lint2.items)).toBe(0);
      const st = await b.run("status");
      expect(st.out, st.out).not.toMatch(/conflict|modified|pending/i);

      // a unit test of a generated FB on the simulator
      const calls = objects.find((o) => o.kind === "FB" && !o.text.includes("inner :"))!;
      mkdirSync(b.file("tests"), { recursive: true });
      b.write(`tests/${calls.name}.test.yaml`, `block: ${calls.name}\ncases:\n  - name: läuft nur mit bereitem Zustand\n    steps:\n      - set: { start: true, state.ready: true }\n      - cycle: 1\n      - expect: { running: true }\n      - set: { state.ready: false }\n      - cycle: 1\n      - expect: { running: false }\n`);
      const test = await b.run("test", "--json");
      expect(test.code, test.out).toBe(0);

      // compare: the fake PLC differs in the first object, named by its file
      const connection = await b.run("connect", "--use", "Ethernet");
      expect(connection.code, connection.out).toBe(0);
      const cmp = await b.run("compare");
      expect(cmp.code, cmp.out).toBe(2);
      expect(cmp.out).toContain(objects[0]!.path);
    } finally {
      await b.done();
    }
  });
});

describe("journey: the same project in CRLF and in LF", () => {
  it("lint, test and format say the same; format keeps each file's line ends", { timeout: 60_000 }, async () => {
    const objects = generateProject(9, 6);
    const b = bench(objects);
    try {
      await b.run("init", "--writes");
      await b.run("pull");
      const fb = objects.find((o) => o.kind === "FB" && !o.text.includes("inner :"))!;
      mkdirSync(b.file("tests"), { recursive: true });
      b.write(`tests/${fb.name}.test.yaml`, `block: ${fb.name}\ncases:\n  - name: zählt über 100\n    steps:\n      - set: { speed: 120 }\n      - cycle: 3\n      - expect: { count: 3 }\n`);
      // a broken line in another block, so lint has something to say
      const other = objects.find((o) => o.kind === "FC" && o.name !== `Calc_${fb.name.split("_").pop()}`)!;
      b.write(other.path, b.read(other.path).replace("#x * 2", "#nope * 2"));
      const run = async () => {
        const lint = JSON.parse((await b.run("lint", "--json")).out) as { items: unknown[] };
        const tj = (await b.run("test", "--json")).out;
        const test = JSON.parse(tj) as { files: { cases: { name: string; passed: boolean; failures: unknown[] }[] }[] };
        const fmt = (await b.run("format", "--check")).out;
        return { lint: lint.items, test: test.files.map((f) => f.cases.map((c) => [c.name, c.passed, c.failures])), fmt };
      };
      const lf = await run();
      for (const o of objects) b.write(o.path, b.read(o.path).replace(/\n/g, "\r\n"));
      b.write(`tests/${fb.name}.test.yaml`, b.read(`tests/${fb.name}.test.yaml`).replace(/\n/g, "\r\n"));
      const crlf = await run();
      expect(crlf).toEqual(lf);
      expect(lf.test).toEqual([[["zählt über 100", true, []]]]);
      await b.run("format");
      for (const o of objects.filter((x) => x.path.endsWith(".scl"))) expect(b.read(o.path), o.path).not.toMatch(/[^\r]\n/);
    } finally {
      await b.done();
    }
  });
});

// ~75 s, nearly all in the fake bridge rewriting its JSON on every call during pull: RUNG_SOAK=1 runs it
describe.skipIf(process.env.RUNG_SOAK !== "1")("journey: a project of 2,000+ objects", () => {
  it("pull, lint, format --check and a sync with nothing to do", { timeout: 300_000 }, async () => {
    const objects = generateProject(5, 650);
    const b = bench(objects);
    try {
      await b.run("init", "--writes");
      const time = async (...args: string[]) => {
        const t0 = Date.now();
        const r = await b.run(...args);
        return { ...r, ms: Date.now() - t0 };
      };
      const pull = await time("pull");
      expect(pull.code, pull.out).toBe(0);
      for (const o of objects) expect(existsSync(b.file(o.path)), o.path).toBe(true);
      const lint = await time("lint", "--json");
      expect((JSON.parse(lint.out) as { files: number; errors: number }).errors).toBe(0);
      const sync = await time("sync");
      expect(sync.code, sync.out).toBe(0);
      expect(sync.out).toMatch(/imported\s+0|nothing|agree|unchanged/);
      // the generator does not write TIA Portal's layout: format all, then the check finds nothing
      const fmt = await time("format");
      expect(fmt.code, fmt.out.slice(-300)).toBe(0);
      const check = await b.run("format", "--check");
      expect(check.code, check.out.slice(-300)).toBe(0);
      // generous bounds: a fake bridge, but a hang or a quadratic pass shows
      expect(lint.ms, "lint").toBeLessThan(30_000);
      expect(fmt.ms, "format").toBeLessThan(30_000);
      expect(sync.ms, "a sync with nothing to do").toBeLessThan(60_000);
    } finally {
      await b.done();
    }
  });
});

describe("journey: both sides edit one block", () => {
  it("sync stops at the conflict, resolve --ours sends the file's version", { timeout: 60_000 }, async () => {
    const objects = generateProject(7, 3);
    const b = bench(objects);
    try {
      await b.run("init", "--writes");
      await b.run("pull");
      const fb = objects.find((o) => o.kind === "FB")!;
      const ours = b.read(fb.path).replace("#count + 1", "#count + 10");
      b.write(fb.path, ours);
      const t = b.tia();
      t.objects.find((o) => o.address === fb.address)!.content = fb.text.replace("#count + 1", "#count + 20");
      b.setTia(t);
      const s = await b.run("sync");
      expect(s.out).toMatch(/conflicts\s+1/);
      expect(b.read(fb.path)).toBe(ours); // the person's text is never overwritten
      const r = await b.run("resolve", b.file(fb.path), "--ours");
      expect(r.code, r.out).toBe(0);
      const s2 = await b.run("sync");
      expect(s2.code, s2.out).toBe(0);
      expect(tiaText(b.tia(), fb.address)).toBe(ours);
    } finally {
      await b.done();
    }
  });
});

// Git for Windows, with every core busy (the full suite), now and then reports a file or folder that is there as
// missing: "open(...): No such file or directory", "unable to create temporary file", "not a git repository" right
// after git init. It happens without rung too (plain files written by Node, then git init and git add, in any folder,
// ASCII names or not, with or without core.fscache), and never when the machine is idle or when Node does the same
// reads and writes itself. The commands used here (init, add, commit, checkout, status) can simply run again, so
// such a run is repeated, at most twice; any other failure fails the test.
const GIT_SAW_NOTHING = /No such file or directory|not a git repository|reading the configuration files/;
const git = (cwd: string, ...args: string[]) => {
  for (let attempt = 1; ; attempt++) {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8" });
    if (r.status === 0) return r.stdout;
    if (attempt === 3 || !GIT_SAW_NOTHING.test(r.stderr)) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  }
};
const until = async (what: string, cond: () => boolean, ms = 20_000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};

describe("journey: a committed source with umlauts, no BOM", () => {
  it("stays as committed through rung sync and rung watch: git status stays clean", { timeout: 120_000 }, async () => {
    const objects = generateProject(11, 6);
    const b = bench(objects);
    let stop: (() => void) | undefined;
    let log = "";
    try {
      expect((await b.run("init", "--writes")).code).toBe(0);
      expect((await b.run("pull")).code).toBe(0);
      git(b.dir, "init", "-q", "-b", "main");
      git(b.dir, "add", "-A");
      git(b.dir, "commit", "-qm", "pulled");
      const fb = objects.find((o) => o.kind === "FB" && /[^\x00-\x7f]/.test(o.text))!;
      const edited = b.read(fb.path).replace(/^\uFEFF/, "").replace("#count + 1", "#count + 1; // Zähler für Förderung");
      b.write(fb.path, edited);
      git(b.dir, "commit", "-qam", "umlauts");
      const s = await b.run("sync");
      expect(s.code, s.out).toBe(0);
      expect(tiaText(b.tia(), fb.address)).toBe(edited);
      expect(b.read(fb.path)).toBe(edited);
      expect(git(b.dir, "status", "--porcelain"), "after rung sync").toBe("");

      const watching = main(["watch"], {
        cwd: b.dir,
        stdout: (x) => (log += x),
        stderr: (x) => (log += x),
        env: { RUNG_BRIDGE: process.execPath, RUNG_BRIDGE_ARGS: JSON.stringify([fakeScript]), FAKE_OBJECTS: join(b.base, "tia.json") },
        stopSignal: new Promise<void>((r) => (stop = r)),
      });
      await until("the watch to connect", () => /connected to TIA Portal|agree/.test(log));
      const again = edited.replace("Förderung", "Förderband");
      b.write(fb.path, again);
      git(b.dir, "commit", "-qam", "more umlauts");
      await until("TIA Portal to take the edit", () => tiaText(b.tia(), fb.address) === again);
      await new Promise((r) => setTimeout(r, 3000)); // a few more passes
      expect(b.read(fb.path)).toBe(again);
      expect(git(b.dir, "status", "--porcelain"), `after rung watch\n${log}`).toBe("");
      stop();
      expect(await watching).toBe(0);
    } finally {
      stop?.();
      await b.done();
    }
  });
});

describe("journey: rung watch while git switches branches", () => {
  it("sends the branch's edits, then the switch back; nothing is lost or brought back", { timeout: 120_000 }, async () => {
    const objects = generateProject(11, 6);
    const b = bench(objects);
    let stop!: () => void;
    let log = "";
    try {
      await b.run("init", "--writes");
      await b.run("pull");
      git(b.dir, "init", "-q", "-b", "main");
      git(b.dir, "add", "-A");
      git(b.dir, "commit", "-qm", "pulled");
      const watching = main(["watch"], {
        cwd: b.dir,
        stdout: (s) => (log += s),
        stderr: (s) => (log += s),
        env: { RUNG_BRIDGE: process.execPath, RUNG_BRIDGE_ARGS: JSON.stringify([fakeScript]), FAKE_OBJECTS: join(b.base, "tia.json") },
        stopSignal: new Promise<void>((r) => (stop = r)),
      });
      await until("the watch to connect", () => /connected to TIA Portal|agree/.test(log));
      git(b.dir, "checkout", "-qb", "feature");
      const fbs = objects.filter((o) => o.kind === "FB").slice(0, 3);
      for (const fb of fbs) b.write(fb.path, b.read(fb.path).replace("#count + 1", "#count + 5"));
      const added = "plc/PLC_1/blocks/10 Drives/Neu_Ä.scl";
      const addedText = 'FUNCTION "Neu_Ä" : Void\nVERSION : 0.1\nBEGIN\n\t"Global".go := TRUE;\nEND_FUNCTION\n';
      b.write(added, addedText);
      git(b.dir, "add", "-A");
      git(b.dir, "commit", "-qm", "feature");
      await until("TIA Portal to take the branch", () => fbs.every((fb) => tiaText(b.tia(), fb.address)?.includes("#count + 5")) && tiaText(b.tia(), "plc:PLC_1/blocks/10 Drives/Neu_Ä") === addedText);
      git(b.dir, "checkout", "-q", "main");
      await until("TIA Portal to take the switch back", () => fbs.every((fb) => tiaText(b.tia(), fb.address)?.includes("#count + 1;")), 30_000);
      await new Promise((r) => setTimeout(r, 3000)); // a few more passes
      // the file git removed stays removed (its object waits for rung confirm-delete), the others match TIA Portal
      expect(existsSync(b.file(added)), log).toBe(false);
      for (const o of objects) expect(b.read(o.path), o.path).toBe(tiaText(b.tia(), o.address));
      expect(git(b.dir, "status", "--porcelain", "--", "plc"), log).toBe("");
      stop();
      expect(await watching).toBe(0);
      const st = await b.run("status");
      expect(st.out).toMatch(/delete/i);
    } finally {
      stop?.();
      await b.done();
    }
  });
});

describe("journey: TIA Portal versions", () => {
  for (const v of ["V18", "V19", "V20", "V21"])
    it(`${v}: init, pull and lint`, { timeout: 60_000 }, async () => {
      const objects = generateProject(3, 4);
      const b = bench(objects, { version: v });
      try {
        const init = await b.run("init", "--writes");
        expect(init.code, init.out).toBe(0);
        expect(init.out).toContain(`(${v},`);
        expect((await b.run("pull")).code).toBe(0);
        for (const o of objects) expect(existsSync(b.file(o.path)), o.path).toBe(true);
        const lint = JSON.parse((await b.run("lint", "--json")).out) as { errors: number };
        expect(lint.errors).toBe(0);
      } finally {
        await b.done();
      }
    });

  it("V17: a clear refusal, nothing written", { timeout: 60_000 }, async () => {
    const b = bench(generateProject(3, 2), { version: "V17" });
    try {
      const init = await b.run("init", "--writes");
      expect(init.code).not.toBe(0);
      expect(init.out).toMatch(/V17/);
      expect(init.out).toMatch(/V18/);
      expect(existsSync(b.file("rung.toml"))).toBe(false);
    } finally {
      await b.done();
    }
  });
});
