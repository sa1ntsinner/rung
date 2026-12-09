// SPDX-License-Identifier: BUSL-1.1
// Where rung finds its companion files: environment override, the installed layout next to rung.exe,
// or the source tree during development.
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Folder of an installed rung (rung.exe single executable or bundled rung.cjs), if any. */
export function installRoot(env: Record<string, string | undefined> = process.env, argv1 = process.argv[1]): string | undefined {
  if (env.RUNG_HOME) return env.RUNG_HOME;
  const exe = basename(process.execPath).toLowerCase();
  // VS Code's executable running rung.cjs as Node.js (the extension's rung) is not a single executable application
  if (exe !== "node.exe" && exe !== "node" && !process.versions.electron) return dirname(process.execPath); // single executable application
  // npm on Linux and macOS starts rung.cjs through a link named rung in its bin folder
  const script = argv1 && realpathOr(argv1);
  if (script && /rung\.c?js$/i.test(script)) return dirname(script);
  return undefined;
}

/** How this rung was installed, so a hint can name the way the user got it. */
export function installKind(env: Record<string, string | undefined> = process.env, argv1 = process.argv[1]): "exe" | "npm" | "vscode" | "source" {
  const root = installRoot(env, argv1);
  if (!root) return "source";
  if (/[\\/]node_modules[\\/]/.test(root)) return "npm";
  if (/sa1ntsinner\.rung-scl/i.test(root)) return "vscode";
  return "exe";
}

function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export function devPath(rel: string): string | undefined {
  try {
    return fileURLToPath(new URL(rel, import.meta.url));
  } catch {
    return undefined; // bundled build: import.meta.url is not available
  }
}

/** Start this CLI from a source checkout, installed bundle, or single executable. */
export function rungCommand(args: string[], env: Record<string, string | undefined> = process.env): { command: string; args: string[]; env?: Record<string, string> } {
  const electron = !!process.versions.electron;
  const sea = !electron && !/node(\.exe)?$/i.test(process.execPath);
  const root = installRoot(env);
  const entry = sea ? undefined : root && existsSync(join(root, "rung.cjs")) ? join(root, "rung.cjs") : devPath("../dist/index.js");
  return { command: process.execPath, args: [...(entry ? [entry] : []), ...args], ...(electron ? { env: { ELECTRON_RUN_AS_NODE: "1" } } : {}) };
}

export type TiaVersion = "V18" | "V19" | "V20" | "V21";

/** The TIA Portal a version names (a project's tiaVersion, --tia); V20 when it names none. */
export function tiaOf(v: unknown): TiaVersion {
  return v === "V18" || v === "V19" || v === "V21" ? v : "V20";
}

/** The TIA Portal a project file belongs to, by its extension (.ap18, .ap19, .ap20, .ap21). */
export function tiaOfProject(path: string): TiaVersion | undefined {
  const m = /\.ap(18|19|20|21)$/i.exec(path);
  return m ? (`V${m[1]}` as TiaVersion) : undefined;
}

export function bridgeExecutable(env: Record<string, string | undefined>, tia: TiaVersion = "V20"): string {
  const name = `rung-bridge-${tia.toLowerCase()}.exe`;
  const root = installRoot(env);
  const candidates = [
    root && join(root, "bridge", name),
    devPath(`../../../bridge/src/Rung.Bridge.${tia}/bin/Release/net48/${name}`),
  ].filter((p): p is string => !!p);
  return driveUpper(candidates.find((p) => existsSync(p)) ?? candidates[0] ?? name);
}

/**
 * C:\ for c:\: VS Code hands its paths over with a lower-case drive letter, and TIA Portal's Openness whitelist compares
 * the bridge's path with the registered one by case, so a bridge started as c:\... asks "Openness access" again.
 */
export const driveUpper = (p: string) => p.replace(/^([a-z]):/, (_, d: string) => `${d.toUpperCase()}:`);

export function agentsTemplatePath(env: Record<string, string | undefined> = process.env): string | undefined {
  const root = installRoot(env);
  return [root && join(root, "AGENTS.template.md"), devPath("../../../agents/AGENTS.template.md")].find((p): p is string => !!p && existsSync(p));
}
export function onlineExecutable(env: Record<string, string | undefined>): string {
  if (env.RUNG_ONLINE_HOST) return env.RUNG_ONLINE_HOST;
  const root = installRoot(env);
  const candidates = [root && join(root, "bridge", "rung-online.exe"),
    devPath("../../../bridge/src/Rung.Online/bin/Release/net10.0/rung-online.dll"),
    devPath("../../../bridge/src/Rung.Online/bin/Debug/net10.0/rung-online.dll")].filter((p): p is string => !!p);
  return candidates.find(p => existsSync(p)) ?? candidates[0] ?? "rung-online.exe";
}
