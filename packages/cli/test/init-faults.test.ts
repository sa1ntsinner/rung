// SPDX-License-Identifier: BUSL-1.1
// A failing step of rung init must leave the workspace as it found it: no binding, no write grant, the old binding
// on --rebind, and a retry that works.
import { describe, it, expect, vi, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const faults = vi.hoisted(() => ({ append: false, saveConfig: false }));

vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return {
    ...real,
    appendFile: (...args: Parameters<typeof real.appendFile>) =>
      faults.append ? Promise.reject(Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY", syscall: "open", path: String(args[0]) })) : real.appendFile(...args),
  };
});
vi.mock("@rung/core", async (original) => {
  const real = await original<typeof import("@rung/core")>();
  return {
    ...real,
    saveConfig: (...args: Parameters<typeof real.saveConfig>) =>
      faults.saveConfig ? Promise.reject(Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM", syscall: "rename", path: join(args[0], "rung.toml") })) : real.saveConfig(...args),
  };
});

const { main } = await import("../src/main.js");

const fakeScript = fileURLToPath(new URL("./fake-bridge.mjs", import.meta.url));
const PROJECT_A = "C:\\fx\\A\\A.ap20";
const PROJECT_B = "C:\\fx\\B\\B.ap20";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "rung-init-"));
  const objects = join(dir, "..", `objects-${Date.now()}-${Math.random()}.json`);
  const project = (path: string) =>
    writeFileSync(objects, JSON.stringify({ project: { name: "P", path, tiaVersion: "V20", devices: ["PLC_1"], isLocalSession: false }, objects: [] }));
  project(PROJECT_A);
  const err: string[] = [];
  const run = (...args: string[]) =>
    main(args, { cwd: dir, stdout: () => {}, stderr: (s) => err.push(s), env: { RUNG_BRIDGE: process.execPath, RUNG_BRIDGE_ARGS: JSON.stringify([fakeScript]), FAKE_OBJECTS: objects } });
  return { dir, run, err, project };
}

afterEach(() => {
  faults.append = false;
  faults.saveConfig = false;
});

describe("rung init after a failed step", () => {
  it("a .gitignore that cannot be appended to leaves no binding and no grant, and a retry works", async () => {
    const t = setup();
    writeFileSync(join(t.dir, ".gitignore"), "node_modules/\n");
    faults.append = true;
    expect(await t.run("init", "--writes")).toBe(1);
    expect(t.err.join("")).toContain("EBUSY");
    expect(existsSync(join(t.dir, "rung.toml"))).toBe(false);
    expect(existsSync(join(t.dir, ".rung", "writes.json"))).toBe(false);
    expect(existsSync(join(t.dir, ".rung", "state.json"))).toBe(false);
    faults.append = false;
    expect(await t.run("init", "--writes")).toBe(0);
    expect(existsSync(join(t.dir, ".rung", "writes.json"))).toBe(true);
    expect(readFileSync(join(t.dir, ".gitignore"), "utf8")).toBe("node_modules/\n.rung/\n*.conflict\n*.tia\n");
  });

  it("a rebind whose rung.toml cannot be written keeps the old binding and its grant together", async () => {
    const t = setup();
    expect(await t.run("init", "--writes")).toBe(0);
    const before = (f: string) => readFileSync(join(t.dir, f), "utf8");
    const config = before("rung.toml");
    const state = before(".rung/state.json");
    const grant = before(".rung/writes.json");
    t.project(PROJECT_B);
    faults.saveConfig = true;
    expect(await t.run("init", "--rebind")).toBe(1);
    expect(before("rung.toml")).toBe(config);
    expect(before(".rung/state.json")).toBe(state);
    expect(before(".rung/writes.json")).toBe(grant);
    faults.saveConfig = false;
    expect(await t.run("init", "--rebind")).toBe(0);
    expect(before("rung.toml")).toContain("B.ap20");
    expect(JSON.parse(before(".rung/state.json")).binding.projectPath).toBe(PROJECT_B);
    expect(existsSync(join(t.dir, ".rung", "writes.json"))).toBe(false);
  });
});
