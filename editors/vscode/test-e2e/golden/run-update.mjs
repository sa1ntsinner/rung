// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { execFileSync, execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { downloadAndUnzipVSCode, resolveCliPathFromVSCodeExecutablePath, runTests } from "@vscode/test-electron";
import { seedUpdate, updateProfile } from "../../../../tools/release/check-update.mjs";
import { packageVsix } from "../../../../tools/release/vsix.mjs";

assert.equal(process.platform, "win32");
assert.equal(process.env.RUNG_GOLDEN_HIDDEN, "1", "Run on the hidden desktop");
const root = resolve(import.meta.dirname, "../../../..");
const out = join(root, "dist");
const dir = mkdtempSync(join(out, "vscode-update-"));
const editor = join(root, "editors", "vscode");
const system = join(process.env.SystemRoot, "System32");
const cmd = join(system, "cmd.exe");
const shots = process.env.RUNG_UPDATE_SHOTS;
const versions = process.argv.slice(2).length ? process.argv.slice(2) : ["0.3.4", "0.3.5", "0.3.6"];
const version = JSON.parse(readFileSync(join(editor, "package.json"), "utf8")).version;
const options = { cwd: root, windowsHide: true, stdio: "inherit" };
const digest = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

async function build() {
  const buildOptions = { ...options, env: updateProfile(join(dir, "build-profile")) };
  execSync("npm run build", buildOptions);
  execFileSync(process.execPath, ["tools/release/bundle.mjs"], buildOptions);
  const stage = join(dir, "stage");
  mkdirSync(stage);
  for (const file of ["rung.cjs", "THIRD_PARTY_NOTICES.txt"]) cpSync(join(out, "release", file), join(stage, file));
  cpSync(join(root, "LICENSE"), join(stage, "LICENSE.txt"));
  const outputs = ["rung", "rung-scl.vsix"].map((name) => [join(editor, name), join(dir, name)]);
  for (const [file, backup] of outputs) if (existsSync(file)) renameSync(file, backup);
  try {
    const vsix = join(dir, "branch.vsix");
    cpSync(await packageVsix(root, stage, version), vsix);
    return { vsix, hash: digest(join(stage, "rung.cjs")) };
  } finally {
    for (const [file, backup] of outputs) {
      await rm(file, { recursive: true, force: true });
      if (existsSync(backup)) renameSync(backup, file);
    }
  }
}

async function published(from) {
  assert.match(from, /^\d+\.\d+\.\d+$/);
  const release = await fetch(`https://api.github.com/repos/sa1ntsinner/rung/releases/tags/v${from}`);
  assert.ok(release.ok, `GitHub release v${from}: ${release.status}`);
  const asset = (await release.json()).assets.find(({ name }) => name === "rung-scl.vsix");
  assert.ok(asset?.digest);
  const download = await fetch(asset.browser_download_url);
  assert.ok(download.ok, `GitHub VSIX v${from}: ${download.status}`);
  const file = join(dir, `rung-${from}.vsix`);
  writeFileSync(file, Buffer.from(await download.arrayBuffer()));
  assert.equal(`sha256:${digest(file)}`, asset.digest);
  return file;
}

let passed = false;
try {
  const candidate = await build();
  const code = await downloadAndUnzipVSCode({ version: "1.150.0", cachePath: join(editor, ".vscode-test", "golden") });
  const cli = resolveCliPathFromVSCodeExecutablePath(code);
  const failures = [];
  for (const from of versions) {
    try {
      const base = join(dir, from);
      const user = join(base, "user");
      const extensions = join(base, "extensions");
      const workspace = join(base, "workspace");
      const profile = updateProfile(join(base, "profile"));
      const { env } = seedUpdate(from, workspace, profile);
      for (const key of Object.keys(process.env)) {
        if (/^(VSCODE_|ELECTRON_RUN_AS_NODE$|NODE_OPTIONS$|RUNG_|FAKE_)/i.test(key)) delete process.env[key];
      }
      const launchEnv = { ...env, Path: system, RUNG_E2E_SUITE: "golden" };
      mkdirSync(join(user, "User"), { recursive: true });
      writeFileSync(join(user, "User", "settings.json"), JSON.stringify({
        "update.mode": "none", "extensions.autoUpdate": false, "extensions.autoCheckUpdates": false,
        "telemetry.telemetryLevel": "off", "chat.disableAIFeatures": true, "workbench.startupEditor": "none",
        "git.enabled": false, "rung.watch.autoStart": false, "rung.compile.onSave": false,
      }));
      const flags = ["--user-data-dir", user, "--extensions-dir", extensions];
      const install = (vsix) => execFileSync(cmd, ["/d", "/s", "/v:off", "/c",
        '""%UPDATE_CLI%" --user-data-dir "%UPDATE_PROFILE%" --extensions-dir "%UPDATE_EXTS%" --install-extension "%UPDATE_VSIX%" --force""'],
      { ...options, windowsVerbatimArguments: true,
        env: { ...launchEnv, UPDATE_CLI: cli, UPDATE_PROFILE: user, UPDATE_EXTS: extensions, UPDATE_VSIX: vsix } });
      const storage = join(user, "User", "globalStorage", "sa1ntsinner.rung-scl");
      const runtime = () => {
        const copies = readdirSync(storage).filter((name) => name.startsWith("rung-"));
        assert.equal(copies.length, 1, `Bundled runtime copies: ${copies.join(", ")}`);
        assert.ok(readFileSync(join(storage, "rung.cmd"), "utf8").includes(`\\${copies[0]}\\rung.cjs`) ||
          readFileSync(join(storage, "rung.cmd"), "utf8").includes(`%~dp0${copies[0]}\\rung.cjs`));
        return { name: copies[0], hash: digest(join(storage, copies[0], "rung.cjs")) };
      };
      const snapshot = () => ["rung.toml", ".rung/state.json", ".rung/writes.json"].map((file) => digest(join(workspace, file)));
      const before = snapshot();
      async function launch(phase) {
        console.log(`VS Code ${from} ${phase}`);
        rmSync(join(user, "DevToolsActivePort"), { force: true });
        await runTests({
          vscodeExecutablePath: code,
          extensionDevelopmentPath: import.meta.dirname,
          extensionTestsPath: join(import.meta.dirname, "check-update.cjs"),
          launchArgs: [workspace, ...flags, "--disable-gpu", "--remote-debugging-port=0"],
          extensionTestsEnv: { ...launchEnv, UPDATE_CASE: phase, UPDATE_FROM: from, UPDATE_TO: version,
            UPDATE_PROFILE: user, UPDATE_SHOTS: shots ?? "" },
        });
        assert.ok(existsSync(join(user, `${phase}.passed`)));
        assert.deepEqual(snapshot(), before, "Preserved the released workspace files");
        const logs = readdirSync(join(user, "logs"), { recursive: true })
          .filter((name) => name.endsWith("exthost.log"))
          // VS Code cancels pending tree refreshes when the test closes the window: only the session itself counts.
          .map((name) => readFileSync(join(user, "logs", name), "utf8").split("Extension host terminating")[0]);
        assert.ok(logs.some((log) => log.includes("ExtensionService#_doActivateExtension sa1ntsinner.rung-scl")));
        assert.ok(logs.every((log) => !log.includes("[error]")), logs.join("\n"));
      }
      install(await published(from));
      await launch("before");
      const old = runtime();
      install(candidate.vsix);
      await launch("after");
      const current = runtime();
      assert.notEqual(current.name, old.name);
      assert.notEqual(current.hash, old.hash);
      assert.equal(current.hash, candidate.hash);
      await launch("reopen");
      console.log(`Passed VS Code ${from} → ${version}, ${old.name} → ${current.name}`);
    } catch (error) {
      console.error(error);
      failures.push(from);
    }
  }
  assert.deepEqual(failures, [], "VS Code upgrade cases");
  passed = true;
} finally {
  // fs.rmSync can return without removing a folder whose path is not ASCII (Node 24 on Windows)
  if (passed) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  else console.log(`Upgrade logs retained in ${dir}`);
}
