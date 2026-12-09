// SPDX-License-Identifier: MIT
// The UI monkey: seeded random sequences of what a person does in the window, on a fake project (runTest.ts
// uiMonkey): every contributed command, the items of every view and their menus, code lenses, the status bar, the
// walkthrough, the Testing view, typing in .scl, .tags.st and test YAML (multi-cursor, undo, text pasted through the
// editor API, never the clipboard), files created, renamed, moved and deleted, git branch switches, settings,
// terminals closed, progress cancelled, dialogs answered at random, the fake bridge failing, slow or dying, and
// window reloads (VS Code ends; runTest.ts starts it again on the same folder and the monkey goes on).
//
// After every step: no error in the extension host log, no odd notification, no progress older than two minutes,
// no file outside the workspace changed. Every few steps, once things settle: the status bar says what is true,
// Problems equal rung lint, no rung process without its parent and at most one rung lsp, memory bounded.
//
//   RUNG_MONKEY_SEED / RUNG_MONKEY_STATE   set by runTest.ts      RUNG_SOAK=1   long runs
//   RUNG_MONKEY_REPLAY=<file>              replay its actions (a failing run writes <state>.actions.json)
//   RUNG_MONKEY_SHRINK=1                   with REPLAY: shrink to a minimal sequence that still fails the same way
import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import * as vscode from "vscode";
import type { RungExtensionApi } from "../../src/extension";
import { fixtureProcessFilter } from "../fixture";
import { Dialogs, file, lintDifferences, root, rungApi, sleep, waitFor } from "./helpers";

const REPO = process.env.RUNG_E2E_REPO!;
const OBJECTS = process.env.RUNG_E2E_OBJECTS!;
const SEED = Number(process.env.RUNG_MONKEY_SEED ?? 1);
const STATE = process.env.RUNG_MONKEY_STATE ?? join(dirname(OBJECTS), "state.json");
const SOAK = process.env.RUNG_SOAK === "1";
const STEPS = SOAK ? 160 : 24;
const REPLAY = process.env.RUNG_MONKEY_REPLAY;
const SHRINK = process.env.RUNG_MONKEY_SHRINK === "1";

// ------------------------------------------------------------------------------------------------ actions

type Arg = { t: "none" } | { t: "uri"; rel: string } | { t: "pos"; rel: string; line: number; ch: number } | { t: "tree"; view: string; path: string[] } | { t: "device" };
type Action = { n: number } & (
  | { k: "cmd"; id: string; arg: Arg }
  | { k: "click"; view: string; path: string[] }
  | { k: "lens"; index: number }
  | { k: "walkthrough" }
  | { k: "tests"; how: "runAll" | "runIn" | "cancel"; rel?: string }
  | { k: "open"; rel: string }
  | { k: "type"; text: string; cursors: [number, number][] }
  | { k: "paste"; text: string }
  | { k: "editor"; what: "undo" | "redo" | "save" | "saveAll" | "revert" | "format" | "close" }
  | { k: "create"; rel: string; text: string }
  | { k: "rename"; from: string; to: string }
  | { k: "delete"; rel: string; raw: boolean }
  | { k: "git"; branch: string }
  | { k: "chaos"; fail?: number; die?: number; slowMs?: number }
  | { k: "cancel" }
  | { k: "terminal"; all: boolean }
  | { k: "setting"; key: string; value: unknown }
  | { k: "reload" }
);

/** Contributed commands the monkey leaves alone: they change the PC outside the project on purpose (PATH, editor and
 * agent settings, Openness registration with administrator rights, agent modes) or only route keys of a webview. */
const EXCLUDED = new Set(["rung.installCommand", "rung.setup", "rung.env.fix", "rung.agentMode", "rung.tableKey"]);
/** Buttons the monkey never presses, for the same reason. */
const NEVER = /register|path|administrator/i;
const VIEWS = ["rung.project", "rung.plc", "rung.changes", "rung.activity", "rung.live", "rung.environment", "rung.usages", "rung.whyLive"] as const;
const SETTINGS: [string, unknown[]][] = [
  ["statusBar.enabled", [true, false]],
  ["codeLens.enabled", [true, false]],
  ["projectView.grouping", ["kind", "folder"]],
  ["projectView.showReadOnly", [true, false]],
  ["compileOnSave", [true, false]],
];
const TEXTS = [
  "\t#running := NOT #start;\n",
  "#undeclared := 1;",
  '"Fx_Global".ready := TRUE;\n',
  "IF #start THEN\n\t#speed := 5;\nEND_IF;\n",
  "END_FUNCTION_BLOCK\n",
  "    Lamp AT %Q0.0 : Bool;\n",
  "  - name: monkey\n    steps:\n      - cycle: 1\n",
  "ä€ Насос 🙂",
  "(*",
  "'",
  "\n\n",
  ":=",
  "VAR_INPUT\n  x : Int;\nEND_VAR\n",
  "x".repeat(300),
];

function rngOf(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ------------------------------------------------------------------------------------------------ the world

const relOf = (u: vscode.Uri) => relative(root(), u.fsPath).split("\\").join("/");

function workspaceFiles(dir = root()): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === ".git" || e.name === ".rung" || e.name === "node_modules") return [];
    return e.isDirectory() ? workspaceFiles(join(dir, e.name)) : [relative(root(), join(dir, e.name)).split("\\").join("/")];
  });
}
const editable = () => workspaceFiles().filter((f) => /\.(scl|db|udt|st|ya?ml|toml)$/.test(f));

interface Proc {
  pid: number;
  ppid: number;
  name: string;
  ws: number;
  cmd: string;
}

/** The processes of this checkout (rung lsp, bridges, rung watch) and every pid alive. */
function processes(): { mine: Proc[]; alive: Set<number> } {
  const r = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      "$all = Get-CimInstance Win32_Process; 'ALIVE ' + (($all | ForEach-Object { $_.ProcessId }) -join ','); $all | " + fixtureProcessFilter + " | ForEach-Object { '{0}|{1}|{2}|{3}|{4}' -f $_.ProcessId, $_.ParentProcessId, $_.Name, $_.WorkingSetSize, ($_.CommandLine -replace '[\\r\\n]+', ' ') }",
    ],
    { encoding: "utf8", windowsHide: true, env: { ...process.env, RUNG_REPO: REPO } },
  );
  const lines = (r.stdout ?? "").split(/\r?\n/).filter(Boolean);
  const alive = new Set((lines.find((l) => l.startsWith("ALIVE "))?.slice(6) ?? "").split(",").map(Number));
  const existing = new Set((process.env.RUNG_E2E_EXISTING_PIDS ?? "").split(",").map(Number));
  const mine = lines
    .filter((l) => !l.startsWith("ALIVE "))
    .map((l) => l.split("|"))
    .map(([pid, ppid, name, ws, ...cmd]) => ({ pid: Number(pid), ppid: Number(ppid), name: name!, ws: Number(ws), cmd: cmd.join("|") }))
    .filter(p => !existing.has(p.pid));
  return { mine, alive };
}

/** What lies outside the workspace and must not change: the test run's other folders, rung's own folders under the
 * profile, the agents' configs rung setup would write, the user PATH. */
function outside(): Map<string, string> {
  const out = new Map<string, string>();
  const seedDir = dirname(root());
  const base = dirname(seedDir);
  const walk = (dir: string, skip: (p: string) => boolean) => {
    if (!existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (skip(p)) continue;
      if (e.isDirectory()) walk(p, skip);
      else
        try {
          const s = statSync(p);
          out.set(p, `${s.size}:${s.mtimeMs}`);
        } catch {
          // gone meanwhile
        }
    }
  };
  // the e2e folder: other seeds' projects and this seed's folder, without the workspace, the fake TIA Portal
  // (objects.json), the monkey's state and VS Code's own user data and extensions folders
  walk(base, (p) => p === root() || /[\\/](user-[^\\/]*|extensions)$/.test(p) || (dirname(p) === seedDir && /\.json$/.test(p)) || /[\\/]state\.json/.test(p));
  // (%LOCALAPPDATA%\rung holds what the real bridge keeps on the PC with TIA Portal: other runs change it, the fake never)
  walk(join(process.env.APPDATA ?? "", "rung"), () => false);
  for (const f of [join(homedir(), ".codex", "config.toml"), join(homedir(), ".cursor", "mcp.json"), join(homedir(), ".gemini", "settings.json")])
    // other agents on the PC rewrite these files: only rung's own lines count
    if (existsSync(f)) out.set(f, readFileSync(f, "utf8").split(/\r?\n/).filter((l) => /rung/i.test(l)).join("\n"));
  const path = spawnSync("reg", ["query", "HKCU\\Environment", "/v", "Path"], { encoding: "utf8", windowsHide: true }).stdout ?? "";
  out.set("HKCU\\Environment\\Path", path.trim());
  return out;
}

function compareOutside(before: Map<string, string>, now: Map<string, string>): string[] {
  const out: string[] = [];
  for (const [k, v] of now) if (before.get(k) !== v) out.push(`outside the workspace ${before.has(k) ? "changed" : "appeared"}: ${k}`);
  for (const k of before.keys()) if (!now.has(k)) out.push(`outside the workspace removed: ${k}`);
  return out;
}

/** The extension host's log of this window. */
function hostLog(): string | undefined {
  const logs = join(process.env.RUNG_E2E_USERDIR ?? "", "logs");
  if (!existsSync(logs)) return undefined;
  const sessions = readdirSync(logs).sort();
  for (const s of sessions.reverse()) {
    const dir = join(logs, s);
    for (const w of readdirSync(dir).filter((x) => x.startsWith("window"))) {
      const f = join(dir, w, "exthost", "exthost.log");
      if (existsSync(f)) return f;
    }
  }
  return undefined;
}

// ------------------------------------------------------------------------------------------------ the monkey

interface State {
  seed: number;
  step: number;
  rng: number;
  actions: Action[];
  found: string[];
  done: boolean;
  reloads: number;
  messages: string[];
  outside?: [string, string][];
}

class Monkey {
  readonly d = new Dialogs();
  private answer = rngOf(1);
  /** progress notifications open now */
  readonly progress = new Map<number, { title: string; at: number; cancellable: boolean; cancel: vscode.CancellationTokenSource }>();
  /** actions that did not return within their time */
  readonly pending = new Map<number, { what: string; at: number; long: boolean }>();
  readonly messages = new Set<string>();
  private readonly restore: (() => void)[] = [];
  private logAt = 0;
  private callsSeen = 0;

  constructor(readonly api: RungExtensionApi) {}

  install(): void {
    this.d.install();
    this.d.fallback = {
      message: (c) => {
        const ok = (c.items as string[]).filter((b) => !NEVER.test(b));
        return this.answer() < 0.5 || !ok.length ? undefined : ok[Math.floor(this.answer() * ok.length)];
      },
      pick: (items, options) => {
        const real = items.filter((i) => i.kind !== vscode.QuickPickItemKind.Separator && !NEVER.test(i.label));
        if (this.answer() < 0.35 || !real.length) return undefined;
        if (options?.canPickMany) return real.filter(() => this.answer() < 0.5);
        return real[Math.floor(this.answer() * real.length)];
      },
      input: async (options) => {
        if (this.answer() < 0.35) return undefined;
        const v = ["PLC_1", '"Fx_Global".ready', "Fx_Motor", "", " ", "Neu_" + Math.floor(this.answer() * 100), "../außen", "x".repeat(200), "%Q0.0", "1.5"][Math.floor(this.answer() * 10)]!;
        // a value the box refuses cannot be entered: the person presses Esc in the end
        const why = await options?.validateInput?.(v);
        return why && (typeof why === "string" || (why as vscode.InputBoxValidationMessage).severity === vscode.InputBoxValidationSeverity.Error) ? undefined : v;
      },
      open: () => (this.answer() < 0.7 ? undefined : [file(pickOf(this.answer, editable()) ?? "rung.toml")]),
    };
    const w = vscode.window as unknown as Record<string, unknown>;
    const replace = (name: string, fn: unknown) => {
      const old = w[name];
      w[name] = fn;
      this.restore.push(() => (w[name] = old));
    };
    const withProgress = vscode.window.withProgress;
    let ids = 0;
    replace("withProgress", <R>(options: vscode.ProgressOptions, task: (p: vscode.Progress<{ message?: string; increment?: number }>, t: vscode.CancellationToken) => Thenable<R>) => {
      const id = ++ids;
      const cancel = new vscode.CancellationTokenSource();
      const title = options.title ?? "(untitled progress)";
      this.messages.add(`progress: ${title}`);
      this.progress.set(id, { title, at: Date.now(), cancellable: !!options.cancellable, cancel });
      return withProgress.call(vscode.window, options, (p, token) => {
        const sub = token.onCancellationRequested(() => cancel.cancel());
        return Promise.resolve(task(p, cancel.token)).finally(() => {
          sub.dispose();
          this.progress.delete(id);
        });
      });
    });
    replace("showSaveDialog", async (o?: vscode.SaveDialogOptions) => {
      this.d.calls.push({ kind: "openDialog", message: `save: ${o?.title ?? ""}`, items: [] });
      const ext = Object.values(o?.filters ?? {})[0]?.[0] ?? "txt";
      return this.answer() < 0.5 ? undefined : file(`monkey-out/saved-${Math.floor(this.answer() * 1000)}.${ext}`);
    });
    // a quick pick the extension builds itself goes through the real widget: typed into, then accepted or Esc
    const createQuickPick = vscode.window.createQuickPick;
    replace("createQuickPick", () => {
      const qp = createQuickPick.call(vscode.window);
      const show = qp.show.bind(qp);
      qp.show = () => {
        show();
        this.messages.add(`quick pick: ${qp.title ?? ""} ${qp.placeholder ?? ""}`.trim());
        const r = this.answer();
        setTimeout(() => {
          if (r < 0.3) qp.value = pickOf(this.answer, ["Fx", "PLC_1", "zz", ""])!;
          setTimeout(() => void vscode.commands.executeCommand(r < 0.6 ? "workbench.action.acceptSelectedQuickOpenItem" : "workbench.action.closeQuickOpen"), 150);
        }, 200);
      };
      return qp;
    });
  }

  uninstall(): void {
    for (const r of this.restore.reverse()) r();
    this.restore.length = 0;
    this.d.uninstall();
  }

  /** Dialogs of this step answer from their own stream: a replay of the step answers the same. */
  answersFor(n: number): void {
    this.answer = rngOf(SEED * 100_003 + n);
  }

  // ---------------------------------------------------------------------------------------------- generate

  async generate(r: () => number, n: number, reloadOk: boolean): Promise<Action> {
    const k = r() * 100;
    const ed = vscode.window.activeTextEditor;
    const files = editable();
    if (k < 26) {
      const ids = this.commands();
      const id = pickOf(r, ids)!;
      return { n, k: "cmd", id, arg: await this.argFor(r, id) };
    }
    if (k < 38) {
      const view = pickOf(r, VIEWS)!;
      const path = await this.treePath(r, view);
      if (path.length) {
        const menu = this.menuFor(view);
        if (r() < 0.5 && menu.length) {
          const it = await this.treeItem(view, path);
          const fits = menu.filter((m) => it && whenFits(m.when, it.contextValue));
          if (fits.length) return { n, k: "cmd", id: pickOf(r, fits)!.command, arg: { t: "tree", view, path } };
        }
        return { n, k: "click", view, path };
      }
    }
    if (k < 42 && ed) return { n, k: "lens", index: Math.floor(r() * 6) };
    if (k < 43) return { n, k: "walkthrough" };
    if (k < 47) {
      const tests = files.filter((f) => /\.test\.ya?ml$/.test(f));
      return { n, k: "tests", how: pickOf(r, ["runAll", "runIn", "cancel"] as const)!, ...(tests.length ? { rel: pickOf(r, tests)! } : {}) };
    }
    if (k < 55 || !ed) return { n, k: "open", rel: pickOf(r, files.filter((f) => r() < 0.6 || /\.(scl|st|ya?ml)$/.test(f))) ?? "rung.toml" };
    if (k < 66) {
      const cursors: [number, number][] = [];
      const count = r() < 0.25 ? 2 + Math.floor(r() * 3) : 1;
      for (let i = 0; i < count; i++) {
        const line = Math.floor(r() * ed.document.lineCount);
        cursors.push([line, Math.floor(r() * (ed.document.lineAt(line).text.length + 1))]);
      }
      return { n, k: "type", text: pickOf(r, TEXTS)!, cursors };
    }
    if (k < 69) return { n, k: "paste", text: pickOf(r, TEXTS)! + (r() < 0.3 ? String.fromCharCode(...Array.from({ length: 12 }, () => 32 + Math.floor(r() * 0x2000))) : "") };
    if (k < 78) return { n, k: "editor", what: pickOf(r, ["undo", "undo", "redo", "save", "save", "saveAll", "revert", "format", "close"] as const)! };
    if (k < 85) {
      const blocks = files.filter((f) => /^plc\/.*\.(scl|st)$/.test(f));
      const f = pickOf(r, blocks);
      const sub = r() * 4;
      if (sub < 1.2 || !f) {
        const name = `Neu_${Math.floor(r() * 1000)}`;
        const tags = r() < 0.3;
        return { n, k: "create", rel: tags ? `plc/PLC_1/tags/${name}.tags.st` : `plc/PLC_1/blocks/${pickOf(r, ["", "10_Drives/", "Ordner Ü/"])}${name}.scl`, text: tags ? "VAR_GLOBAL\n    Lamp AT %Q0.0 : Bool;\nEND_VAR\n" : `FUNCTION "${name}" : Void\nVERSION : 0.1\nBEGIN\n\t"Fx_Global".ready := TRUE;\nEND_FUNCTION\n` };
      }
      if (sub < 2.2) return { n, k: "rename", from: f, to: r() < 0.5 ? f.replace(/([^/]+)\.(scl|st)$/, (_m, b: string, e: string) => `${b}_neu.${e}`) : f.replace(/\/([^/]+)$/, "/verschoben/$1") };
      if (sub < 3) return { n, k: "delete", rel: f, raw: r() < 0.4 };
      return { n, k: "git", branch: r() < 0.5 ? "other" : "main" };
    }
    if (k < 88) return r() < 0.4 ? { n, k: "chaos" } : { n, k: "chaos", ...(r() < 0.5 ? { fail: 0.5 } : {}), ...(r() < 0.3 ? { die: 0.4 } : {}), ...(r() < 0.4 ? { slowMs: 1500 } : {}) };
    if (k < 91) return { n, k: "cancel" };
    if (k < 94) return { n, k: "terminal", all: r() < 0.3 };
    if (k < 97 || !reloadOk) {
      const [key, values] = pickOf(r, SETTINGS)!;
      return { n, k: "setting", key, value: pickOf(r, values) };
    }
    return { n, k: "reload" };
  }

  commands(): string[] {
    const pkg = vscode.extensions.getExtension("sa1ntsinner.rung-scl")!.packageJSON as { contributes: { commands: { command: string }[]; menus: { commandPalette: { command: string; when?: string }[] } } };
    // a command kept out of the palette is reached only from its own menus and tree items (the "click" and menu actions)
    const hidden = new Set(pkg.contributes.menus.commandPalette.filter((m) => m.when === "false").map((m) => m.command));
    return pkg.contributes.commands.map((c) => c.command).filter((c) => !EXCLUDED.has(c) && !hidden.has(c));
  }

  menuFor(view: string): { command: string; when: string }[] {
    const pkg = vscode.extensions.getExtension("sa1ntsinner.rung-scl")!.packageJSON as { contributes: { menus: Record<string, { command: string; when?: string }[]> } };
    return (pkg.contributes.menus["view/item/context"] ?? []).filter((m) => m.when?.includes(`view == ${view}`) && !EXCLUDED.has(m.command)) as { command: string; when: string }[];
  }

  /** What VS Code itself passes: nothing from the palette and view titles, the file from editor and explorer menus, the
   * element from a view item's menu. */
  async argFor(r: () => number, id: string): Promise<Arg> {
    const menus = (vscode.extensions.getExtension("sa1ntsinner.rung-scl")!.packageJSON as { contributes: { menus: Record<string, { command: string }[]> } }).contributes.menus;
    const inMenu = (m: string) => (menus[m] ?? []).some((x) => x.command === id);
    const ed = vscode.window.activeTextEditor;
    const kinds: (() => Promise<Arg> | Arg)[] = [() => ({ t: "none" })];
    if ((inMenu("editor/title") || inMenu("editor/context")) && ed?.document.uri.scheme === "file") kinds.push(() => ({ t: "uri", rel: relOf(ed.document.uri) }));
    if (inMenu("explorer/context")) kinds.push(() => ({ t: "uri", rel: pickOf(r, editable()) ?? "rung.toml" }));
    const view = VIEWS.find((v) => this.menuFor(v).some((m) => m.command === id));
    // a tree item's menu shows the command only where its `when` fits the item
    if (view)
      kinds.push(async () => {
        const path = await this.treePath(r, view);
        const it = await this.treeItem(view, path);
        return it && this.menuFor(view).some((m) => m.command === id && whenFits(m.when, it.contextValue)) ? { t: "tree", view, path } : { t: "none" };
      });
    return pickOf(r, kinds)!();
  }

  provider(view: string): vscode.TreeDataProvider<unknown> | undefined {
    const a = this.api as unknown as Record<string, unknown>;
    const name = { "rung.project": "project", "rung.plc": "plc", "rung.changes": "changes", "rung.activity": "activityView", "rung.live": "live", "rung.environment": "environment", "rung.usages": "usages", "rung.whyLive": "why" }[view]!;
    return a[name] as vscode.TreeDataProvider<unknown> | undefined;
  }

  async treePath(r: () => number, view: string): Promise<string[]> {
    const p = this.provider(view);
    if (!p?.getChildren) return [];
    const path: string[] = [];
    let parent: unknown;
    for (let depth = 0; depth < 5; depth++) {
      const kids = (await Promise.resolve(p.getChildren(parent as never)).catch(() => [])) ?? [];
      if (!kids.length) break;
      const c = pickOf(r, kids);
      const it = await p.getTreeItem(c as never);
      path.push(labelOf(it));
      parent = c;
      if (it.collapsibleState === vscode.TreeItemCollapsibleState.None || r() < 0.3) break;
    }
    return path;
  }

  /** The element at a label path (the tree may have changed since: then undefined). */
  async treeElement(view: string, path: string[]): Promise<{ element: unknown; item: vscode.TreeItem } | undefined> {
    const p = this.provider(view);
    let parent: unknown;
    let found: { element: unknown; item: vscode.TreeItem } | undefined;
    for (const label of path) {
      found = undefined;
      for (const c of (await Promise.resolve(p?.getChildren?.(parent as never)).catch(() => [])) ?? []) {
        const it = await p!.getTreeItem(c as never);
        if (labelOf(it) === label) {
          found = { element: c, item: it };
          break;
        }
      }
      if (!found) return undefined;
      parent = found.element;
    }
    return found;
  }

  async treeItem(view: string, path: string[]): Promise<vscode.TreeItem | undefined> {
    return (await this.treeElement(view, path))?.item;
  }

  // ---------------------------------------------------------------------------------------------- execute

  async resolve(a: Arg): Promise<unknown[]> {
    switch (a.t) {
      case "none":
        return [];
      case "uri":
        return [file(a.rel)];
      case "pos":
        return [file(a.rel), new vscode.Position(a.line, a.ch)];
      case "device":
        return ["PLC_1"];
      case "tree": {
        const e = await this.treeElement(a.view, a.path);
        return e ? [e.element] : [];
      }
    }
  }

  async run(a: Action): Promise<void> {
    const ed = vscode.window.activeTextEditor;
    switch (a.k) {
      case "cmd":
        await vscode.commands.executeCommand(a.id, ...(await this.resolve(a.arg)));
        return;
      case "click": {
        const it = await this.treeItem(a.view, a.path);
        // a link to a website would open the PC's browser
        const web = (it?.command?.arguments ?? []).some((x) => (x instanceof vscode.Uri && /^https?$/.test(x.scheme)) || (typeof x === "string" && /^https?:/.test(x)));
        if (it?.command && !web) await vscode.commands.executeCommand(it.command.command, ...(it.command.arguments ?? []));
        return;
      }
      case "lens": {
        if (!ed) return;
        const lenses = (await vscode.commands.executeCommand<vscode.CodeLens[]>("vscode.executeCodeLensProvider", ed.document.uri, 10)) ?? [];
        const lens = lenses.filter((l) => l.command && l.command.command)[a.index];
        if (lens?.command) await vscode.commands.executeCommand(lens.command.command, ...(lens.command.arguments ?? []));
        return;
      }
      case "walkthrough":
        await vscode.commands.executeCommand("workbench.action.openWalkthrough", "sa1ntsinner.rung-scl#rung.getStarted", false);
        return;
      case "tests":
        if (a.how === "runAll") await vscode.commands.executeCommand("testing.runAll");
        else if (a.how === "cancel") await vscode.commands.executeCommand("testing.cancelRun");
        else if (a.rel && existsSync(join(root(), a.rel))) await this.api.tests()?.runIn(file(a.rel));
        return;
      case "open":
        if (existsSync(join(root(), a.rel))) await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file(a.rel)), { preview: false });
        return;
      case "type": {
        if (!ed) return;
        const doc = ed.document;
        ed.selections = a.cursors.map(([l, c]) => {
          const line = Math.min(l, doc.lineCount - 1);
          const p = new vscode.Position(line, Math.min(c, doc.lineAt(line).text.length));
          return new vscode.Selection(p, p);
        });
        const before = doc.version;
        await vscode.commands.executeCommand("type", { text: a.text });
        // the window may not have the keyboard focus: then as the editor API types it
        if (doc.version === before) await ed.edit((e) => ed.selections.forEach((s) => e.replace(s, a.text)));
        return;
      }
      case "paste":
        if (ed) await ed.edit((e) => ed.selections.forEach((s) => e.replace(s, a.text)));
        return;
      case "editor":
        if (!ed && a.what !== "saveAll") return;
        if (a.what === "undo" || a.what === "redo") await vscode.commands.executeCommand(a.what);
        // an untitled document (rung: Report Issue) would open VS Code's own Save As dialog, which no stub reaches
        else if (a.what === "save") await (ed!.document.isUntitled ? undefined : ed!.document.save());
        else if (a.what === "saveAll") await saveDirty();
        else if (a.what === "revert") await vscode.commands.executeCommand("workbench.action.files.revert");
        else if (a.what === "close") await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
        else await vscode.commands.executeCommand("editor.action.formatDocument");
        return;
      case "create": {
        const w = new vscode.WorkspaceEdit();
        w.createFile(file(a.rel), { ignoreIfExists: true, contents: new TextEncoder().encode(a.text) });
        await vscode.workspace.applyEdit(w);
        return;
      }
      case "rename": {
        if (!existsSync(join(root(), a.from)) || existsSync(join(root(), a.to))) return;
        const w = new vscode.WorkspaceEdit();
        w.renameFile(file(a.from), file(a.to), { ignoreIfExists: true });
        await vscode.workspace.applyEdit(w);
        return;
      }
      case "delete": {
        if (!existsSync(join(root(), a.rel))) return;
        if (a.raw) rmSync(join(root(), a.rel), { force: true });
        else {
          const w = new vscode.WorkspaceEdit();
          w.deleteFile(file(a.rel), { ignoreIfNotExists: true });
          await vscode.workspace.applyEdit(w);
        }
        return;
      }
      case "git":
        git("add", "-A");
        git("commit", "-qm", `monkey ${a.n}`);
        git("checkout", "-q", a.branch);
        return;
      case "chaos": {
        const db = JSON.parse(readFileSync(OBJECTS, "utf8")) as Record<string, unknown>;
        const { fail, die, slowMs } = a;
        db.chaos = { ...(fail ? { fail } : {}), ...(die ? { die } : {}), ...(slowMs ? { slowMs } : {}) };
        writeFileSync(OBJECTS, JSON.stringify(db));
        return;
      }
      case "cancel":
        for (const p of this.progress.values()) if (p.cancellable) p.cancel.cancel();
        return;
      case "terminal":
        for (const t of a.all ? [...vscode.window.terminals] : vscode.window.terminals.slice(-1)) t.dispose();
        return;
      case "setting":
        await vscode.workspace.getConfiguration("rung").update(a.key, a.value, vscode.ConfigurationTarget.Global);
        return;
      case "reload":
        return;
    }
  }

  /** Runs an action; one that takes longer than a person waits is left running and looked at later. */
  async step(a: Action): Promise<void> {
    this.answersFor(a.n);
    const long = a.k === "cmd" && /^rung\.(simulate|watch\.start|watch\.toggle|traceRecord|live\.add|live\.table|discoverBehaviour|download)$/.test(a.id);
    const what = actionText(a);
    let finished = false;
    const done = this.run(a).then(
      () => (finished = true),
      (e: Error) => {
        finished = true;
        // a command that rejects shows VS Code's own error notification: a bug unless it is a cancelled pick
        if (!/Canceled|cancelled/i.test(String(e?.message ?? e))) this.problems.push(`${what} threw: ${e?.message ?? e}`);
      },
    );
    await Promise.race([done, sleep(30_000)]);
    if (!finished) {
      this.pending.set(a.n, { what, at: Date.now(), long });
      void done.then(() => this.pending.delete(a.n));
    }
  }

  readonly problems: string[] = [];

  // ---------------------------------------------------------------------------------------------- invariants

  /** After every step. */
  quick(before: Map<string, string>): string[] {
    const out = this.problems.splice(0);
    // the extension host log: errors of this window
    const log = hostLog();
    if (log) {
      const text = readFileSync(log, "utf8");
      const fresh = text.slice(this.logAt);
      this.logAt = text.length;
      for (const l of fresh.split(/\r?\n/)) if (/\[error\]/.test(l) && !KNOWN_HOST_NOISE.some((re) => re.test(l))) out.push(`extension host error: ${l.slice(0, 600)}`);
    }
    // notifications: each one says something, with buttons that say something, and none repeats itself in a burst
    const calls = this.d.calls.slice(this.callsSeen);
    this.callsSeen = this.d.calls.length;
    const seen = new Map<string, number>();
    for (const c of calls) {
      const text = `${c.kind}: ${c.message}${c.detail ? ` | ${c.detail}` : ""}`;
      this.messages.add(c.kind === "quickPick" ? `quick pick: ${c.message} [${(c.items as vscode.QuickPickItem[]).map((i) => i.label).join(" | ")}]` : `${text}${c.items.length ? ` [${(c.items as string[]).join(" | ")}]` : ""}`);
      if (c.kind === "info" || c.kind === "warning" || c.kind === "error") {
        if (!c.message.trim() || /\b(undefined|null|NaN)\b|\[object Object\]/.test(text)) out.push(`odd notification: ${text}`);
        if ((c.items as string[]).some((b) => !b?.trim())) out.push(`notification with an empty button: ${text}`);
        seen.set(text, (seen.get(text) ?? 0) + 1);
      }
    }
    for (const [t, n] of seen) if (n > 3) out.push(`the same notification ${n} times in one step: ${t}`);
    // progress that never ends
    for (const p of this.progress.values()) if (Date.now() - p.at > 120_000) out.push(`progress open for ${Math.round((Date.now() - p.at) / 1000)} s: ${p.title}`);
    for (const p of this.pending.values()) if (!p.long && Date.now() - p.at > 150_000) out.push(`an action never finished: ${p.what}`);
    out.push(...compareOutside(before, outside()));
    return out;
  }

  /** Waits for things to settle, then checks what must hold once they have. */
  async checkpoint(heap0: number): Promise<string[]> {
    const out: string[] = [];
    await waitFor("the window to settle", () => !this.progress.size && ![...this.pending.values()].some((p) => !p.long) && !["starting", "stopping"].includes(this.api.watch.status), 90_000, 250).catch(() => {
      out.push(`did not settle in 90 s: progress ${[...this.progress.values()].map((p) => p.title).join(", ") || "none"}; actions ${[...this.pending.values()].map((p) => p.what).join(", ") || "none"}; watch ${this.api.watch.status}`);
    });
    if (out.length) return out;
    // VS Code keeps a tab on a file deleted under it ("(deleted)"), and the language server the text it holds: that
    // is VS Code's way, so such tabs are closed, as a person would, before Problems are held against rung lint
    const gone = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => t.input instanceof vscode.TabInputText && t.input.uri.scheme === "file" && !existsSync(t.input.uri.fsPath));
    for (const t of gone) {
      if (t.isDirty) {
        await vscode.window.showTextDocument((t.input as vscode.TabInputText).uri, { preview: false });
        await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
      } else await vscode.window.tabGroups.close(t, true).then(undefined, () => undefined);
    }
    await saveDirty();
    await this.api.ws.reload();
    // the status bar says what is true
    const sb = this.api.statusBar;
    const want = vscode.workspace.getConfiguration("rung").get<boolean>("statusBar.enabled", true) && existsSync(join(root(), "rung.toml"));
    await waitFor("the status bar", () => sb.visible === want, 5000).catch(() => out.push(`status bar ${sb.visible ? "shown" : "hidden"}, but rung.statusBar.enabled and rung.toml say ${want ? "shown" : "hidden"}`));
    if (want && sb.visible) {
      const watching = this.api.watch.status === "running" || this.api.ws.watching;
      const conflicts = this.api.ws.conflicts.length;
      if (!watching && !/watch off/.test(sb.text)) out.push(`status bar "${sb.text}" while watch is not running`);
      if (watching && /watch off/.test(sb.text)) out.push(`status bar "${sb.text}" while watch runs`);
      if (conflicts && !sb.text.includes(`${conflicts} conflict`) && !/TIA Portal|rung · .*→|compiling|archiving|needs you|Openness/.test(sb.text)) out.push(`status bar "${sb.text}" leaves out ${conflicts} conflict(s)`);
      if (!conflicts && /conflict/.test(sb.text)) out.push(`status bar "${sb.text}" without a conflict in the workspace`);
      const online = this.api.online.online();
      if (/\$\(plug\)/.test(sb.text) !== online.length > 0) out.push(`status bar "${sb.text}", online PLCs: ${online.join(", ") || "none"}`);
    }
    // Problems equal rung lint, including a broken rung.toml.
    let last: string[] = [];
    // a buffer VS Code would not save (the file changed on disk meanwhile, a git switch) shows its own problems, and
    // those of the files that use it: VS Code's save conflict, which a person settles, so no comparison then
    const unsaved = vscode.workspace.textDocuments.some((d) => d.isDirty && d.uri.scheme === "file");
    if (!unsaved) await waitFor("Problems to equal rung lint", () => (last = lintDifferences()).length === 0, 20_000, 500).catch((e: Error) => {
      out.push(...(last.length ? last.map((l) => `Problems and rung lint differ: ${l}`) : [`comparing Problems with rung lint failed: ${e.message}`]));
      out.push(`  (documents open: ${vscode.workspace.textDocuments.filter((d) => d.uri.scheme === "file").map((d) => `${relOf(d.uri)}${d.isDirty ? "*" : ""}${existsSync(d.uri.fsPath) ? "" : " (deleted)"}`).join(", ")})`);
    });
    // processes: one language server, nothing whose parent is gone
    let procs = processes();
    await waitFor("one language server", () => (procs = processes()).mine.filter((p) => / lsp --stdio/.test(p.cmd) && p.ppid === process.pid).length <= 1, 15_000, 1000).catch(() => undefined);
    const servers = procs.mine.filter((p) => / lsp --stdio/.test(p.cmd) && p.ppid === process.pid);
    if (servers.length > 1) out.push(`${servers.length} rung language servers run: ${servers.map((p) => p.pid).join(", ")}`);
    for (const p of procs.mine) if (!procs.alive.has(p.ppid)) out.push(`orphan process ${p.pid} ${p.name}: ${p.cmd.slice(0, 200)}`);
    // memory
    const grown = (process.memoryUsage().heapUsed - heap0) / 1e6;
    if (grown > 400) out.push(`extension host heap grew by ${grown.toFixed(0)} MB`);
    for (const s of servers) if (s.ws > 1.5e9) out.push(`rung lsp uses ${(s.ws / 1e9).toFixed(1)} GB`);
    return out;
  }
}

/** Lines of the extension host log that are VS Code's own and say nothing about rung. */
const KNOWN_HOST_NOISE: RegExp[] = [];

const labelOf = (i: vscode.TreeItem) => (typeof i.label === "string" ? i.label : (i.label?.label ?? ""));
const pickOf = <T>(r: () => number, xs: readonly T[]): T | undefined => (xs.length ? xs[Math.floor(r() * xs.length)] : undefined);

/** A menu's when clause against an item's contextValue: view and viewItem terms; others are taken as true. */
function whenFits(when: string, ctx: string | undefined): boolean {
  for (const term of when.split("&&").map((t) => t.trim())) {
    const eq = /^viewItem == (.+)$/.exec(term);
    if (eq && ctx !== eq[1]) return false;
    const re = /^viewItem =~ \/(.+)\/$/.exec(term);
    if (re && !new RegExp(re[1]!).test(ctx ?? "")) return false;
  }
  return true;
}

function actionText(a: Action): string {
  const { n, k, ...rest } = a as Action & Record<string, unknown>;
  return `#${n} ${k} ${JSON.stringify(rest)}`;
}

function git(...args: string[]): void {
  spawnSync("git", ["-c", "user.name=monkey", "-c", "user.email=monkey@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: root(), windowsHide: true });
}

async function saveDirty(): Promise<void> {
  for (const doc of vscode.workspace.textDocuments) if (doc.isDirty && doc.uri.scheme === "file" && existsSync(doc.uri.fsPath)) await doc.save().then(undefined, () => undefined);
}

/** Every editor closed without a save prompt (closeAllEditors would ask about dirty and untitled ones). */
async function closeEverything(): Promise<void> {
  for (let i = 0; i < 60 && vscode.window.tabGroups.all.some((g) => g.tabs.length); i++) {
    const tab = vscode.window.tabGroups.all.flatMap((g) => g.tabs)[0]!;
    await vscode.window.tabGroups.close(tab, true).then(undefined, () => undefined);
    if (tab.isDirty) await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
  }
}

// ------------------------------------------------------------------------------------------------ the suite

describe("UI monkey", function () {
  this.timeout(0);
  let api: RungExtensionApi;
  let m: Monkey;

  before(async () => {
    api = await rungApi();
    m = new Monkey(api);
    m.install();
    await api.ws.reload();
    await waitFor("the language server's first problems", () => vscode.languages.getDiagnostics().length > 0 || undefined, 60_000).catch(() => undefined);
  });
  after(() => m.uninstall());

  if (REPLAY)
    it(`replays ${basename(REPLAY)}${SHRINK ? " and shrinks it" : ""}`, async () => {
      const actions = JSON.parse(readFileSync(REPLAY, "utf8")) as Action[];
      // one window: runTest.js starts no other after it
      writeFileSync(STATE, JSON.stringify({ done: true }));
      const pristine = join(dirname(STATE), "pristine");
      if (!existsSync(pristine)) cpSync(root(), pristine, { recursive: true });
      const objects0 = readFileSync(OBJECTS, "utf8");
      const outside0 = outside();
      const heap0 = process.memoryUsage().heapUsed;
      /** The failure of a sequence from a fresh project, or undefined. */
      const attempt = async (list: Action[]): Promise<string | undefined> => {
        await reset(api, pristine, objects0);
        await m.checkpoint(heap0); // settles, so the first step starts on a quiet window
        m.quick(outside0);
        for (const a of list) {
          if (a.k === "reload") continue;
          await m.step(a);
          await sleep(300);
          const q = m.quick(outside0);
          if (q.length) return q.join("\n");
        }
        return (await m.checkpoint(heap0)).join("\n") || undefined;
      };
      const first = await attempt(actions);
      console.log(`replay of ${actions.length} actions: ${first ?? "no failure"}`);
      if (!first || !SHRINK) {
        assert.equal(first, undefined);
        return;
      }
      const kind = (f: string | undefined) => f?.split("\n")[0]!.replace(/[\d.]+/g, "#").slice(0, 60);
      let list = actions.filter((a) => a.k !== "reload");
      // ddmin: drop chunks while the same kind of failure stays
      for (let chunks = 2; chunks <= list.length; ) {
        const size = Math.ceil(list.length / chunks);
        let smaller = false;
        for (let i = 0; i < list.length; i += size) {
          const without = [...list.slice(0, i), ...list.slice(i + size)];
          if (!without.length) continue;
          if (kind(await attempt(without)) === kind(first)) {
            list = without;
            chunks = Math.max(chunks - 1, 2);
            smaller = true;
            break;
          }
        }
        if (!smaller) {
          if (size === 1) break;
          chunks = Math.min(chunks * 2, list.length);
        }
      }
      writeFileSync(`${REPLAY}.min.json`, JSON.stringify(list, null, 1));
      assert.fail(`shrunk to ${list.length} actions (${REPLAY}.min.json): ${first}\n  ${list.map(actionText).join("\n  ")}`);
    });
  else
    it(`seed ${SEED}`, async () => {
      const state: State = existsSync(STATE)
        ? (JSON.parse(readFileSync(STATE, "utf8")) as State)
        : { seed: SEED, step: 0, rng: SEED, actions: [], found: [], done: false, reloads: 0, messages: [] };
      const before = state.outside ? new Map(state.outside) : outside();
      state.outside = [...before];
      // the rng's position is the number of draws so far: a fresh stream skipped forward
      const r = rngOf(state.rng);
      const heap0 = process.memoryUsage().heapUsed;
      const save = () => {
        state.messages = [...new Set([...state.messages, ...m.messages])].sort();
        mkdirSync(dirname(STATE), { recursive: true });
        writeFileSync(STATE, JSON.stringify(state, null, 1));
      };
      const fail = (found: string[]) => {
        state.found = found;
        state.done = true;
        save();
        writeFileSync(`${STATE}.actions.json`, JSON.stringify(state.actions, null, 1));
        assert.fail(`seed ${SEED} failed after ${state.actions.length} actions:\n  ${found.join("\n  ")}\nlast actions:\n  ${state.actions.slice(-12).map(actionText).join("\n  ")}\nreplay: RUNG_MONKEY_REPLAY=${STATE}.actions.json (RUNG_MONKEY_SHRINK=1 to shrink)`);
      };
      // what the window looks like after a start (and after a reload: the extension started again)
      let found = m.quick(before);
      if (found.length) fail(found);
      found = await m.checkpoint(heap0);
      if (found.length) fail(found);
      for (; state.step < STEPS; ) {
        // CI: one reload half way in odd seeds (a VS Code start costs seconds); soak: now and then
        const reloadOk = SOAK ? state.step > 3 : SEED % 2 === 1 && state.step === Math.floor(STEPS / 2) && state.reloads === 0;
        const a = !SOAK && reloadOk ? ({ n: state.step, k: "reload" } as Action) : await m.generate(r, state.step, reloadOk);
        state.step++;
        state.actions.push(a);
        if (a.k === "reload") {
          state.reloads++;
          // carry the rng: a fresh stream seeded with a draw of this one
          state.rng = Math.floor(r() * 2 ** 31);
          found = await m.checkpoint(heap0);
          if (found.length) fail(found);
          save();
          console.log(`seed ${SEED}: window reload after ${state.step} steps`);
          return;
        }
        await m.step(a);
        await sleep(SOAK ? 200 : 100);
        found = m.quick(before);
        if (!found.length && (state.step % 6 === 0 || state.step === STEPS)) found = await m.checkpoint(heap0);
        if (found.length) fail(found);
      }
      state.done = true;
      save();
      await closeEverything();
    });
});

/** Back to the project as it was: watch stopped, editors and terminals closed, files and the fake TIA Portal restored. */
async function reset(api: RungExtensionApi, pristine: string, objects: string): Promise<void> {
  await vscode.commands.executeCommand("testing.cancelRun");
  if (api.watch.status !== "stopped") await api.watch.stop();
  for (const t of vscode.window.terminals) t.dispose();
  await closeEverything();
  for (const k of SETTINGS.map(([k]) => k)) await vscode.workspace.getConfiguration("rung").update(k, undefined, vscode.ConfigurationTarget.Global);
  writeFileSync(OBJECTS, objects);
  git("checkout", "-qf", "main");
  // file by file: the language server watches plc/, so its folder cannot go
  const list = (dir: string, at = ""): string[] =>
    readdirSync(join(dir, at), { withFileTypes: true }).flatMap((e) => (e.name === ".git" ? [] : e.isDirectory() ? list(dir, join(at, e.name)) : [join(at, e.name)]));
  const want = new Set(list(pristine));
  for (const f of list(root())) if (!want.has(f)) rmSync(join(root(), f), { force: true });
  for (const f of want) {
    const text = readFileSync(join(pristine, f));
    const at = join(root(), f);
    if (!existsSync(at) || !readFileSync(at).equals(text)) {
      mkdirSync(dirname(at), { recursive: true });
      writeFileSync(at, text);
    }
  }
  await api.ws.reload();
  await api.lsp.restart();
  await sleep(1000);
}
