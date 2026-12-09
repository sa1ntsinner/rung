// SPDX-License-Identifier: BUSL-1.1
// rung setup and rung agent-mode for every supported agent, in throwaway home folders only: what they write is
// what each agent reads, a second run changes nothing, and a reset leaves the store as it was.
import { describe, it, expect } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { parse } from "smol-toml";
import { agentModesPath, defaultConfig, saveConfig } from "@rung/core";
import { guardHook } from "../src/guard.js";
import { AGENTS, applyAction, bundledSkills, planRemove, planSetup, type Action, type AgentId, type Scope } from "../src/wizard.js";
import { main } from "../src/main.js";

const tmp = (name: string) => mkdtempSync(join(tmpdir(), `rung-setup-${name}-`));

/** Every file under dir with its bytes. */
function files(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[relative(dir, p).replace(/\\/g, "/")] = readFileSync(p, "utf8");
    }
  };
  if (existsSync(dir)) walk(dir);
  return out;
}

/** Applies a plan the way setup does, but never runs another program (claude mcp add is checked as a plan). */
async function apply(actions: Action[]) {
  for (const a of actions) if (a.kind !== "run") await applyAction(a);
}

const skills = bundledSkills({}).map((s) => s.name);

describe("rung setup for every agent", () => {
  const agents = Object.keys(AGENTS) as AgentId[];
  it.each(agents.flatMap((agent) => (["project", "global"] as Scope[]).map((scope) => [agent, scope] as const)))("%s, %s scope: writes only inside the project and the temp home, and a second run changes nothing", async (agent, scope) => {
    const root = tmp("root"), home = tmp("home");
    const plan = planSetup({ root, scope, platforms: ["tia"], agents: [agent], skills, editors: [] }, {}, home);
    for (const a of plan) if ("file" in a) expect([root, home].some((d) => !relative(d, a.file).startsWith("..")), a.file).toBe(true);
    for (const a of plan) if (a.kind === "copy-skill") expect([root, home].some((d) => !relative(d, a.to).startsWith("..")), a.to).toBe(true);
    await apply(plan);
    const once = { root: files(root), home: files(home) };
    await apply(planSetup({ root, scope, platforms: ["tia"], agents: [agent], skills, editors: [] }, {}, home));
    expect({ root: files(root), home: files(home) }).toEqual(once);
    // every JSON and TOML file it wrote is one the agent can read
    for (const [dir, written] of [[root, once.root], [home, once.home]] as const) for (const name of Object.keys(written)) {
      if (name.endsWith(".json")) expect(() => JSON.parse(written[name]!), join(dir, name)).not.toThrow();
      if (name.endsWith(".toml")) expect(() => parse(written[name]!), join(dir, name)).not.toThrow();
    }
  });

  it("Claude Code for all projects replaces an older rung entry instead of failing on it", () => {
    const plan = planSetup({ root: tmp("root"), scope: "global", platforms: [], agents: ["claude"], skills: [], editors: [] }, {}, tmp("home"));
    const runs = plan.filter((a): a is Extract<Action, { kind: "run" }> => a.kind === "run").map((a) => [a.command, ...a.args.slice(0, 5)].join(" "));
    expect(runs).toEqual(["claude mcp remove --scope user rung", "claude mcp add --scope user rung"]);
    expect(plan.find((a) => a.kind === "run" && a.args[1] === "remove")).toMatchObject({ ignoreFailure: true });
  });

  it("Codex gets a server that finds the workspace it starts in, as TOML Codex parses", async () => {
    const root = tmp("root"), home = tmp("home");
    await apply(planSetup({ root, scope: "project", platforms: [], agents: ["codex"], skills: [], editors: [] }, {}, home));
    const config = parse(readFileSync(join(home, ".codex", "config.toml"), "utf8")) as { mcp_servers: { rung: { command: string; args: string[] } } };
    expect(config.mcp_servers.rung.command).toBe(process.execPath);
    expect(config.mcp_servers.rung.args.at(-1)).toBe("mcp");
    expect(statSync(config.mcp_servers.rung.command).isFile()).toBe(true);
  });
});

describe("rung setup --remove", () => {
  const agents = Object.keys(AGENTS) as AgentId[];
  it.each(agents.flatMap((agent) => (["project", "global"] as Scope[]).map((scope) => [agent, scope] as const)))("%s, %s scope: takes out what setup wrote and keeps the person's own settings", async (agent, scope) => {
    const root = tmp("root"), home = tmp("home");
    // the person's own entries in the files setup shares with them
    const own: Record<string, string> = {
      [join(root, ".mcp.json")]: JSON.stringify({ mcpServers: { mine: { command: "x" } } }),
      [join(root, ".claude", "settings.json")]: JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "mine" }] }] } }),
      [join(home, ".codex", "config.toml")]: 'model = "o4"\n',
      [join(home, ".gemini", "settings.json")]: JSON.stringify({ theme: "dark" }),
    };
    for (const [file, text] of Object.entries(own)) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); }
    const before = { root: files(root), home: files(home) };
    const choices = { root, scope, platforms: ["tia"] as const, agents: [agent], skills, editors: [] };
    await apply(planSetup({ ...choices, platforms: ["tia"] }, {}, home));
    const removal = planRemove({ ...choices, platforms: ["tia"] }, {}, home);
    await apply(removal);
    const after = { root: files(root), home: files(home) };
    // JSON is rewritten with its own indentation: compare what it says
    const read = (x: Record<string, string>) => Object.fromEntries(Object.entries(x).map(([k, v]) => [k, k.endsWith(".json") ? JSON.parse(v) : v]));
    expect({ root: read(after.root), home: read(after.home) }).toEqual({ root: read(before.root), home: read(before.home) });
    // a second removal changes nothing
    await apply(planRemove({ ...choices, platforms: ["tia"] }, {}, home));
    expect({ root: files(root), home: files(home) }).toEqual(after);
  });

  it("Claude Code for all projects is removed with claude mcp remove", () => {
    const plan = planRemove({ root: tmp("root"), scope: "global", platforms: [], agents: ["claude"], skills: [], editors: [] }, {}, tmp("home"));
    expect(plan.filter((a) => a.kind === "run")).toEqual([expect.objectContaining({ command: "claude", args: ["mcp", "remove", "--scope", "user", "rung"], ignoreFailure: true })]);
  });

  it("is an option of rung setup: --dry-run shows the plan and writes nothing", async () => {
    const root = tmp("root");
    await saveConfig(root, defaultConfig("fixture.ap20", "V20", "", ["PLC_1"]));
    const out: string[] = [];
    const io = { cwd: root, env: { HOME: tmp("home"), USERPROFILE: tmp("home") }, stdout: (t: string) => out.push(t), stderr: () => {} };
    expect(await main(["setup", "--remove", "--dry-run", "--agents", "claude", "--scope", "project"], io)).toBe(0);
    expect(out.join("")).toContain(`rung setup --remove would:`);
    expect(out.join("")).toContain(`remove mcpServers.rung from ${join(root, ".mcp.json")}`);
    expect(existsSync(join(root, ".mcp.json"))).toBe(false);
  });
});

describe("the Claude Code hook", () => {
  it("covers every Claude tool that edits a file, and replaces an older rung hook instead of adding a second", async () => {
    const root = tmp("root");
    const settings = join(root, ".claude", "settings.json");
    mkdirSync(dirname(settings), { recursive: true });
    const old = { matcher: "Bash|PowerShell|Write|Edit", hooks: [{ type: "command", command: '"node" "C:/old/rung.js" "guard" "--claude-hook"' }] };
    const other = { matcher: "Bash", hooks: [{ type: "command", command: "mine" }] };
    writeFileSync(settings, JSON.stringify({ hooks: { PreToolUse: [other, old] } }));
    await apply(planSetup({ root, scope: "project", platforms: [], agents: ["claude"], skills: [], editors: [] }, {}, tmp("home")));
    const hooks = JSON.parse(readFileSync(settings, "utf8")).hooks.PreToolUse as { matcher: string }[];
    expect(hooks).toHaveLength(2);
    expect(hooks[0]).toEqual(other);
    expect(hooks[1]!.matcher.split("|").sort()).toEqual(["Bash", "Edit", "MultiEdit", "NotebookEdit", "PowerShell", "Write"]);
  });

  it.each(["MultiEdit", "NotebookEdit"])("refuses %s on the agent-mode store", (tool) => {
    const input = tool === "MultiEdit" ? { file_path: "C:/Users/x/AppData/Roaming/rung/agent-modes.toml", edits: [] } : { notebook_path: "C:/Users/x/AppData/Roaming/rung/agent-modes.toml", new_source: "" };
    expect(guardHook({ tool_name: tool, tool_input: input }, "claude")).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
  });
});

describe("rung agent-mode", () => {
  it("a reset leaves the store as it was before the mode was set", async () => {
    const parent = tmp("modes");
    const root = join(parent, "workspace");
    await saveConfig(root, defaultConfig("fixture.ap20", "V20", "", ["PLC_1"]));
    const env = { APPDATA: join(parent, "settings"), XDG_CONFIG_HOME: join(parent, "settings") };
    const io = { cwd: root, env, stdout: () => {}, stderr: () => {}, prompt: async (q: string) => /PLC_1/.test(q) ? "PLC_1" : "workspace" };
    expect(await main(["agent-mode", "ask"], io)).toBe(0);
    expect(await main(["agent-mode", "auto", "--plc", "PLC_1", "--actions", "download"], io)).toBe(0);
    expect(readFileSync(agentModesPath(env), "utf8")).toContain("mode");
    expect(await main(["agent-mode", "reset", "--plc", "PLC_1"], io)).toBe(0);
    expect(await main(["agent-mode", "reset"], io)).toBe(0);
    expect(parse(readFileSync(agentModesPath(env), "utf8"))).toEqual({});
  });
});
