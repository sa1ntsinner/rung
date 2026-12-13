// SPDX-License-Identifier: MIT
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { rm } from "node:fs/promises";

export const walk = (d) => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));

// VS Code's own Node.js runs rung.cjs. VERSION makes the extension refresh its copy when the contents change.
export async function packageVsix(root, stage, version, build = true) {
  const editor = join(root, "editors", "vscode");
  const runtime = join(editor, "rung");
  await rm(runtime, { recursive: true, force: true });
  const pluginRuntime = join("agents", "claude-plugin", "bin", "runtime");
  cpSync(stage, runtime, { recursive: true, filter: (src) => !["rung.exe", pluginRuntime].includes(relative(stage, src)) });
  const digest = createHash("sha256");
  for (const file of walk(runtime).sort()) digest.update(relative(runtime, file)).update(readFileSync(file));
  writeFileSync(join(runtime, "VERSION"), `${version}+${digest.digest("hex").slice(0, 12)}\n`);
  if (build) execSync("npm run package", { cwd: editor, stdio: "inherit", windowsHide: true });
  return join(editor, "rung-scl.vsix");
}
