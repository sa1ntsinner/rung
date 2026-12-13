// SPDX-License-Identifier: BUSL-1.1
// Generate a dedicated fixture with New-FixtureProject.ps1 -Runnable -StartValues.
import { expect, it } from "vitest";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { loadConfig } from "@rung/core";
import type { BridgeClient } from "@rung/bridge-client";
import { bridgeFor } from "../../packages/cli/src/common.js";
import { main } from "../../packages/cli/src/main.js";

// with RUNG_E2E=1 it runs with the other live suites, on the default fixture path
const project = process.env.RUNG_START_VALUES_PROJECT
  ?? (process.env.RUNG_E2E === "1" ? join(homedir(), "rung-fixtures", "RungStartValues", "RungStartValues.ap20") : undefined);

const execFileAsync = promisify(execFile);

function workspace() {
  expect(existsSync(join(dirname(project!), ".rung-fixture")), "Use a generated rung fixture").toBe(true);
  const cwd = mkdtempSync(join(tmpdir(), "rung-start-values-"));
  const output: string[] = [];
  const io = { cwd, env: process.env, stdout: (s: string) => output.push(s), stderr: (s: string) => output.push(s) };
  const run = (args: string[], env?: NodeJS.ProcessEnv) => main(args, env ? { ...io, env } : io);
  const runUntilPortalExits = async (args: string[], env?: NodeJS.ProcessEnv) => {
    try { return await run(args, env); }
    finally {
      // Detaching the bridge can finish before the headless Portal process exits.
      await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        "$portals = Get-Process -Name Siemens.Automation.Portal -ErrorAction SilentlyContinue; " +
          "if ($portals) { $portals | Wait-Process -Timeout 60 -ErrorAction Stop }; exit 0",
      ], { windowsHide: true });
    }
  };
  return { cwd, output, io, run, runUntilPortalExits };
}

/** Another TIA Portal client that saves the fixture values it restores. */
async function other(t: ReturnType<typeof workspace>, use: (b: BridgeClient) => Promise<void>) {
  const b = await bridgeFor(await loadConfig(t.cwd), t.io, ["--allow-import", "--save-after-import"]);
  try { await use(b); } finally { await b.close(); }
}
async function tiaXml(b: BridgeClient, address: string, dir: string) {
  const r = await b.exportObject(address, "xml", dir);
  const path = r.files.find(f => f.role === "primary")!.path;
  return { r, path, xml: readFileSync(path, "utf8") };
}
/** Sends a text the way an old mirror would, and expects TIA Portal to refuse it. */
async function refused(b: BridgeClient, address: string, form: string, text: string, dir: string, member: RegExp) {
  const { r } = await tiaXml(b, address, dir);
  const path = join(dir, "stale." + form);
  writeFileSync(path, text);
  await expect(b.importObject(address, form, path, r.fingerprint, randomUUID()))
    .rejects.toMatchObject({ code: "IMPORT_FAILED", message: expect.stringMatching(member) });
}

it.runIf(!!project)("keeps SCL text when it carries the nested start values, and sync keeps them", async () => {
  const t = workspace();
  const address = "plc:PLC_1/blocks/Fx_StartValues";
  try {
    expect(await t.run(["init", "--project", project!, "--writes"]), t.output.join("")).toBe(0);
    expect(await t.run(["pull"]), t.output.join("")).toBe(0);
    const file = join(t.cwd, "plc", "PLC_1", "blocks", "Fx_StartValues.scl");
    expect(existsSync(file.replace(/\.scl$/, ".xml"))).toBe(false);
    const before = readFileSync(file, "utf8");
    expect(before).toMatch(/DelayTimer\b.*:\s*TON_TIME\s*:=.*T#750ms/i);
    // the source from before the start value was set in TIA would reset it: refused, nothing changes
    await other(t, b => refused(b, address, "scl", readFileSync(new URL("../../tools/fixtures/scl/Fx_StartValues.scl", import.meta.url), "utf8"),
      mkdtempSync(join(t.cwd, "x-")), /DelayTimer\.PT/));

    // a start value changed on purpose in the text reaches TIA Portal
    writeFileSync(file, before.replace(/T#750ms/i, "T#600MS"));
    t.output.length = 0;
    expect(await t.run(["sync"]), t.output.join("")).toBe(0);
    expect(t.output.join("")).toMatch(/imported 1/);
    expect(t.output.join("")).toMatch(/START_VALUE_CHANGED.*DelayTimer\.PT.*750ms.*600ms/i);
    await other(t, async b => {
      const { r, path, xml } = await tiaXml(b, address, mkdtempSync(join(t.cwd, "x-")));
      expect(xml).toMatch(/<StartValue[^>]*>T#600ms<\/StartValue>/i);
      // and one changed in TIA Portal reaches the text (back to the fixture's value, so the test can run again)
      writeFileSync(path, xml.replace(/T#600ms/i, "T#750ms"));
      await b.importObject(address, "xml", path, r.fingerprint, randomUUID());
    });
    t.output.length = 0;
    expect(await t.run(["sync"]), t.output.join("")).toBe(0);
    expect(readFileSync(file, "utf8")).toMatch(/T#750ms/i);
  } finally {
    await t.runUntilPortalExits(["session", "--release"]);
    rmSync(t.cwd, { recursive: true, force: true });
  }
}, 600_000);

it.runIf(!!project)("keeps a multi-instance whose start value SCL cannot carry as XML, and says why", async () => {
  const t = workspace();
  const address = "plc:PLC_1/blocks/Fx_FilterUser";
  try {
    expect(await t.run(["init", "--project", project!, "--writes"]), t.output.join("")).toBe(0);
    expect(await t.run(["pull"]), t.output.join("")).toBe(0);
    const file = join(t.cwd, "plc", "PLC_1", "blocks", "Fx_FilterUser.xml");
    expect(existsSync(file.replace(/\.xml$/, ".scl"))).toBe(false);
    expect(t.output.join("")).toMatch(/Fx_FilterUser\.xml.*Smooth/);
    const before = readFileSync(file, "utf8");
    expect(before).toMatch(/<StartValue[^>]*>0\.5<\/StartValue>/);
    const source = readFileSync(new URL("../../tools/fixtures/scl/Fx_FilterUser.scl", import.meta.url), "utf8");
    await other(t, async b => {
      // TIA Portal's own SCL leaves the initialiser out: sent back, it would reset Smooth.Lag to 25.0
      await refused(b, address, "scl", source.replace(' := (Lag := 0.5)', ""), mkdtempSync(join(t.cwd, "x-")), /Smooth\.Lag/);
    });
    // an edit of the XML keeps working
    writeFileSync(file, before.replace(/<StartValue>0\.5<\/StartValue>/, "<StartValue>0.25</StartValue>"));
    t.output.length = 0;
    expect(await t.run(["sync"]), t.output.join("")).toBe(0);
    await other(t, async b => expect((await tiaXml(b, address, mkdtempSync(join(t.cwd, "x-")))).xml).toMatch(/<StartValue>0\.25<\/StartValue>/));
    // a person who writes the initialiser into SCL may still send SCL (here: back to the fixture's value)
    await other(t, async b => {
      const dir = mkdtempSync(join(t.cwd, "x-"));
      const { r } = await tiaXml(b, address, dir);
      writeFileSync(join(dir, "own.scl"), source);
      await b.importObject(address, "scl", join(dir, "own.scl"), r.fingerprint, randomUUID());
      expect((await tiaXml(b, address, mkdtempSync(join(t.cwd, "x-")))).xml).toMatch(/<StartValue>0\.5<\/StartValue>/);
    });
  } finally {
    await t.runUntilPortalExits(["session", "--release"]);
    rmSync(t.cwd, { recursive: true, force: true });
  }
}, 600_000);

it.runIf(!!project)("scratch compile fits TIA Portal's 143 characters, or says which folder to shorten", async () => {
  // V20 retrieves the copy only into a folder of at most 143 characters; with TEMP\rung-scratch-<32 hex>\project the
  // 112 check failed at 144 with INTERNAL. TEMP\rs-<8 hex>\p\RungStartValues leaves TEMP 113 characters.
  const t = workspace();
  const name = (project!.split(/[\\/]/).pop() ?? "").replace(/\.ap\d+$/i, "");
  const room = 143 - "\\rs-12345678\\p\\".length - name.length;
  const base = mkdtempSync(join(tmpdir(), "r-"));
  const temp = (length: number) => {
    const dir = base + "\\" + "t".repeat(length - base.length - 1);
    mkdirSync(dir, { recursive: true });
    return { ...process.env, TEMP: dir, TMP: dir };
  };
  try {
    expect(base.length).toBeLessThan(room - 2);
    expect(await t.run(["init", "--project", project!]), t.output.join("")).toBe(0);
    expect(await t.run(["pull"]), t.output.join("")).toBe(0);
    expect(await t.runUntilPortalExits(["session", "--release"]), t.output.join("")).toBe(0);
    t.output.length = 0;
    expect(await t.runUntilPortalExits(["compile", "--scratch"], temp(room)), t.output.join("")).toBe(0);
    expect(t.output.join("")).toMatch(/compile: ok/);
    t.output.length = 0;
    expect(await t.runUntilPortalExits(["compile", "--scratch"], temp(room + 1)), t.output.join("")).toBe(1);
    expect(t.output.join("")).toMatch(/PATH_TOO_LONG: TIA Portal takes project paths of at most 143 characters.*needs 144.*at most 113 characters/);
    expect(t.output.join("")).not.toMatch(/INTERNAL/);
  } finally {
    await t.runUntilPortalExits(["session", "--release"]);
    rmSync(t.cwd, { recursive: true, force: true });
    rmSync(base, { recursive: true, force: true });
  }
}, 600_000);

it.runIf(!!project)("scratch compiles local edits, reports a nested start-value change and leaves TIA alone", async () => {
  const t = workspace();
  try {
    expect(await t.run(["init", "--project", project!]), t.output.join("")).toBe(0);
    expect(await t.run(["pull"]), t.output.join("")).toBe(0);
    const block = "plc/PLC_1/blocks/Fx_StartValues.scl";
    const valve = "plc/PLC_1/blocks/20_Valves/Fx_Valve.scl";
    const before = readFileSync(join(t.cwd, block), "utf8");
    const scl = readFileSync(join(t.cwd, valve), "utf8");
    expect(before).toMatch(/T#750ms/i);
    writeFileSync(join(t.cwd, block), before.replace(/T#750ms/i, "T#500MS"));
    const changedScl = scl.replace(/VERSION\s*:\s*0\.1/, "VERSION : 0.2");
    expect(changedScl).not.toBe(scl);
    writeFileSync(join(t.cwd, valve), changedScl);
    expect(await t.runUntilPortalExits(["session", "--release"]), t.output.join("")).toBe(0);
    t.output.length = 0;
    expect(await t.runUntilPortalExits(["compile", "--scratch", "--file", valve, "--file", block]), t.output.join("")).toBe(2);
    expect(t.output.join("")).toMatch(/Fx_StartValues.*DelayTimer\.PT.*750ms.*500ms/i);
    expect(t.output.join("")).toMatch(/compile: ok/);

    // nothing else wrong: a know-how protected block's note is information, and the check passes
    writeFileSync(join(t.cwd, block), before);
    t.output.length = 0;
    expect(await t.runUntilPortalExits(["compile", "--scratch"]), t.output.join("")).toBe(0);
    expect(t.output.join("")).toMatch(/Fx_Secret.*public interface/);
    expect(t.output.join("")).toMatch(/compile: ok/);

    const fresh = workspace();
    try {
      expect(await fresh.run(["init", "--project", project!]), fresh.output.join("")).toBe(0);
      expect(await fresh.run(["pull"]), fresh.output.join("")).toBe(0);
      expect(readFileSync(join(fresh.cwd, block), "utf8")).toBe(before);
      expect(readFileSync(join(fresh.cwd, valve), "utf8")).toBe(scl);
    } finally {
      await fresh.runUntilPortalExits(["session", "--release"]);
      rmSync(fresh.cwd, { recursive: true, force: true });
    }
  } finally {
    await t.runUntilPortalExits(["session", "--release"]);
    rmSync(t.cwd, { recursive: true, force: true });
  }
}, 600_000);
