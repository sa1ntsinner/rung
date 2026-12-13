// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { execFileSync, execSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, parse, resolve } from "node:path";
import { downloadAndUnzipVSCode, resolveCliPathFromVSCodeExecutablePath, runTests } from "@vscode/test-electron";
import { packageVsix } from "../../../../tools/release/vsix.mjs";

assert.equal(process.platform, "win32", "The packaged golden path exercises Windows file URIs");
assert.ok(process.env.RUNNER_ENVIRONMENT === "github-hosted" || process.env.RUNG_GOLDEN_HIDDEN === "1",
  "On a local PC run test-e2e/golden/run-hidden.ps1");
const here = import.meta.dirname;
const root = resolve(here, "../../../..");
const out = join(root, "dist", "release");
mkdirSync(out, { recursive: true });
const base = mkdtempSync(join(realpathSync.native(root), "dist", "golden-"));
const system = join(process.env.SystemRoot, "System32");
const cmd = join(system, "cmd.exe");
const options = { stdio: "inherit", windowsHide: true };

async function buildVsix(stage, version) {
  const editor = join(root, "editors", "vscode");
  // Keep the offline VSIX and its partial runtime out of any subsequent release build.
  const backup = mkdtempSync(join(root, "dist", "golden-package-"));
  const outputs = [];
  try {
    for (const name of ["rung", "rung-scl.vsix"]) {
      const path = join(editor, name);
      const saved = join(backup, name);
      if (existsSync(path)) renameSync(path, saved);
      outputs.push({ path, saved });
    }
    const archive = await packageVsix(root, stage, version);
    const vsix = join(base, "rung-scl.vsix");
    cpSync(archive, vsix);
    return vsix;
  } finally {
    for (const { path, saved } of outputs) {
      if (existsSync(path)) await rm(path, { recursive: true });
      if (existsSync(saved)) renameSync(saved, path);
    }
    rmdirSync(backup);
  }
}

try {
  execSync("npm run build", { ...options, cwd: root });
  execFileSync(process.execPath, ["tools/release/bundle.mjs"], { ...options, cwd: root });
  const stage = join(base, "runtime");
  mkdirSync(stage);
  for (const file of ["rung.cjs", "THIRD_PARTY_NOTICES.txt"]) cpSync(join(out, file), join(stage, file));
  cpSync(join(root, "LICENSE"), join(stage, "LICENSE.txt"));
  const { version } = JSON.parse(readFileSync(join(root, "packages/cli/package.json"), "utf8"));
  const vsix = await buildVsix(stage, version);
  const cachePath = resolve(here, "../../.vscode-test/golden");
  mkdirSync(cachePath, { recursive: true });
  const code = await downloadAndUnzipVSCode({ version: "1.150.0", cachePath });
  const codeCli = resolveCliPathFromVSCodeExecutablePath(code);
  const git = resolve(execFileSync(join(system, "where.exe"), ["git.exe"], { encoding: "utf8", windowsHide: true }).trim().split(/\r?\n/)[0]);

  // Start the downloaded editor and bundled rung with no local CLI, bridge overrides or editor IPC.
  for (const key of Object.keys(process.env)) {
    if (/^(RUNG_|VSCODE_|ELECTRON_RUN_AS_NODE$|NODE_OPTIONS$)/i.test(key)) delete process.env[key];
  }
  process.env.Path = system;
  const temp = join(base, "tmp");
  mkdirSync(temp);
  process.env.TEMP = temp;
  process.env.TMP = temp;
  assert.equal(spawnSync(join(system, "where.exe"), ["rung"], { windowsHide: true }).status, 1, "rung must be absent from PATH");

  const failures = [];
  async function check(name, workspace, extra = {}, profileName = name) {
    const user = join(base, `user-${profileName}`);
    const extensions = join(base, `extensions-${profileName}`);
    mkdirSync(join(user, "User"), { recursive: true });
    writeFileSync(join(user, "User", "settings.json"), JSON.stringify({
      "update.mode": "none",
      "extensions.autoUpdate": false,
      "extensions.autoCheckUpdates": false,
      "telemetry.telemetryLevel": "off",
      "chat.disableAIFeatures": true,
      "workbench.startupEditor": "none",
      "git.enabled": false,
      "rung.watch.autoStart": false,
      "security.allowedUNCHosts": ["localhost"],
    }));
    rmSync(join(user, "golden-passed"), { force: true });
    const profile = ["--user-data-dir", user, "--extensions-dir", extensions];
    execFileSync(cmd, ["/d", "/s", "/v:off", "/c",
      '""%GOLDEN_CODE_CLI%" --user-data-dir "%GOLDEN_USER%" --extensions-dir "%GOLDEN_EXTENSIONS%" --install-extension "%GOLDEN_VSIX%""'],
    {
      ...options, windowsVerbatimArguments: true,
      env: { ...process.env, GOLDEN_CODE_CLI: codeCli, GOLDEN_USER: user, GOLDEN_EXTENSIONS: extensions, GOLDEN_VSIX: vsix },
    });
    console.log(`Opening ${name} workspace: ${workspace}`);
    try {
      await runTests({
        vscodeExecutablePath: code,
        extensionDevelopmentPath: here,
        extensionTestsPath: join(here, "check.cjs"),
        launchArgs: [workspace, ...profile, "--new-window", "--disable-gpu"],
        extensionTestsEnv: {
          RUNG_E2E_SUITE: "golden", RUNG_GOLDEN_USER: user, RUNG_GOLDEN_EXTENSIONS: extensions,
          RUNG_GOLDEN_NODE: process.execPath, RUNG_GOLDEN_RUNTIME: join(stage, "rung.cjs"),
          RUNG_GOLDEN_FAKE: join(root, "packages", "cli", "test", "fake-bridge.mjs"),
          ...extra,
        },
      });
      assert.ok(existsSync(join(user, "golden-passed")), "VS Code ran the golden path assertions");
    } catch (error) {
      console.error(`${name} failed: ${error}`);
      failures.push(name);
    }
  }

  const fixture = join(root, "tools", "fixtures", "vscode-golden");
  function mirror(path) {
    cpSync(fixture, path, { recursive: true });
    return path;
  }
  const drive = mirror(join(base, "Drive Letter Mirror"));
  const canonical = realpathSync.native(drive);
  const alternate = canonical.replace(/^[a-z]/i, (letter) => letter === letter.toUpperCase() ? letter.toLowerCase() : letter.toUpperCase());
  assert.notEqual(alternate, canonical, "Expected a Windows drive-letter path");
  await check("drive-letter", alternate, { RUNG_GOLDEN_WATCH_ROOT: canonical });

  const long = join(base, "Short Name Mirror");
  mkdirSync(long);
  const shortName = () => execFileSync(cmd, ["/d", "/v:off", "/c", 'for %I in ("%RUNG_GOLDEN_LONG%") do @echo %~sI'],
    { encoding: "utf8", windowsVerbatimArguments: true, windowsHide: true, env: { ...process.env, RUNG_GOLDEN_LONG: long } }).trim();
  const hosted = process.env.RUNNER_ENVIRONMENT === "github-hosted";
  // A hosted runner's work drive may not create 8.3 names; its administrator account can set one.
  if (hosted && shortName().toLowerCase() === long.toLowerCase()) {
    spawnSync(join(system, "fsutil.exe"), ["file", "setshortname", long, "SHORTN~1"], { stdio: "inherit", windowsHide: true });
  }
  mirror(long);
  const short = shortName();
  if (short.toLowerCase() === long.toLowerCase()) {
    assert.ok(!hosted, "The hosted runner gave the fixture no 8.3 name, so the short-path case would not run");
    console.log("8.3 workspace skipped: this volume did not generate a short name");
  } else {
    assert.equal(realpathSync.native(short), realpathSync.native(long), "8.3 alias points to the fixture");
    await check("short-name", short, { RUNG_GOLDEN_WATCH_ROOT: long });
  }

  await check("spaces", mirror(join(base, "Conveyor with spaces")));
  function workspaceFile(name, folders) {
    const workspace = join(base, `${name}.code-workspace`);
    writeFileSync(workspace, JSON.stringify({ folders: folders.map((path) => ({ path })) }));
    return workspace;
  }
  for (const [name, folder] of [["umlauts", "Förderanlage Süd"], ["chinese", "输送设备"]]) {
    const workspace = join(base, folder);
    // Node's Windows cpSync creates mojibake when the destination directory name is non-ASCII.
    renameSync(mirror(join(base, name)), workspace);
    assert.ok(existsSync(join(workspace, "rung.toml")));
    await check(name, workspace);
  }

  const deepest = join("plc", "PLC_1", "blocks", "FB_Conveyor.scl");
  const deep = join(base, "deep", "x".repeat(240 - join(base, "deep", "x", deepest).length + 1));
  assert.equal(join(deep, deepest).length, 240);
  await check("deep", mirror(deep));

  const uncTarget = mirror(join(base, "unc mirror"));
  const driveRoot = parse(uncTarget).root;
  const unc = `\\\\localhost\\${driveRoot[0].toLowerCase()}$\\${uncTarget.slice(driveRoot.length)}`;
  if (existsSync(unc)) await check("unc", workspaceFile("unc", [unc]));
  else console.log("UNC workspace skipped: the runner cannot read the local administrative share");

  const subst = join(system, "subst.exe");
  const mapping = spawnSync(subst, [], { encoding: "utf8", windowsHide: true });
  const occupied = new Set(mapping.stdout?.split(/\r?\n/).map((line) => line[0]?.toUpperCase()));
  const letter = [..."ZYXWVUTSRQPONMLKJIHGFED"].find((d) => !occupied.has(d) && !existsSync(`${d}:\\`));
  const substTarget = mirror(join(base, "subst target"));
  const mounted = letter && spawnSync(subst, [`${letter}:`, substTarget], { encoding: "utf8", windowsHide: true });
  if (mounted?.status === 0) {
    try { await check("subst", `${letter}:\\`, { RUNG_GOLDEN_WATCH_ROOT: substTarget }); }
    finally { execFileSync(subst, [`${letter}:`, "/d"], options); }
  } else console.log("SUBST workspace skipped: no usable drive mapping", mounted?.stderr ?? "");

  const junction = join(base, "junction");
  const junctionTarget = mirror(join(base, "junction target"));
  symlinkSync(junctionTarget, junction, "junction");
  await check("junction", junction, { RUNG_GOLDEN_WATCH_ROOT: junctionTarget });

  const first = mirror(join(base, "first"));
  const second = mirror(join(base, "second"));
  await check("multi-root", workspaceFile("two projects", [first, second]));

  const original = mirror(join(base, "before rename"));
  await check("before-rename", workspaceFile("moving project", [original]), {}, "moving");
  const renamed = join(base, "after rename");
  renameSync(original, renamed);
  await check("after-rename", workspaceFile("moving project", [renamed]), {}, "moving");

  const external = mirror(join(base, "external project"));
  await check("outside", mirror(join(base, "with outside file")), { RUNG_GOLDEN_OUTSIDE: join(external, deepest) });

  // Use a disposable repository so Git never writes worktree metadata in the checkout's .git.
  const primary = mirror(join(base, "primary checkout"));
  const linked = join(base, "linked checkout");
  const gitIn = (...args) => execFileSync(git, ["-C", primary, ...args], options);
  gitIn("init", "--template=");
  gitIn("add", ".");
  gitIn("-c", "user.name=Golden Path", "-c", "user.email=golden@example.invalid", "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=" + join(base, "no-hooks"), "commit", "-m", "add mirror");
  gitIn("worktree", "add", "--detach", linked);
  await Promise.all([
    check("worktree-primary", primary, { RUNG_GOLDEN_PEER: join(base, "user-worktree-linked") }),
    check("worktree-linked", linked, { RUNG_GOLDEN_PEER: join(base, "user-worktree-primary") }),
  ]);
  assert.deepEqual(failures, [], "packaged path cases that failed");
} finally {
  // fs.rmSync can return without removing a folder whose path is not ASCII (Node 24 on Windows)
  await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
