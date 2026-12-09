// SPDX-License-Identifier: BUSL-1.1
import { describe, it, expect } from "vitest";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { main } from "../src/main.js";

const conveyor = fileURLToPath(new URL("../../../examples/conveyor", import.meta.url));

it("preserves NaN and both infinity signs in test observations for live comparison", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rung-nonfinite-"));
  cpSync(fileURLToPath(new URL("../../../tests/simdiff", import.meta.url)), dir, { recursive: true });
  const path = join(dir, "tests", "ereal.test.yaml");
  writeFileSync(path, readFileSync(path, "utf8").replace("lr: -1.0e-320", "lr: -3.4e39"));
  const out: string[] = [];
  const errors: string[] = [];
  const io = { cwd: dir, stdout: (s: string) => out.push(s), stderr: (s: string) => errors.push(s), env: {} };
  expect(await main(["test", "--filter", "ereal.test.yaml", "--json", "--observe"], io), errors.join("")).toBe(0);
  const [halves, special] = JSON.parse(out.join("")).files[0].cases;
  expect([halves.observed[4].values.lrToR, special.observed[2].values.lrToR, special.observed[0].values.rDiv])
    .toEqual(["Infinity", "-Infinity", "NaN"]);
});
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], { encoding: "utf8", windowsHide: true });
  if (r.error) throw r.error;
  expect(r.status, `git ${args[0]}: ${r.stderr}`).toBe(0);
};

describe("rung test --against", () => {
  it("runs today's scenarios on the code then and now, and names the first value that differs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rung-against-"));
    cpSync(conveyor, dir, { recursive: true });
    git(dir, "init", "-q");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "base");
    const scl = join(dir, "blocks", "FB_Conveyor.scl");
    writeFileSync(scl, readFileSync(scl, "utf8").replace("OR #Fault OR", "OR"));
    const out: string[] = [];
    const io = { cwd: dir, stdout: (s: string) => out.push(s), stderr: (s: string) => out.push(s), env: {} };
    const code = await main(["test", "--against", "HEAD"], io);
    expect(code, out.join("")).toBe(2); // a case that passed then fails now
    const text = out.join("");
    expect(text).toMatch(/^behaviour against HEAD \(5 cases\):/);
    expect(text).toContain("a contactor that does not answer within 2 s is a fault until reset (passed then, failed now)");
    expect(text).toMatch(/step \d+: Motor FALSE → TRUE/);
    expect(text).toMatch(/1 case has differences in observed values, 4 have no differences in the observed values/);
    // the same from the folder's short 8.3 name (a temp folder of a long user name, as on CI runners)
    if (process.platform === "win32") {
      const short = spawnSync("cmd", ["/d", "/c", `for %I in ("${dir}") do @echo %~sI`], { encoding: "utf8", windowsVerbatimArguments: true }).stdout.trim();
      out.length = 0;
      const again = await main(["test", "--against", "HEAD"], { ...io, cwd: short });
      expect(again, `${short}\n${out.join("")}`).toBe(2);
    }
    out.length = 0;
    expect(await main(["test", "--against", "nope-rev"], io)).toBe(1);
    expect(out.join("")).toContain("nope-rev is not a revision of this repository");
    // a block renamed since: the code then still has it under its old name
    git(dir, "checkout", "-q", "--", ".");
    git(dir, "mv", "blocks/FB_Conveyor.scl", "blocks/FB_Belt.scl");
    out.length = 0;
    expect(await main(["test", "--against", "HEAD"], io)).toBe(0);
    expect(out.join("")).toMatch(/no differences in the observed values/);
    expect(out.join("")).toMatch(/Not observed: globals.*arrays.*nesting.*between steps/);
    out.length = 0;
    expect(await main(["test", "--against", "HEAD", "--json"], io)).toBe(0);
    expect(JSON.parse(out.join("")).observation).toMatchObject({ arrayLimit: 32, depthLimit: 2, globals: false, betweenSteps: false });
    writeFileSync(join(dir, "blocks", "FB_Belt.scl"), readFileSync(join(dir, "blocks", "FB_Belt.scl"), "utf8").replace("Stop : Bool;", "Gone : Bool;"));
    out.length = 0;
    expect(await main(["test", "--against", "HEAD"], io)).toBe(2);
    expect(out.join("")).toMatch(/no differences in the observed values/);
    expect(out.join("")).toMatch(/changed test verdict/);
    out.length = 0;
    const plain = mkdtempSync(join(tmpdir(), "rung-nogit-"));
    cpSync(conveyor, plain, { recursive: true });
    expect(await main(["test", "--against", "HEAD"], { ...io, cwd: plain })).toBe(1);
    expect(out.join("")).toContain("is not in a git repository");
  });
});
