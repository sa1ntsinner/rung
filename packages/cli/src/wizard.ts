// SPDX-License-Identifier: BUSL-1.1
// rung setup: an interactive setup in the style of `graft init` / `npx skills add`: it checks the PC, asks which
// PLC platforms, AI agents, skills and editors to use, shows every file it would touch, and writes only after
// you confirm. --dry-run shows the plan, -y takes the defaults, --agents/--skills/--editors/--scope skip questions.
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, readFile, rm, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import * as p from "@clack/prompts";
import { LINKS, WorkspaceError, realProbes, runChecks, writeFileAtomic, type CheckItem } from "@rung/core";
import { bridgeExecutable, devPath, installKind, installRoot } from "./paths.js";
import { whitelistHere } from "./setup.js";
import type { Io } from "./common.js";

const run = promisify(execFile);

export type AgentId = "claude" | "codex" | "cursor" | "gemini" | "opencode" | "copilot" | "zed";
export type EditorId = "vscode" | "zed" | "neovim";
export type Platform = "tia" | "twincat" | "codesys";
export type Scope = "project" | "global";

export const AGENTS: Record<AgentId, { name: string; check: string }> = {
  claude: { name: "Claude Code", check: "claude" },
  codex: { name: "Codex CLI", check: "codex" },
  cursor: { name: "Cursor", check: "cursor" },
  gemini: { name: "Gemini CLI", check: "gemini" },
  opencode: { name: "OpenCode", check: "opencode" },
  copilot: { name: "GitHub Copilot (VS Code)", check: "vscode" },
  zed: { name: "Zed agent", check: "zed" },
};

export interface SkillInfo {
  name: string;
  description: string;
  dir: string;
  platforms: Platform[] | "all";
}

/** Skills that ship with rung (agents/claude-plugin/skills), with the platforms they are for. */
export function bundledSkills(env: Record<string, string | undefined>): SkillInfo[] {
  const root = [installRoot(env) && join(installRoot(env)!, "agents", "claude-plugin", "skills"), devPath("../../../agents/claude-plugin/skills")].find((d): d is string => !!d && existsSync(d));
  if (!root) return [];
  const siemens = new Set(["scl-craft", "lad-in-text", "rung-workflow", "rung-review", "plc-data-design", "plc-commissioning"]);
  return readdirSync(root)
    .filter((n) => existsSync(join(root, n, "SKILL.md")))
    .map((n) => {
      const text = readFileSync(join(root, n, "SKILL.md"), "utf8");
      const description = /^description:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? "";
      return { name: n, description, dir: join(root, n), platforms: n === "iec-st-portable" ? (["twincat", "codesys"] as Platform[]) : siemens.has(n) ? (["tia"] as Platform[]) : "all" };
    });
}

/** How agents start rung's MCP server: absolute paths, because a .cmd shim is not an executable for them. */
export function rungCommand(): { command: string; args: string[] } {
  const exe = process.execPath;
  if (/rung(\.exe)?$/i.test(exe)) return { command: exe, args: [] }; // the single-executable release
  // the VS Code extension's rung runs in VS Code's executable: agents start it through its `rung` command
  if (process.versions.electron && process.env.RUNG_HOME) {
    const shim = join(dirname(resolve(process.env.RUNG_HOME)), process.platform === "win32" ? "rung.cmd" : "rung");
    if (existsSync(shim)) return { command: shim, args: [] };
  }
  return { command: exe, args: [resolve(process.argv[1] ?? "")] };
}

export interface Choices {
  root: string;
  scope: Scope;
  platforms: Platform[];
  agents: AgentId[];
  skills: string[];
  editors: EditorId[];
}

export type Action =
  | { kind: "copy-skill"; skill: string; from: string; to: string }
  /** append: add to the array; an item whose JSON contains `marker` is rung's own and is replaced (and removed by --remove). */
  | { kind: "json"; file: string; path: string[]; value: unknown; why: string; append?: boolean; marker?: string }
  | { kind: "text"; file: string; content: string; why: string }
  | { kind: "toml-table"; file: string; table: string; body: string; why: string }
  | { kind: "run"; command: string; args: string[]; why: string; marketplace?: boolean; ignoreFailure?: boolean }
  | { kind: "note"; text: string }
  // what rung setup --remove does: the inverse of json, toml-table and copy-skill
  | { kind: "unset"; file: string; path: string[]; marker?: string; onlyKey?: boolean }
  | { kind: "drop-table"; file: string; table: string }
  | { kind: "remove-dir"; dir: string; skill: string };

/** Everything setup would do, without doing it. */
export function planSetup(c: Choices, env: Record<string, string | undefined>, home = homedir()): Action[] {
  const actions: Action[] = [];
  const mcp = rungCommand();
  const mcpArgs = [...mcp.args, "mcp", ...(c.scope === "project" ? [c.root] : [])];
  const skills = bundledSkills(env).filter((s) => c.skills.includes(s.name));
  const skillDirs = new Set<string>();
  const at = (proj: string, glob: string) => (c.scope === "project" ? join(c.root, proj) : join(home, glob));
  const quote = (word: string) => `"${word.replace(/"/g, '\\"')}"`;
  const hook = (protocol: string) => [mcp.command, ...mcp.args, "guard", `--${protocol}-hook`].map(quote).join(" ");
  // the guard hook's own flag marks rung's entry: a new setup replaces it, --remove takes it out
  const safety = (file: string, path: string[], value: unknown, why: string, append = true) => actions.push({ kind: "json", file, path, value, why, append, ...(append ? { marker: /--(claude|cursor|copilot)-hook/.exec(JSON.stringify(value))![0] } : {}) });
  for (const a of c.agents) {
    switch (a) {
      case "claude":
        skillDirs.add(at(".claude/skills", ".claude/skills"));
        if (c.scope === "project") actions.push({ kind: "json", file: join(c.root, ".mcp.json"), path: ["mcpServers", "rung"], value: { command: mcp.command, args: mcpArgs }, why: "Claude Code: rung MCP server for this project" });
        else {
          // claude mcp add refuses a name it has: a second setup (or a new rung) replaces the entry
          actions.push({ kind: "run", command: "claude", args: ["mcp", "remove", "--scope", "user", "rung"], why: "Claude Code: an older rung entry goes first", ignoreFailure: true });
          actions.push({ kind: "run", command: "claude", args: ["mcp", "add", "--scope", "user", "rung", "--", mcp.command, ...mcpArgs], why: "Claude Code: rung MCP server for all projects" });
        }
        break;
      case "codex":
        skillDirs.add(at(".agents/skills", ".codex/skills"));
        // Codex reads one config for every project: the server finds the workspace it is started in, never a fixed one
        actions.push({ kind: "toml-table", file: join(home, ".codex", "config.toml"), table: "mcp_servers.rung", body: `command = ${JSON.stringify(mcp.command)}\nargs = ${JSON.stringify([...mcp.args, "mcp"])}`, why: "Codex: rung MCP server (all projects)" });
        break;
      case "cursor":
        skillDirs.add(at(".agents/skills", ".cursor/skills"));
        actions.push({ kind: "json", file: at(".cursor/mcp.json", ".cursor/mcp.json"), path: ["mcpServers", "rung"], value: { command: mcp.command, args: mcpArgs }, why: "Cursor: rung MCP server" });
        break;
      case "gemini":
        skillDirs.add(at(".agents/skills", ".gemini/skills"));
        actions.push({ kind: "json", file: at(".gemini/settings.json", ".gemini/settings.json"), path: ["mcpServers", "rung"], value: { command: mcp.command, args: mcpArgs }, why: "Gemini CLI: rung MCP server" });
        break;
      case "opencode":
        skillDirs.add(at(".agents/skills", ".config/opencode/skills"));
        actions.push({ kind: "json", file: at("opencode.json", ".config/opencode/opencode.json"), path: ["mcp", "rung"], value: { type: "local", command: [mcp.command, ...mcpArgs] }, why: "OpenCode: rung MCP server" });
        break;
      case "copilot":
        skillDirs.add(at(".agents/skills", ".copilot/skills"));
        if (c.scope === "project") actions.push({ kind: "json", file: join(c.root, ".vscode", "mcp.json"), path: ["servers", "rung"], value: { type: "stdio", command: mcp.command, args: mcpArgs }, why: "GitHub Copilot in VS Code: rung MCP server" });
        else actions.push({ kind: "note", text: "GitHub Copilot: add the rung MCP server per project (rung setup in the project), VS Code has no user-wide MCP file." });
        break;
      case "zed":
        skillDirs.add(at(".agents/skills", ".agents/skills"));
        // Zed reads context servers from its settings; a project's own .zed/settings.json is plain JSON
        if (c.scope === "project") actions.push({ kind: "json", file: join(c.root, ".zed", "settings.json"), path: ["context_servers", "rung"], value: { command: mcp.command, args: mcpArgs, env: {} }, why: "Zed agent: rung MCP server for this project" });
        else actions.push({ kind: "note", text: `Zed agent: add to Zed's settings (zed: open settings): "context_servers": { "rung": { "command": ${JSON.stringify(mcp.command)}, "args": ${JSON.stringify(mcpArgs)} } }` });
        break;
    }
  }
  for (const agent of c.agents) {
    if (agent === "claude") {
      const file = at(".claude/settings.json", ".claude/settings.json");
      safety(file, ["hooks", "PreToolUse"], [{ matcher: "Bash|PowerShell|Write|Edit|MultiEdit|NotebookEdit", hooks: [{ type: "command", command: hook("claude") }] }], "Claude Code: PLC changes follow the agent mode the person chose");
    }
    if (agent === "cursor") {
      const file = at(".cursor/hooks.json", ".cursor/hooks.json");
      safety(file, ["version"], 1, "Cursor: guard hook version", false);
      safety(file, ["hooks", "beforeShellExecution"], [{ command: hook("cursor") }], "Cursor: PLC changes follow the agent mode the person chose");
    }
    if (agent === "copilot") {
      const file = at(".github/hooks/rung.json", ".copilot/hooks/rung.json");
      safety(file, ["version"], 1, "Copilot: guard hook version", false);
      safety(file, ["hooks", "preToolUse"], [{ type: "command", bash: hook("copilot"), powershell: "& " + hook("copilot") }], "Copilot: PLC changes follow the agent mode the person chose");
    }
  }
  for (const d of [...skillDirs].sort()) for (const s of skills) actions.push({ kind: "copy-skill", skill: s.name, from: s.dir, to: join(d, s.name) });

  for (const e of c.editors) {
    if (e === "vscode") {
      const vsix = [installRoot(env) && join(installRoot(env)!, "editors", "rung-scl.vsix"), devPath("../../../editors/vscode/rung-scl.vsix")].find((f): f is string => !!f && existsSync(f));
      // npm's rung carries no extension package: the Marketplace has the same one
      actions.push(vsix
        ? { kind: "run", command: "code", args: ["--install-extension", vsix, "--force"], why: "VS Code: install the rung extension" }
        : { kind: "run", command: "code", args: ["--install-extension", "sa1ntsinner.rung-scl"], why: "VS Code: install the rung extension", marketplace: true });
    }
    if (e === "zed") actions.push({ kind: "note", text: "Zed: Extensions → install rung (until it is listed: Install Dev Extension → the rung editors/zed folder, needs Rust via rustup). Guide: " + LINKS.rungEditors });
    if (e === "neovim") actions.push({ kind: "note", text: "Neovim: copy the lspconfig snippet from the editors guide: " + LINKS.rungEditors });
  }
  return actions;
}

/**
 * What rung setup --remove would do: each step of the setup plan undone, last first. A config file setup made
 * and nothing else uses goes; the person's own entries in shared files stay. Editors are left alone.
 */
export function planRemove(c: Choices, env: Record<string, string | undefined>, home = homedir()): Action[] {
  const out: Action[] = [];
  for (const a of planSetup({ ...c, editors: [] }, env, home).reverse()) {
    if (a.kind === "json") out.push({ kind: "unset", file: a.file, path: a.path, ...(a.marker ? { marker: a.marker } : {}), ...(a.path.at(-1) === "version" ? { onlyKey: true } : {}) });
    else if (a.kind === "toml-table") out.push({ kind: "drop-table", file: a.file, table: a.table });
    else if (a.kind === "copy-skill") out.push({ kind: "remove-dir", dir: a.to, skill: a.skill });
    else if (a.kind === "run" && a.command === "claude" && a.args[1] === "add") out.push({ kind: "run", command: "claude", args: ["mcp", "remove", "--scope", "user", "rung"], why: "Claude Code: rung MCP server removed", ignoreFailure: true });
  }
  return out;
}

/** Drops empty objects and arrays left on the path; true when the whole document is empty. */
function prune(node: Record<string, unknown>, path: string[]): boolean {
  if (path.length) {
    const child = node[path[0]!];
    if (child && typeof child === "object" && !Array.isArray(child) && prune(child as Record<string, unknown>, path.slice(1))) delete node[path[0]!];
    else if (Array.isArray(child) && !child.length) delete node[path[0]!];
  }
  return !Object.keys(node).length;
}

// ------------------------------------------------------------------ applying

async function readJson(file: string): Promise<Record<string, unknown>> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`${file} is not valid JSON; fix or remove it first`);
  }
}

async function copyDir(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true });
  for (const e of readdirSync(from, { withFileTypes: true })) {
    if (e.isDirectory()) await copyDir(join(from, e.name), join(to, e.name));
    else await writeFileAtomic(join(to, e.name), await readFile(join(from, e.name)));
  }
}

export async function applyAction(a: Action): Promise<string> {
  switch (a.kind) {
    case "copy-skill":
      await copyDir(a.from, a.to);
      return `skill ${a.skill} → ${a.to}`;
    case "json": {
      const doc = await readJson(a.file);
      let node: Record<string, unknown> = doc;
      for (const k of a.path.slice(0, -1)) {
        if (a.path[0] === "permission" && ["bash", "edit"].includes(k) && typeof node[k] === "string") node[k] = { "*": node[k] };
        const next = node[k] ??= {};
        if (typeof next !== "object" || next === null || Array.isArray(next)) throw new Error(`${a.file}: ${k} must be an object`);
        node = next as Record<string, unknown>;
      }
      const key = a.path[a.path.length - 1]!;
      if (a.append) {
        if (node[key] !== undefined && !Array.isArray(node[key])) throw new Error(`${a.file}: ${a.path.join(".")} must be an array`);
        const kept = ((node[key] ?? []) as unknown[]).filter((v) => !a.marker || !JSON.stringify(v).includes(a.marker));
        const values = [...kept, ...(a.value as unknown[])];
        node[key] = values.filter((v, i) => values.findIndex(other => JSON.stringify(other) === JSON.stringify(v)) === i);
      } else node[key] = a.value;
      await mkdir(dirname(a.file), { recursive: true });
      await writeFileAtomic(a.file, JSON.stringify(doc, null, 2) + "\n");
      return `${a.why} (${a.file})`;
    }
    case "text":
      await mkdir(dirname(a.file), { recursive: true });
      await writeFileAtomic(a.file, a.content);
      return `${a.why} (${a.file})`;
    case "toml-table": {
      const text = existsSync(a.file) ? await readFile(a.file, "utf8") : "";
      const header = `[${a.table}]`;
      const lines = text.split(/\r?\n/);
      const start = lines.findIndex((l) => l.trim().replace(/\s+/g, "") === header);
      let next: string;
      if (start < 0) next = (text ? text.replace(/\s*$/, "\n\n") : "") + `${header}\n${a.body}\n`;
      else {
        let end = start + 1;
        while (end < lines.length && !/^\s*\[/.test(lines[end]!)) end++;
        next = [...lines.slice(0, start), header, ...a.body.split("\n"), "", ...lines.slice(end)].join("\n");
      }
      await mkdir(dirname(a.file), { recursive: true });
      await writeFileAtomic(a.file, next);
      return `${a.why} (${a.file})`;
    }
    case "run": {
      const win = process.platform === "win32";
      try {
        await run(win ? "cmd.exe" : a.command, win ? ["/d", "/c", a.command, ...a.args] : a.args, { windowsHide: true, timeout: 120_000 });
      } catch (e) {
        if (a.ignoreFailure) return a.why;
        if (!a.marketplace) throw e;
        // code's own last words name the reason (offline: getaddrinfo ENOTFOUND marketplace.visualstudio.com)
        const { stderr = "", stdout = "" } = e as { stderr?: string; stdout?: string };
        const said = `${stderr}\n${stdout}`.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        const reason = said.find((l) => /ENOTFOUND|ETIMEDOUT|ECONNREFUSED|ECONNRESET|offline|network/i.test(l)) ?? said.at(-1);
        throw new Error(`VS Code could not download the rung extension from the Visual Studio Marketplace${reason ? ` (${reason})` : ""}. Check the internet connection and run rung setup again.`);
      }
      return a.why;
    }
    case "note":
      return a.text;
    case "unset": {
      if (!existsSync(a.file)) return `nothing to remove in ${a.file}`;
      const doc = await readJson(a.file);
      let node: Record<string, unknown> | undefined = doc;
      for (const k of a.path.slice(0, -1)) node = node?.[k] && typeof node[k] === "object" && !Array.isArray(node[k]) ? node[k] as Record<string, unknown> : undefined;
      const key = a.path[a.path.length - 1]!;
      if (!node || node[key] === undefined) return `nothing to remove in ${a.file}`;
      if (a.marker && Array.isArray(node[key])) node[key] = (node[key] as unknown[]).filter((v) => !JSON.stringify(v).includes(a.marker!));
      else if (!a.onlyKey || Object.keys(doc).length === 1) delete node[key];
      if (prune(doc, a.path.slice(0, -1).concat(a.marker ? [key] : []))) await unlink(a.file);
      else await writeFileAtomic(a.file, JSON.stringify(doc, null, 2) + "\n");
      return `removed ${a.path.join(".")} from ${a.file}`;
    }
    case "drop-table": {
      if (!existsSync(a.file)) return `nothing to remove in ${a.file}`;
      const lines = (await readFile(a.file, "utf8")).split(/\r?\n/);
      const start = lines.findIndex((l) => l.trim().replace(/\s+/g, "") === `[${a.table}]`);
      if (start < 0) return `nothing to remove in ${a.file}`;
      let end = start + 1;
      while (end < lines.length && !/^\s*\[/.test(lines[end]!)) end++;
      const rest = [...lines.slice(0, start), ...lines.slice(end)].join("\n").replace(/\n{3,}/g, "\n\n").replace(/\s*$/, "\n");
      if (rest.trim()) await writeFileAtomic(a.file, rest);
      else await unlink(a.file);
      return `removed [${a.table}] from ${a.file}`;
    }
    case "remove-dir":
      await rm(a.dir, { recursive: true, force: true });
      return `removed skill ${a.skill} (${a.dir})`;
  }
}

export function describeAction(a: Action): string {
  switch (a.kind) {
    case "copy-skill":
      return `copy skill ${a.skill} to ${a.to}`;
    case "json":
      return `set ${a.path.join(".")} in ${a.file} (${a.why})`;
    case "text":
      return `write ${a.file} (${a.why})`;
    case "toml-table":
      return `set [${a.table}] in ${a.file}`;
    case "run":
      return `run ${a.command} ${a.args.map((x) => (/\s/.test(x) ? JSON.stringify(x) : x)).join(" ")}${a.marketplace ? " (downloads the rung extension from the Visual Studio Marketplace)" : ""}`;
    case "note":
      return a.text;
    case "unset":
      return `remove ${a.path.join(".")} from ${a.file}`;
    case "drop-table":
      return `remove [${a.table}] from ${a.file}`;
    case "remove-dir":
      return `remove skill ${a.skill} (${a.dir})`;
  }
}

// ------------------------------------------------------------------ the interactive part

const list = (v: unknown) => (typeof v === "string" ? v.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean) : undefined);

/** A value setup does not know would leave its part out of the plan without a word: refuse it and list what fits. */
function checkChoices(v: Record<string, unknown>, env: Record<string, string | undefined>) {
  const known = (option: string, values: readonly string[], allowed: string) => {
    const bad = list(v[option])?.find((x) => !values.includes(x));
    if (bad) throw new WorkspaceError("BAD_ARGUMENT", `--${option} takes ${allowed}; not ${bad}`);
  };
  known("agents", Object.keys(AGENTS), Object.keys(AGENTS).join(", "));
  known("editors", ["vscode", "zed", "neovim"], "vscode, zed, neovim");
  known("platforms", ["tia", "twincat", "codesys"], "tia, twincat, codesys");
  const skills = bundledSkills(env).map((s) => s.name);
  if (v.skills !== "all") known("skills", skills, `all or skill names (${skills.join(", ")})`);
  if (v.scope !== undefined && !["project", "global"].includes(String(v.scope).toLowerCase())) throw new WorkspaceError("BAD_ARGUMENT", `--scope is project or global; not ${String(v.scope)}`);
}

export async function cmdSetupWizard(dir: string, v: Record<string, unknown>, io: Io): Promise<number> {
  checkChoices(v, io.env);
  const interactive = !v.yes && !!process.stdin.isTTY && !io.prompt;
  const env = io.env;
  const cancelled = (x: unknown): x is symbol => p.isCancel(x);
  if (v.remove) {
    // the undo: every agent (or those named) and every bundled skill, in the scope setup would pick
    const asked = typeof v.scope === "string" ? v.scope.toLowerCase() : undefined;
    const scope: Scope = asked === "global" || asked === "project" ? asked : existsSync(join(dir, "rung.toml")) ? "project" : "global";
    const actions = planRemove({ root: resolve(dir), scope, platforms: [], agents: (list(v.agents) as AgentId[] | undefined) ?? (Object.keys(AGENTS) as AgentId[]), skills: bundledSkills(env).map((s) => s.name), editors: [] }, env);
    const plan = summarizePlan(actions).map((l) => `• ${l}`).join("\n") || "nothing to do";
    if (v["dry-run"]) return io.stdout(`rung setup --remove would:\n${plan}\n`), 0;
    if (interactive) {
      p.note(plan, "rung setup --remove will");
      const ok = await p.confirm({ message: "Go ahead?" });
      if (cancelled(ok) || !ok) return p.cancel("Nothing was changed."), 1;
    }
    let failed = 0;
    for (const a of actions) {
      try { io.stdout(`✓ ${await applyAction(a)}\n`); }
      catch (e) { failed++; io.stderr(`✗ ${describeAction(a)}: ${(e as Error).message.split("\n")[0]}\n`); }
    }
    return failed ? 2 : 0;
  }
  if (interactive) p.intro("rung setup");
  const spin = interactive ? p.spinner() : null;
  spin?.start("Checking this PC");
  const checks: CheckItem[] = await runChecks(realProbes(env, (inventory) => whitelistHere(env, inventory), installKind(env)));
  spin?.stop("Checked this PC");
  const has = (id: string) => checks.find((c) => c.id === id)?.status === "ok";

  // platforms
  const platformDefault: Platform[] = (["tia", "twincat", "codesys"] as Platform[]).filter((x) => has(x));
  let platforms = (list(v.platforms) as Platform[] | undefined) ?? platformDefault;
  if (interactive && !v.platforms) {
    const r = await p.multiselect({
      message: "Which PLC platforms do you work with?",
      options: [
        { value: "tia", label: "Siemens TIA Portal", hint: has("tia") ? "installed" : "not installed" },
        { value: "twincat", label: "Beckhoff TwinCAT 3", hint: has("twincat") ? "installed" : "not installed" },
        { value: "codesys", label: "CODESYS", hint: has("codesys") ? "installed" : "not installed" },
      ],
      initialValues: platformDefault.length ? platformDefault : ["tia"],
      required: false,
    });
    if (cancelled(r)) return p.cancel("Nothing was changed."), 1;
    platforms = r as Platform[];
  }
  // what these platforms still need
  const needs = checks.filter((c) => c.status !== "ok" && c.fix && ((platforms.includes("tia") && ["tia", "openness", "openness-group", "whitelist", "plcsim"].includes(c.id)) || (platforms.includes("twincat") && c.id === "twincat") || (platforms.includes("codesys") && c.id === "codesys")));
  if (needs.length) {
    const text = needs.map((c) => `${c.name}: ${c.fix}${c.link ? `\n  ${c.link}` : ""}`).join("\n");
    if (interactive) p.note(text, "Still to install or set up");
    else io.stdout(`Still to install or set up:\n${text}\n\n`);
  }

  // agents
  const agentDefault = (Object.keys(AGENTS) as AgentId[]).filter((a) => has(AGENTS[a].check));
  let agents = (list(v.agents) as AgentId[] | undefined) ?? agentDefault;
  if (interactive && !v.agents) {
    const r = await p.multiselect({
      message: "Wire rung into which AI agents?",
      options: (Object.keys(AGENTS) as AgentId[]).map((a) => ({ value: a, label: AGENTS[a].name, hint: has(AGENTS[a].check) ? "found" : "not found" })),
      initialValues: agentDefault,
      required: false,
    });
    if (cancelled(r)) return p.cancel("Nothing was changed."), 1;
    agents = r as AgentId[];
  }

  // scope
  const asked = typeof v.scope === "string" ? v.scope.toLowerCase() : undefined;
  let scope: Scope = asked === "global" ? "global" : asked === "project" ? "project" : existsSync(join(dir, "rung.toml")) ? "project" : "global";
  if (interactive && !v.scope && agents.length) {
    const r = await p.select({
      message: "Where should agents get rung?",
      options: [
        { value: "project", label: `This workspace`, hint: dir },
        { value: "global", label: "All my projects", hint: "user-level agent config" },
      ],
      initialValue: scope,
    });
    if (cancelled(r)) return p.cancel("Nothing was changed."), 1;
    scope = r as Scope;
  }

  // skills
  const all = bundledSkills(env);
  const fits = (s: SkillInfo) => s.platforms === "all" || s.platforms.some((x) => platforms.includes(x));
  let skills = v.skills === "all" ? all.map((s) => s.name) : (list(v.skills) ?? all.filter(fits).map((s) => s.name));
  if (interactive && !v.skills && agents.length) {
    const r = await p.multiselect({
      message: "Which skills should the agents get?",
      options: all.map((s) => ({ value: s.name, label: s.name, hint: s.description.replace(/^Use (when|for|before) /i, "").slice(0, 70) })),
      initialValues: all.filter(fits).map((s) => s.name),
      required: false,
    });
    if (cancelled(r)) return p.cancel("Nothing was changed."), 1;
    skills = r as string[];
  }

  // editors
  const editorDefault = (["vscode", "zed"] as EditorId[]).filter((e) => checks.find((c) => c.id === e)?.status === "warn");
  let editors = (list(v.editors) as EditorId[] | undefined) ?? editorDefault;
  if (interactive && !v.editors) {
    const r = await p.multiselect({
      message: "Set up rung in which editors?",
      options: [
        { value: "vscode", label: "VS Code", hint: checks.find((c) => c.id === "vscode")?.detail ?? "not installed" },
        { value: "zed", label: "Zed", hint: checks.find((c) => c.id === "zed")?.detail ?? "not installed" },
        { value: "neovim", label: "Neovim", hint: has("neovim") ? "found" : "not installed" },
      ],
      initialValues: editorDefault,
      required: false,
    });
    if (cancelled(r)) return p.cancel("Nothing was changed."), 1;
    editors = r as EditorId[];
  }

  const actions = planSetup({ root: resolve(dir), scope, platforms, agents, skills, editors }, env);
  const plan = summarizePlan(actions).map((l) => `• ${l}`).join("\n") || "nothing to do";
  if (v["dry-run"]) {
    io.stdout(`rung setup would:\n${plan}\n`);
    return 0;
  }
  if (interactive) {
    p.note(plan, "rung setup will");
    const ok = await p.confirm({ message: "Go ahead?" });
    if (cancelled(ok) || !ok) return p.cancel("Nothing was changed."), 1;
  }
  let failed = 0;
  for (const a of actions) {
    try {
      const done = await applyAction(a);
      if (interactive) p.log.success(done);
      else io.stdout(`✓ ${done}\n`);
    } catch (e) {
      failed++;
      const msg = `${describeAction(a)}: ${(e as Error).message.split("\n")[0]}`;
      if (interactive) p.log.error(msg);
      else io.stderr(`✗ ${msg}\n`);
    }
  }
  if (interactive) p.outro(failed ? `Done with ${failed} problem(s).` : "Done. rung check shows the state any time.");
  return failed ? 2 : 0;
}

/** The plan as a person reads it: skill copies grouped per folder. */
export function summarizePlan(actions: Action[]): string[] {
  const out: string[] = [];
  const skillsByDir = new Map<string, string[]>();
  for (const a of actions) if (a.kind === "copy-skill") skillsByDir.set(dirname(a.to), [...(skillsByDir.get(dirname(a.to)) ?? []), a.skill]);
  for (const a of actions) if (a.kind !== "copy-skill") out.push(describeAction(a));
  for (const [d, names] of skillsByDir) out.push(`copy ${names.length} skill${names.length === 1 ? "" : "s"} to ${d} (${names.join(", ")})`);
  return out;
}
