// SPDX-License-Identifier: MIT
// VS Code extension for rung: language client, rung sidebar (Project, PLC), status bar, CodeLens and commands.
// Every action runs the rung CLI (setting rung.command); workspace files are only read here.
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import * as vscode from "vscode";
import { BlockCodeLens } from "./codelens";
import { LadderPanel } from "./ladder/panel";
import { DeclarationsPanel } from "./declarations/panel";
import { TracePanel } from "./trace/panel";
import { UDT_TABLE, UdtTableEditor } from "./declarations/udtEditor";
import { TEST_TABLE, TestTableEditor } from "./tests/testEditor";
import type { RungTests } from "./testing";
import type { DeclarationsSession } from "./declarations/session";
import { UsagesView } from "./views/usagesView";
import { registerCommands } from "./commands";
import { Args } from "./core/args";
import { plcReadOnly } from "./core/rungToml";
import { addToUserPath, chooseRung, installBundledRung, onPath, rungVersion, versionDir } from "./bundled";
import { buildInvocation, findExecutable } from "./core/exec";
import { isFile, isFileOnPath } from "./workspace";
import { Lsp } from "./lsp";
import { Monitor } from "./monitor";
import { OnlineMonitor } from "./online";
import { Output } from "./output";
import { CompileProblems } from "./problems";
import { RungCli } from "./runner/cli";
import { TerminalPool } from "./runner/terminal";
import { WatchController } from "./runner/watch";
import { readSettings } from "./settings";
import { StatusBar } from "./statusBar";
import { AgentMode } from "./agentMode";
import { Activity } from "./core/activity";
import { OwnerEvents } from "./ownerEvents";
import { ActivityView } from "./views/activityView";
import { ChangesView } from "./views/changesView";
import { registerTests } from "./testing";
import { registerDebug } from "./debug";
import { WhyView } from "./views/whyView";
import { LiveView } from "./views/liveView";
import { LiveAccess } from "./liveAccess";
import { registerLiveCpuCommands } from "./liveMutation";
import { ObjectDecorations, ProjectView } from "./views/projectView";
import { PlcView } from "./views/plcView";
import { EnvironmentView, FIXES, type CheckItem } from "./views/environmentView";
import { RungWorkspace } from "./workspace";
import { clipboard } from "./clipboard";

let lsp: Lsp | undefined;
/** the test explorer, once the workspace has one (the test table runs its cases through it) */
let testsRef: RungTests | undefined;

/** Returned by activate(): the pieces the integration tests (test-e2e) look at. Not a stable API. */
export interface RungExtensionApi {
  /** what the extension copied (in memory under the e2e suites) */
  clipboard: typeof clipboard;
  ws: RungWorkspace;
  cli: RungCli;
  watch: WatchController;
  online: OnlineMonitor;
  problems: CompileProblems;
  project: ProjectView;
  plc: PlcView;
  environment: EnvironmentView;
  monitor: Monitor;
  statusBar: StatusBar;
  activity: Activity;
  changes: ChangesView;
  decorations: ObjectDecorations;
  lsp: Lsp;
  usages: UsagesView;
  /** the declarations panel, if open: its model and a way in for the view's messages */
  declarations: () => DeclarationsPanel | undefined;
  trace: () => TracePanel | undefined;
  /** the UDT tables open, by document */
  udtTables: Map<string, DeclarationsSession>;
  /** the test tables open, by document */
  testTables: typeof TestTableEditor.tables;
  tests: () => RungTests | undefined;
  why: import("./views/whyView").WhyView;
  live: import("./views/liveView").LiveView;
}

export async function activate(context: vscode.ExtensionContext): Promise<RungExtensionApi> {
  const out = new Output();
  const ws = new RungWorkspace(out);
  const terminals = new TerminalPool();
  const cli = new RungCli(ws, out, terminals);
  const watch = new WatchController(ws, cli, out);
  const online = new OnlineMonitor(ws, cli);
  const problems = new CompileProblems(ws);
  lsp = new Lsp(ws, cli, out);
  context.subscriptions.push(out, ws, terminals, cli, watch, online, problems, lsp);
  registerDebug(context, ws, cli);
  const why = new WhyView(ws, cli);
  const access = new LiveAccess(ws, context.secrets);
  const live = new LiveView(ws, cli, context.workspaceState, lsp, access);
  context.subscriptions.push(why, live);

  await ws.start(context.workspaceState);
  context.subscriptions.push(
    vscode.commands.registerCommand("rung.chooseWorkspace", async () => {
      const items = ws.candidates().map((p) => ({ label: basename(p), description: p, picked: p === ws.root }));
      if (!items.length) return void vscode.window.showInformationMessage("No folder of this window has a rung.toml.");
      const pick = await vscode.window.showQuickPick(items, { title: "rung works on", placeHolder: "Choose the rung workspace" });
      if (!pick || pick.description === ws.root) return;
      // a watch started here keeps syncing the folder it was started in: say so, and offer to move it along
      if (watch.owned && watch.status !== "stopped") {
        const move = await vscode.window.showWarningMessage(`rung watch is running for ${basename(ws.root ?? "")}.`, { modal: true, detail: `It keeps syncing that folder until it is stopped. Switch to ${pick.label} and watch there instead?` }, "Switch and Watch There", "Switch Only");
        if (!move) return;
        if (move === "Switch and Watch There") {
          await watch.stop();
          await ws.choose(pick.description);
          await watch.start();
          return;
        }
      }
      await ws.choose(pick.description);
    }),
  );
  // the rung that comes with the extension lives in its own storage folder; rung.command wins over it, a rung on PATH
  // only when it is newer
  const setting = readSettings().command;
  RungCli.bundledBase = context.globalStorageUri.fsPath;
  const shim = await installBundledRung(context.extensionPath, RungCli.bundledBase, (s) => out.info(s)).catch((e: Error) => {
    out.info(`the rung that comes with the extension could not be set up: ${e.message}`);
    return undefined;
  });
  const r = { platform: process.platform, env: process.env, isFile: isFileOnPath };
  const found = setting.length === 1 && setting[0] === "rung" ? findExecutable("rung", r) : undefined;
  // Restricted Mode starts no process, not even this probe: the extension's own rung is used until the next start
  const onPathRung = shim && found && vscode.workspace.isTrusted && found.toLowerCase() !== shim.toLowerCase() ? { path: found, version: await rungVersion(buildInvocation(["rung"], ["--version"], r)) } : undefined;
  const version = shim ? (await readFile(join(context.extensionPath, "rung", "VERSION"), "utf8").catch(() => "")).trim() : "";
  const choice = chooseRung({ setting, ...(shim ? { bundled: { shim, version } } : {}), ...(onPathRung ? { onPath: onPathRung } : {}) });
  RungCli.bundled = shim && choice.command[0] === shim ? shim : undefined;
  RungCli.bundledRuntime = RungCli.bundled ? join(RungCli.bundledBase, versionDir(version || "0")) : undefined;
  if (choice.note) out.info(choice.note);

  const project = new ProjectView(ws);
  const plc = new PlcView(ws, online, watch, cli, access);
  // rung watch's events: the activity model hears them first, then the status bar and the view redraw
  const events = new OwnerEvents(ws);
  const activity = new Activity();
  context.subscriptions.push(events, events.onEvent(({ event, params, at }) => activity.event(event, params, at)));
  context.subscriptions.push(plc.listen(events));
  const accessAsked = new Set<string>();
  context.subscriptions.push(
    events.onEvent(({ event, params }) => {
      const p = params as { blocked?: boolean; code?: string };
      const root = ws.root;
      if (!root || !vscode.workspace.isTrusted) return;
      if (event === "report") accessAsked.delete(root);
      if (event !== "error" || !p?.blocked || p.code !== "ACCESS_DENIED" || accessAsked.has(root)) return;
      accessAsked.add(root);
      const host = ws.config?.bridgeHost;
      const action = host ? "Show Watch Terminal" : "Check Environment";
      void vscode.window.showWarningMessage(`TIA Portal${host ? ` on ${host}` : ""} denied Openness access.`, action).then((pick) => {
        if (!pick || ws.root !== root) return;
        if (host) watch.show();
        else void vscode.commands.executeCommand("rung.env.refresh");
      });
    }),
  );
  const statusBar = new StatusBar(ws, watch, online, activity, events);
  context.subscriptions.push(new AgentMode(ws, cli));
  const activityView = new ActivityView(ws, activity, events);
  const changes = new ChangesView(ws, cli, events);
  const decorations = new ObjectDecorations(ws);
  const environment = new EnvironmentView(cli, ws);
  const monitor = new Monitor(ws, cli, out, access);
  why.captured = () => monitor.captured;
  context.subscriptions.push(monitor.onDidChange(() => why.invalidateCapture()));
  context.subscriptions.push(...registerLiveCpuCommands(ws, cli, access));
  context.subscriptions.push(
    monitor,
    vscode.commands.registerCommand("rung.monitor.toggle", (uri?: vscode.Uri) => monitor.toggle(uri instanceof vscode.Uri ? uri : undefined)),
    vscode.commands.registerCommand("rung.monitor.stop", () => monitor.stop()),
    vscode.commands.registerCommand("rung.monitor.reconstruct", (uri?: vscode.Uri) => monitor.reconstruct(uri instanceof vscode.Uri ? uri : undefined)),
  );
  const lens = new BlockCodeLens(ws);
  context.subscriptions.push(project, plc, environment, decorations, statusBar, activityView, changes, lens);
  context.subscriptions.push(
    DeclarationsPanel.register(context, { lsp, ws, monitor }),
    UdtTableEditor.register(context, { lsp, ws }),
    TestTableEditor.register(context, { lsp, ws, tests: () => testsRef }),
    vscode.commands.registerCommand("rung.test.openTable", (uri?: vscode.Uri) => {
      const target = uri instanceof vscode.Uri ? uri : vscode.window.activeTextEditor?.document.uri;
      if (target) return vscode.commands.executeCommand("vscode.openWith", target, TEST_TABLE);
    }),
    vscode.commands.registerCommand("rung.udt.openTable", (uri?: vscode.Uri) => {
      const target = uri instanceof vscode.Uri ? uri : vscode.window.activeTextEditor?.document.uri;
      if (target) return vscode.commands.executeCommand("vscode.openWith", target, UDT_TABLE);
    }),
    vscode.commands.registerCommand("rung.ladder.open", (uri?: vscode.Uri) => {
      const target = uri instanceof vscode.Uri ? uri : vscode.window.activeTextEditor?.document.uri;
      if (target) LadderPanel.show(context, { lsp: lsp!, ws, cli, access }, target);
    }),
    vscode.commands.registerCommand("rung.declarations.open", (uri?: vscode.Uri, position?: vscode.Position) =>
      DeclarationsPanel.show(context, { lsp: lsp!, ws, monitor }, uri instanceof vscode.Uri ? uri : undefined, position instanceof vscode.Position ? position : undefined),
    ),
  );
  context.subscriptions.push(
    // the walkthrough's "Check this computer" too: the answer is the Environment view, so it opens
    vscode.commands.registerCommand("rung.env.refresh", () => {
      void vscode.commands.executeCommand("rung.environment.focus");
      return environment.refresh();
    }),
    vscode.commands.registerCommand("rung.installCommand", async () => {
      // terminals and agents start `rung` from PATH: the copy the extension keeps up to date goes there
      const dir = RungCli.bundledBase;
      if (!RungCli.bundled || !dir) {
        void vscode.window.showInformationMessage(
          findExecutable("rung", { platform: process.platform, env: process.env, isFile }) ? "rung is on PATH already." : "This build of the extension carries no rung of its own; install rung from its release and put it on PATH.",
        );
        return;
      }
      if (onPath(dir)) {
        void vscode.window.showInformationMessage(`rung is on PATH already (${dir}).`);
        return;
      }
      const go = await vscode.window.showInformationMessage(`Put rung on your PATH, so terminals and AI agents can start it? This adds ${dir} to your user PATH; new terminals see it.`, { modal: true }, "Add to PATH");
      if (go !== "Add to PATH") return;
      await addToUserPath(dir);
      void vscode.window.showInformationMessage(`${dir} is on your user PATH now. Open a new terminal (or restart the agent) to use rung there.`);
      await environment.refresh();
    }),
    vscode.commands.registerCommand("rung.env.fix", async (item?: CheckItem) => {
      const fix = item?.status === "missing" && FIXES[item.id];
      if (!fix) return;
      await cli.run(fix.args, { terminal: "rung setup", icon: "tools" });
      await environment.refresh();
    }),
    vscode.commands.registerCommand("rung.assignments", async () => {
      // TIA Portal's assignment list: which I/O and memory addresses are used, by which tag, where
      const r = await cli.capture(["assignments"], { progress: "rung: collecting the assignment list…" });
      if (r.error) return;
      const doc = await vscode.workspace.openTextDocument({ content: r.output, language: "plaintext" });
      await vscode.window.showTextDocument(doc, { preview: true });
    }),
    vscode.commands.registerCommand("rung.setup", async () => {
      await cli.run(["setup"], { terminal: "rung setup", icon: "tools" });
      await environment.refresh();
    }),
  );
  const usages = new UsagesView(lsp);
  context.subscriptions.push(usages);
  registerCommands(context, { ws, cli, out, watch, online, problems, project, lsp, usages, changes });
  const tests = registerTests(context, ws, cli);
  testsRef = tests;
  if (tests) lens.useTests(tests);

  // Refresh views after every CLI command (state.json changes are also picked up by the file watcher).
  context.subscriptions.push(
    cli.onDidFinish(({ args }) => {
      ws.scheduleReload(100);
      const [cmd] = args;
      if (cmd === "init") void lsp?.restart();
    }),
  );

  // Optional compile on save; with rung watch running, watch imports and compiles the change itself.
  let compiling = false;
  const offerWrites = () => {
    const root = ws.root;
    if (!root || !vscode.workspace.isTrusted || ws.writes !== "off" || ws.config?.tiaVersion === "CODESYS" || plcReadOnly(ws.config)) return;
    const key = `rung.writesNotice:${process.platform === "win32" ? root.toLowerCase() : root}`;
    if (context.globalState.get(key)) return;
    void context.globalState.update(key, true);
    const action = "Turn On Writes";
    void vscode.window.showInformationMessage("Writes to TIA Portal are off. Your edits stay in the files.", action).then((pick) => {
      if (pick === action && ws.root === root) return vscode.commands.executeCommand("rung.writes.on");
    });
  };
  context.subscriptions.push(
    events.onEvent(({ event, params }) => {
      const report = params as { warnings?: { code: string }[] };
      if (event === "report" && report.warnings?.some(w => w.code === "WRITES_OFF")) offerWrites();
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      const o = doc.uri.scheme === "file" ? ws.objectAt(doc.uri.fsPath) : undefined;
      if (o && !o.readOnly && o.path === ws.rel(doc.uri.fsPath)) offerWrites();
      if (compiling || doc.languageId !== "scl" || !readSettings().compileOnSave || !ws.hasConfig || ws.watching) return;
      if (!o || o.readOnly) return;
      compiling = true;
      void cli
        .run(Args.compileFile(o.path, o.device))
        .then((r) => problems.set(r.output, o.path))
        .finally(() => (compiling = false));
    }),
  );

  void lsp.start();

  // a restricted (untrusted) folder never starts TIA Portal on its own; trusting it later starts watch as opening does
  const autoStart = () => {
    if (readSettings().autoStartWatch && vscode.workspace.isTrusted && ws.hasConfig && !ws.watching && !plcReadOnly(ws.config)) void watch.start();
  };
  context.subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(autoStart));
  autoStart();
  return { clipboard, ws, cli, watch, online, problems, project, plc, environment, monitor, statusBar, activity, changes, decorations, lsp, usages, declarations: () => DeclarationsPanel.open, trace: () => TracePanel.open, udtTables: UdtTableEditor.sessions, testTables: TestTableEditor.tables, tests: () => testsRef, why, live };
}

export async function deactivate(): Promise<void> {
  await lsp?.stop();
}
