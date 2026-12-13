// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "../..");
const conveyor = join(root, "examples", "conveyor");
const branch = join(root, "packages", "cli", "dist", "index.js");
const windows = process.platform === "win32";
const read = (file) => readFileSync(file, "utf8");

export function updateProfile(home) {
  const dirs = {
    HOME: home, USERPROFILE: home,
    APPDATA: join(home, "roaming"), LOCALAPPDATA: join(home, "local"),
    XDG_CONFIG_HOME: join(home, "config"), XDG_CACHE_HOME: join(home, "cache"),
    TEMP: join(home, "tmp"), TMP: join(home, "tmp"), TMPDIR: join(home, "tmp"),
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => /^(path|systemroot|windir|comspec|pathext|systemdrive|os|processor_architecture|number_of_processors)$/i.test(key)));
  return {
    ...env, ...dirs,
    npm_config_cache: join(home, "npm-cache"),
    npm_config_userconfig: join(home, "user.npmrc"),
    npm_config_globalconfig: join(home, "global.npmrc"),
    npm_config_registry: "https://registry.npmjs.org/",
    npm_config_update_notifier: "false",
  };
}

export function seedUpdate(version, workspace, profile) {
  assert.match(version, /^\d+\.\d+\.\d+$/);
  mkdirSync(workspace, { recursive: true });
  mkdirSync(join(workspace, "tests"));
  copyFileSync(join(conveyor, "tests", "conveyor.test.yaml"), join(workspace, "tests", "conveyor.test.yaml"));
  const project = join(workspace, "Conveyor.ap20");
  const source = read(join(conveyor, "blocks", "FB_Conveyor.scl"));
  const objects = join(profile.HOME, "bridge.json");
  writeFileSync(objects, JSON.stringify({
    project: { name: "Conveyor", path: project, tiaVersion: "V20", devices: ["PLC_1"], isLocalSession: false },
    objects: [{ address: "plc:PLC_1/blocks/FB_Conveyor", content: source }],
  }));
  const env = {
    ...profile,
    RUNG_BRIDGE: process.execPath,
    RUNG_BRIDGE_ARGS: JSON.stringify([join(root, "packages", "cli", "test", "fake-bridge.mjs")]),
    FAKE_OBJECTS: objects,
    FAKE_LOG: "1",
  };
  const options = { cwd: workspace, env, encoding: "utf8", windowsHide: true, timeout: 120_000 };
  const published = (...args) => {
    const pkg = `@rung-plc/cli@${version}`;
    let launch = options;
    if (args[0] === "agent-mode") {
      // The released command requires a terminal and a typed PLC name. Give it a test stdin.
      const tty = join(profile.HOME, "test-stdin.cjs");
      writeFileSync(tty, 'Object.defineProperty(process.stdin, "isTTY", { value: true });\n');
      launch = { ...options, input: "PLC_1\n", env: { ...env, NODE_OPTIONS: `--require "${tty.replaceAll("\\", "/")}"` } };
    }
    const result = windows
      ? execFileSync(env.ComSpec ?? env.COMSPEC, ["/d", "/c", "npx", "--yes", pkg, ...args], launch)
      : execFileSync("npx", ["--yes", pkg, ...args], launch);
    console.log(`npx --yes ${pkg} ${args.join(" ")}\n${result.trimEnd()}`);
    return result;
  };
  assert.equal(published("--version").trim(), `rung ${version}`);
  published("init");
  published("pull");
  published("writes", "on");
  published("agent-mode", "ask", "--plc", "PLC_1");
  return { env, options, source, objects, project };
}

function check(version, workspace, profile) {
  const { options, source, objects, project } = seedUpdate(version, workspace, profile);
  const run = (...args) => {
    const result = execFileSync(process.execPath, [branch, ...args], options);
    console.log(`branch rung ${args.join(" ")}${args.includes("--json") ? "" : `\n${result.trimEnd()}`}`);
    return result;
  };
  const statePath = join(workspace, ".rung", "state.json");
  const grantPath = join(workspace, ".rung", "writes.json");
  const modePath = join(windows ? profile.APPDATA : profile.XDG_CONFIG_HOME, "rung", "agent-modes.toml");
  const state = read(statePath);
  const grant = read(grantPath);
  const mode = read(modePath);
  assert.equal(JSON.parse(grant).project, project);
  const writesOff = !JSON.parse(grant).root;
  const status = run("status");
  assert.match(status, /1 object, 1 synced/);
  assert.match(status, writesOff ? /writes to TIA Portal: off/ : /writes to TIA Portal: on/);
  const policy = JSON.parse(run("agent-mode", "--json"));
  assert.deepEqual(policy.plcs.map(({ plc, mode, source }) => ({ plc, mode, source })),
    [{ plc: "PLC_1", mode: "ask", source: "plc" }]);
  assert.match(run("lint"), /0 errors, 0 warnings/);
  assert.match(run("test"), /5\/5 passed, 16 checks/);
  const block = join(workspace, "plc", "PLC_1", "blocks", "FB_Conveyor.scl");
  // An actual local change makes this exercise planning, not just reading an empty sync.
  const edit = read(block).replace('FUNCTION_BLOCK "FB_Conveyor"', '// preview edit\nFUNCTION_BLOCK "FB_Conveyor"');
  assert.notEqual(edit, read(block));
  writeFileSync(block, edit);
  const preview = JSON.parse(run("sync", "--preview", "--json"));
  assert.equal(preview.writesOff, writesOff);
  assert.deepEqual(preview.plan.entries.map(({ path, action }) => ({ path, action })),
    [{ path: "plc/PLC_1/blocks/FB_Conveyor.scl", action: "update" }]);
  const db = JSON.parse(read(objects));
  assert.deepEqual(db.objects.map((object) => object.content), [source]);
  assert.ok(db.methods.includes("objects.list"));
  assert.ok(db.methods.every((method) => !/^objects\.(import|delete)/.test(method)));
  assert.equal(read(block), edit);
  assert.equal(read(statePath), state);
  assert.equal(read(grantPath), grant);
  assert.equal(read(modePath), mode);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const out = join(root, "dist");
  mkdirSync(out, { recursive: true });
  const base = mkdtempSync(join(out, "release-update-"));
  try {
    // No version given: the release on npm right now, which is the previous one until the next release is published.
    let versions = process.argv.slice(2);
    if (!versions.length) {
      const latest = await fetch("https://registry.npmjs.org/@rung-plc/cli/latest");
      assert.ok(latest.ok, `npm registry: ${latest.status}`);
      versions = [(await latest.json()).version];
    }
    for (const version of versions) {
      check(version, join(base, `workspace-${version}`), updateProfile(join(base, `profile-${version}`)));
    }
  } finally {
    await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
