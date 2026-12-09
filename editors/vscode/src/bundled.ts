// SPDX-License-Identifier: MIT
// The rung that comes with the extension (rung/ in the .vsix: rung.cjs, the bridges, the agent skills), so installing
// the extension is all it takes. It is copied into the extension's own storage folder (VS Code's globalStorage, which
// survives extension updates), one folder per version, next to a small `rung` command that runs it with VS Code's own
// Node.js; terminals and agents can use that command too once the person puts it on PATH.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** The command file in `base` that starts the current copy. */
export function shimPath(base: string, platform: NodeJS.Platform = process.platform): string {
  return join(base, platform === "win32" ? "rung.cmd" : "rung");
}

/** Folder of one version of the copy, inside `base`: plain ASCII, so the shim can name it relative to itself. */
export const versionDir = (version: string) => "rung-" + version.replace(/[^A-Za-z0-9.+-]/g, "_");

/**
 * A Windows path as the shim writes it: under a known folder as %LOCALAPPDATA%\…, so a user name with letters
 * outside the console's code page (C:\Users\Əli) reaches cmd.exe intact.
 */
export function batchPath(path: string, env: Record<string, string | undefined> = process.env): string {
  for (const v of ["LOCALAPPDATA", "APPDATA", "USERPROFILE", "ProgramFiles", "ProgramFiles(x86)"]) {
    const dir = env[v];
    if (dir && path.toLowerCase().startsWith(dir.toLowerCase().replace(/[\\/]+$/, "") + "\\")) return `%${v}%${path.slice(dir.replace(/[\\/]+$/, "").length)}`;
  }
  return path;
}

/** The shim's text: VS Code's executable runs as plain Node.js (ELECTRON_RUN_AS_NODE) with the copy's rung.cjs. */
export function shimText(node: string, version: string, platform: NodeJS.Platform = process.platform, env: Record<string, string | undefined> = process.env): string {
  const dir = versionDir(version);
  if (platform === "win32") {
    const exe = batchPath(node, env);
    const call = `"${exe}" "%~dp0${dir}\\rung.cjs" %*`;
    // the console in UTF-8 while rung runs, then its own code page back: VS Code's executable is a GUI program, so
    // its output reaches the console as bytes the console decodes with its code page ("→" became "Γå'" in cp437);
    // a path outside ASCII in this file is read as UTF-8 then too
    return [
      "@echo off",
      "rem rung, installed by the rung VS Code extension: VS Code's own Node.js runs it",
      "setlocal",
      'set "ELECTRON_RUN_AS_NODE=1"',
      `set "RUNG_HOME=%~dp0${dir}"`,
      // Node.js keeps the compiled rung.cjs here, so later starts skip compiling three megabytes of code
      'if not defined NODE_COMPILE_CACHE set "NODE_COMPILE_CACHE=%~dp0node-compile-cache"',
      // "Active code page: 850" (German: "Aktive Codepage: 850."): the number alone
      'for /f "tokens=2 delims=:." %%c in (\'chcp\') do set "RUNG_CP=%%c"',
      "chcp 65001 >nul",
      call,
      'set "RUNG_RC=%ERRORLEVEL%"',
      "chcp %RUNG_CP% >nul",
      "exit /b %RUNG_RC%",
      "",
    ].join("\r\n");
  }
  return ["#!/bin/sh", "# rung, installed by the rung VS Code extension: VS Code's own Node.js runs it", 'here="$(cd "$(dirname "$0")" && pwd)"', `ELECTRON_RUN_AS_NODE=1 RUNG_HOME="$here/${dir}" NODE_COMPILE_CACHE="\${NODE_COMPILE_CACHE:-$here/node-compile-cache}" exec "${node}" "$here/${dir}/rung.cjs" "$@"`, ""].join("\n");
}

/**
 * Copies the extension's rung into `base` (a folder of its own per version) when that version is not there yet,
 * then points the shim at it. Returns the shim, or undefined when the extension carries no rung (a development
 * build) or the editor's Node.js is older than rung needs (VS Code itself has Node.js 22 since 1.101, the oldest the
 * manifest allows; an editor built on VS Code may still run an older one). Old versions are removed when nothing uses them; one
 * a bridge still runs from stays until next time.
 */
export async function installBundledRung(extensionRoot: string, base: string, log: (s: string) => void, node = process.versions.node): Promise<string | undefined> {
  const src = join(extensionRoot, "rung");
  if (!existsSync(join(src, "rung.cjs"))) return undefined;
  if (Number(node.split(".")[0]) < 22) {
    log(`the rung that comes with the extension needs Node.js 22, and this editor runs Node.js ${node}; update the editor, or install rung yourself and put it on PATH`);
    return undefined;
  }
  const version = (await readFile(join(src, "VERSION"), "utf8").catch(() => "")).trim() || "0";
  const dir = join(base, versionDir(version));
  if (!existsSync(join(dir, "rung.cjs"))) {
    await mkdir(base, { recursive: true });
    const fresh = dir + ".new";
    await rm(fresh, { recursive: true, force: true });
    await cp(src, fresh, { recursive: true });
    await rename(fresh, dir); // complete, or not there: the shim points at it only afterwards
    log(`rung ${version} copied to ${dir}`);
  }
  const shim = shimPath(base);
  const text = shimText(process.execPath, version);
  if ((await readFile(shim, "utf8").catch(() => "")) !== text) {
    await writeFile(shim, text);
    if (process.platform !== "win32") await chmod(shim, 0o755);
  }
  for (const other of await readdir(base).catch(() => [] as string[]))
    if (other.startsWith("rung-") && other !== versionDir(version)) await rm(join(base, other), { recursive: true, force: true }).catch(() => {}); // in use: next time
  return shim;
}

/** What `rung --version` of an installed rung prints, or undefined when it does not answer within 5 s. */
export async function rungVersion(inv: { file: string; args: string[]; shell: boolean }): Promise<string | undefined> {
  return run(inv.file, inv.args, { timeout: 5000, windowsHide: true, windowsVerbatimArguments: inv.shell }).then((r) => String(r.stdout).trim(), () => undefined);
}

const semver = (text?: string) => /(\d+)\.(\d+)\.(\d+)/.exec(text ?? "")?.slice(1, 4).map(Number);

/**
 * Which rung the extension starts: rung.command when the person set one; otherwise the newer of the rung on PATH and
 * the extension's own, its own on a tie or when the one on PATH does not say its version. `note` says why the one on
 * PATH won, for the output channel.
 */
export function chooseRung(o: { setting: string[]; bundled?: { shim: string; version: string }; onPath?: { path: string; version?: string } }): { command: string[]; note?: string } {
  const custom = !(o.setting.length === 1 && o.setting[0] === "rung");
  if (custom || !o.bundled) return { command: o.setting };
  const mine = semver(o.bundled.version);
  const theirs = semver(o.onPath?.version);
  const at = mine && theirs ? theirs.findIndex((n, i) => n !== mine[i]) : -1;
  const newer = at >= 0 && theirs![at]! > mine![at]!;
  if (!o.onPath || !newer) return { command: [o.bundled.shim] };
  return { command: ["rung"], note: `using rung ${theirs!.join(".")} from ${o.onPath.path}: it is newer than the rung ${mine!.join(".")} that comes with the extension` };
}

/** Whether `dir` is on the user's PATH as this process sees it: letter case counts only where the filesystem's does. */
export function onPath(dir: string, env: Record<string, string | undefined> = process.env, platform: NodeJS.Platform = process.platform): boolean {
  const windows = platform === "win32";
  const key = Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  const norm = (p: string) => {
    const bare = (windows ? p.replace(/\//g, "\\") : p).replace(/[\\/]+$/, "");
    return windows || platform === "darwin" ? bare.toLowerCase() : bare;
  };
  return (env[key] ?? "").split(windows ? ";" : ":").some((p) => p && norm(p) === norm(dir));
}

/**
 * Puts `dir` on the user's PATH for new terminals and agents: the user environment on Windows (not setx, which
 * cuts long values), a line in ~/.profile elsewhere. Only on the person's request.
 */
export async function addToUserPath(dir: string): Promise<void> {
  if (process.platform === "win32") {
    const ps = `$d = '${dir.replace(/'/g, "''")}'; $p = [Environment]::GetEnvironmentVariable('Path', 'User'); if (-not (($p -split ';') -contains $d)) { [Environment]::SetEnvironmentVariable('Path', ($(if ($p) { $p.TrimEnd(';') + ';' } else { '' }) + $d), 'User') }`;
    await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { windowsHide: true, timeout: 30_000 });
    return;
  }
  const profile = join(homedir(), ".profile");
  const line = `export PATH="${dir}:$PATH"  # rung`;
  const cur = await readFile(profile, "utf8").catch(() => "");
  if (!cur.includes(line)) await writeFile(profile, cur + (cur && !cur.endsWith("\n") ? "\n" : "") + line + "\n");
}
