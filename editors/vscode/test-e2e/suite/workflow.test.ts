// SPDX-License-Identifier: MIT
// Whole workflows in a real VS Code on a generated project (test-e2e/fixture.ts createWorkflowWorkspace): a folder
// with a space and non-ASCII letters, CRLF and LF files, UDTs, multi-instances, instance DBs. What the engineer
// sees is checked against the CLI: Problems against rung lint, format against rung format, the Testing view
// against rung test. Then a seeded monkey: random edits, saves, undo, format, rename, files created, deleted and
// moved, settings changed; after each step the extension answers, Problems agree with rung lint, format is
// idempotent and no file was lost. A failing seed prints its replay.
//
//   RUNG_MONKEY_SEEDS=1,2   seeds (default a fixed few)     RUNG_SOAK=1   many seeds, long runs
import * as assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import * as vscode from "vscode";
import type { RungExtensionApi } from "../../src/extension";
import { CliLog, Dialogs, closeAll, file, lintByFile, lintDifferences, problemsByFile, root, rungApi, rungSync, sleep, waitFor } from "./helpers";

const REPO = process.env.RUNG_E2E_REPO!;
const OBJECTS = process.env.RUNG_E2E_OBJECTS!;

const cli = rungSync;
const lint = lintByFile;
const problems = problemsByFile;
const differences = lintDifferences;

/** Problems and rung lint agree (all buffers saved); the language server debounces, so this waits a little. */
async function agree(what: string, ms = 20_000): Promise<void> {
  let last: string[] = [];
  try {
    await waitFor(what, () => (last = differences()).length === 0, ms, 500);
  } catch {
    assert.fail(`${what}: Problems and rung lint disagree:\n  ${last.join("\n  ")}`);
  }
}

const allFiles = (dir = join(root(), "plc")): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? allFiles(join(dir, e.name)) : [relative(root(), join(dir, e.name)).split("\\").join("/")]));

async function show(rel: string): Promise<vscode.TextEditor> {
  return vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file(rel)), { preview: false });
}

/** Every dirty file saved (workspace.saveAll leaves files a WorkspaceEdit changed without an editor dirty). */
async function saveDirty(): Promise<void> {
  for (const doc of vscode.workspace.textDocuments) if (doc.isDirty && doc.uri.scheme === "file") await doc.save();
}

async function format(doc: vscode.TextDocument): Promise<vscode.TextEdit[]> {
  return (await vscode.commands.executeCommand<vscode.TextEdit[]>("vscode.executeFormatDocumentProvider", doc.uri, { tabSize: 4, insertSpaces: true })) ?? [];
}

const MOTOR1 = "plc/PLC_1/blocks/10 Drives/Förderband_1.scl";
const CALC1 = "plc/PLC_1/blocks/10 Drives/Calc_1.scl";
const MAIN = "plc/PLC_1/blocks/Main.scl";
const MOTOR0 = "plc/PLC_1/blocks/Motor_0.scl";

describe("workflows on a generated project", function () {
  this.timeout(180_000);
  let api: RungExtensionApi;
  let log: CliLog;
  const d = new Dialogs();

  before(async () => {
    api = await rungApi();
    log = new CliLog(api);
    d.install();
    await api.ws.reload();
    await waitFor("the language server's first problems", () => vscode.languages.getDiagnostics().length > 0 || undefined, 60_000).catch(() => undefined);
  });
  after(async () => {
    d.uninstall();
    log.dispose();
    await closeAll();
  });
  beforeEach(() => d.reset());

  it("shows rung.toml errors on the setting and clears them when fixed", async () => {
    const uri = file("rung.toml");
    const path = uri.fsPath;
    const good = readFileSync(path, "utf8");
    const bad = good.replace(/^pollMs\s*=.*$/m, 'pollMs = "slow"');
    assert.notEqual(bad, good);
    const line = bad.slice(0, bad.indexOf('pollMs = "slow"')).split("\n").length;
    const message = "rung.toml: sync.pollMs must be >= 250";
    let ed: vscode.TextEditor | undefined;
    let restored = false;
    try {
      writeFileSync(path, bad);
      await waitFor("the unopened rung.toml in Problems", () => problems().get("rung.toml")?.includes(`${line} error ${message}`), 10_000);
      const command = cli("lint", "--json");
      assert.equal(command.code, 1);
      const { items } = JSON.parse(command.out) as { items: { path: string; line: number; message: string }[] };
      assert.ok(items.some((item) => item.path === "rung.toml" && item.line === line && item.message === message));

      ed = await show("rung.toml");
      const setting = ed.document.lineAt(line - 1);
      assert.ok(await ed.edit((e) => e.replace(setting.range, good.split(/\r?\n/)[line - 1]!)));
      await waitFor("the unsaved fix clearing Problems", () => !problems().has("rung.toml"), 10_000);
      assert.equal(readFileSync(path, "utf8"), bad);
      assert.ok(await ed.document.save());
      restored = true;
    } finally {
      if (!ed) writeFileSync(path, good);
      else if (!restored) {
        const doc = ed.document;
        const wholeFile = new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length));
        await ed.edit((e) => e.replace(wholeFile, good));
        await doc.save();
      }
    }
  });

  it("Problems agree with rung lint on every file of the project", async () => {
    await agree("the first check");
    // the generated project is clean, so this proves nothing unless something is reported: break one file on disk
    const p = join(root(), CALC1);
    const good = readFileSync(p, "utf8");
    writeFileSync(p, good.replace("#x * 2", "#nope * 2"));
    try {
      await waitFor("the broken file in Problems", () => problems().get(CALC1)?.some((m) => m.includes("#nope")), 20_000);
      await agree("a file broken outside VS Code");
    } finally {
      writeFileSync(p, good);
    }
    await agree("the file mended");
  });

  it("an FC's new input shows at its call in a closed file while rung watch runs; undo takes it away", async () => {
    await vscode.commands.executeCommand("rung.watch.start");
    try {
      await waitFor("rung watch to serve", () => api.ws.watching, 60_000, 250);
      const ed = await show(CALC1);
      const at = ed.document.getText().indexOf("      x : Int;");
      await ed.edit((e) => e.insert(ed.document.positionAt(at), "      y : Int;\n"));
      await waitFor("the call in Förderband_1 to miss y", () => problems().get(MOTOR1)?.some((m) => /leaves out y/.test(m)), 20_000);
      await vscode.commands.executeCommand("undo");
      await waitFor("the call to be fine again", () => !problems().get(MOTOR1), 20_000);
      assert.equal(ed.document.isDirty, false);
    } finally {
      await vscode.commands.executeCommand("rung.watch.stop");
      await waitFor("watch to stop", () => !api.ws.watching, 30_000);
      for (const t of vscode.window.terminals.filter((x) => x.name === "rung watch")) t.dispose();
      await closeAll();
    }
  });

  it("an open file changed on disk: a clean editor reloads, an edited one keeps the person's text", async () => {
    const ed = await show(MOTOR1);
    const p = join(root(), MOTOR1);
    const disk = readFileSync(p, "utf8");
    writeFileSync(p, disk.replace("#count + 1", "#count + 7"));
    await waitFor("the clean editor to reload", () => ed.document.getText().includes("#count + 7"), 20_000);
    await ed.edit((e) => e.insert(new vscode.Position(0, 0), "// mine\n"));
    writeFileSync(p, disk);
    await sleep(1500);
    assert.ok(ed.document.getText().startsWith("// mine\n"), "the unsaved edit is kept");
    assert.ok(ed.document.isDirty);
    await vscode.commands.executeCommand("workbench.action.files.revert");
    // VS Code keeps a file's BOM out of the document text
    assert.equal(ed.document.getText().replace(/\r\n/g, "\n"), disk.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n"));
    await closeAll();
    await agree("after the reloads");
  });

  it("format: like rung format, idempotent, line ends kept, undone in one step", async () => {
    for (const rel of [MOTOR0 /* CRLF in TIA Portal, LF in the workspace */, MOTOR1]) {
      const ed = await show(rel);
      const original = ed.document.getText();
      // the way people type it
      const at = original.indexOf("BEGIN") + "BEGIN".length;
      await ed.edit((e) => e.insert(ed.document.positionAt(original.indexOf("\n", at) + 1), "\tif #speed>100 then #running:=false; end_if;\n"));
      const typed = ed.document.getText();
      const edits = await waitFor("formatting edits", async () => ((await format(ed.document)).length ? await format(ed.document) : undefined), 30_000);
      const w = new vscode.WorkspaceEdit();
      w.set(ed.document.uri, edits);
      await vscode.workspace.applyEdit(w);
      const formatted = ed.document.getText();
      assert.match(formatted, /\n\tIF #speed > 100 THEN\n\t {4}#running := FALSE;\n\tEND_IF;\n/);
      assert.deepEqual(await format(ed.document), [], "a second format changes nothing");
      // rung format of the same text writes the same
      const tmp = join(root(), "tests", "fmt.scl");
      writeFileSync(tmp, typed);
      cli("format", tmp);
      assert.equal(readFileSync(tmp, "utf8"), formatted);
      unlinkSync(tmp);
      await vscode.commands.executeCommand("undo");
      assert.equal(ed.document.getText(), typed, "one undo takes the whole format back");
      await vscode.commands.executeCommand("workbench.action.files.revert");
      assert.equal(ed.document.getText(), original);
    }
    await closeAll();
  });

  it("rename an input: its callers in other files follow, saved they lint clean", async () => {
    const callee = "plc/PLC_1/blocks/10 Drives/Pumps Ü/Pumpe_2.scl";
    const before = new Map(allFiles().map((f) => [f, readFileSync(join(root(), f), "utf8")]));
    try {
      const ed = await show(MOTOR1);
      const pos = ed.document.positionAt(ed.document.getText().indexOf("speed : Int") + 1);
      const edit = await vscode.commands.executeCommand<vscode.WorkspaceEdit>("vscode.executeDocumentRenameProvider", ed.document.uri, pos, "Drehzahl");
      const files = edit.entries().map(([u]) => relative(root(), u.fsPath).split("\\").join("/")).sort();
      // Main calls Förderband_1_DB, Pumpe_2 holds it as #inner: both name speed :=
      assert.deepEqual(files, [MOTOR1, MAIN, callee].sort());
      assert.ok(await vscode.workspace.applyEdit(edit));
      await saveDirty();
      assert.match(readFileSync(join(root(), MAIN), "utf8"), /"Förderband_1_DB"\(start := "Global"\.go, Drehzahl := "Global"\.speed\)/);
      assert.match(readFileSync(join(root(), callee), "utf8"), /#inner\(start := #start, Drehzahl := #speed\)/);
      assert.equal(lint().size, 0, "rung lint is clean");
      await agree("after the rename");
    } finally {
      await saveDirty();
      await closeAll();
      for (const [f, t] of before) if (readFileSync(join(root(), f), "utf8") !== t) writeFileSync(join(root(), f), t);
    }
    await agree("rename undone");
  });

  it("a git branch switch under the running language server: Problems follow the new files", async () => {
    const before = new Map(allFiles().map((f) => [f, readFileSync(join(root(), f), "utf8")]));
    const ed = await show(MAIN); // one file open, as people have
    try {
      // the "branch": an FB loses its input, another file gone, a new block with an error
      writeFileSync(join(root(), CALC1), before.get(CALC1)!.replace("      x : Int;\n", ""));
      unlinkSync(join(root(), "plc/PLC_1/blocks/Анлаге/Насос_3_DB.db"));
      writeFileSync(join(root(), "plc/PLC_1/blocks/Neu Ä.scl"), 'FUNCTION "Neu Ä" : Void\nVERSION : 0.1\nBEGIN\n\t#nope := 1;\nEND_FUNCTION\n');
      await waitFor("Main to miss Насос_3_DB", () => problems().get(MAIN)?.some((m) => m.includes("Насос_3_DB")), 20_000);
      await agree("on the branch");
      assert.equal(ed.document.isDirty, false);
    } finally {
      if (existsSync(join(root(), "plc/PLC_1/blocks/Neu Ä.scl"))) unlinkSync(join(root(), "plc/PLC_1/blocks/Neu Ä.scl"));
      for (const [f, t] of before) if (!existsSync(join(root(), f)) || readFileSync(join(root(), f), "utf8") !== t) writeFileSync(join(root(), f), t);
      await closeAll();
    }
    await agree("back on the first branch");
  });

  it("the Testing view runs the project's test like rung test", async () => {
    const tests = api.tests();
    assert.ok(tests, "the test controller is there");
    const uri = vscode.Uri.file(join(root(), "tests", "Motor_0.test.yaml"));
    const reported = new Promise<{ cases?: { name: string; passed: boolean }[]; error?: string }>((resolve) => {
      const sub = tests.onDidReport((r) => {
        if (r.cases || r.error) {
          sub.dispose();
          resolve(r);
        }
      });
    });
    await tests.runIn(uri);
    const r = await reported;
    const fromCli = JSON.parse(cli("test", "--json").out) as { files?: { cases: { name: string; passed: boolean }[] }[] } & { cases?: { name: string; passed: boolean }[] };
    const cliCases = (fromCli.files?.flatMap((f) => f.cases) ?? fromCli.cases ?? []).map((c) => `${c.name}: ${c.passed}`);
    assert.equal(r.error, undefined);
    assert.deepEqual(r.cases?.map((c) => `${c.name}: ${c.passed}`), cliCases);
    assert.deepEqual(cliCases, ["läuft mit bereitem Zustand: true", "steht ohne Start: true"]);
  });

  it("a second window on the same folder: its language server sees what this one saves", async () => {
    // what a second VS Code window runs: its own rung lsp on the same folder
    const { createMessageConnection, StreamMessageReader, StreamMessageWriter } = await import("vscode-jsonrpc/node");
    const child = spawn(process.execPath, [join(REPO, "packages", "cli", "dist", "index.js"), "lsp", "--stdio"], { cwd: root(), windowsHide: true });
    const conn = createMessageConnection(new StreamMessageReader(child.stdout), new StreamMessageWriter(child.stdin));
    const second = new Map<string, string[]>();
    conn.onNotification("textDocument/publishDiagnostics", (p: { uri: string; diagnostics: { message: string }[] }) => second.set(vscode.Uri.parse(p.uri).fsPath.toLowerCase(), p.diagnostics.map((x) => x.message)));
    conn.listen();
    try {
      await conn.sendRequest("initialize", { processId: null, rootUri: vscode.Uri.file(root()).toString(), capabilities: {} });
      await conn.sendNotification("initialized", {});
      const ed = await show(CALC1);
      await ed.edit((e) => e.replace(new vscode.Range(ed.document.positionAt(ed.document.getText().indexOf("#x * 2")), ed.document.positionAt(ed.document.getText().indexOf("#x * 2") + 6)), "#gone * 2"));
      await ed.document.save();
      await waitFor("the second window to see the saved error", () => second.get(file(CALC1).fsPath.toLowerCase())?.some((m) => m.includes("#gone")), 20_000);
      await waitFor("this window too", () => problems().get(CALC1)?.some((m) => m.includes("#gone")), 20_000);
      await vscode.commands.executeCommand("undo");
      await ed.document.save();
      await waitFor("both clean again", () => !second.get(file(CALC1).fsPath.toLowerCase())?.length && !problems().get(CALC1), 20_000);
    } finally {
      conn.dispose();
      child.kill();
      await closeAll();
    }
  });

  // ------------------------------------------------------------------------------------------- monkey

  const SOAK = process.env.RUNG_SOAK === "1";
  const SEEDS = (process.env.RUNG_MONKEY_SEEDS ?? (SOAK ? "11,12,13,14,15,16,17,18,19,20" : "1,2")).split(",").map(Number);
  const STEPS = SOAK ? 120 : 25;

  for (const seed of SEEDS)
    it(`monkey seed ${seed}: ${STEPS} random actions keep Problems, files and format right`, async function () {
      this.timeout(STEPS * 30_000);
      const r = await monkey(seed, STEPS);
      if (r.problems.length) assert.fail(`seed ${seed} failed at step ${r.actions.length}:\n  ${r.problems.join("\n  ")}\nreplay (RUNG_MONKEY_SEEDS=${seed}):\n  ${r.actions.join("\n  ")}`);
    });

  async function monkey(seed: number, steps: number): Promise<{ problems: string[]; actions: string[] }> {
    let a = seed >>> 0;
    const next = () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!;
    const snapshot = new Map(allFiles().map((f) => [f, readFileSync(join(root(), f), "utf8")]));
    const model = new Map(snapshot);
    const actions: string[] = [];
    const found: string[] = [];
    const heap0 = process.memoryUsage().heapUsed;
    const STATEMENTS = ["\t#count := #count + 1;\n", "\t#undeclared := TRUE;\n", '\t"Global".go := FALSE;\n', "\t#state.missing := 1;\n", "\tIF #start THEN\n"];
    const settings = vscode.workspace.getConfiguration("rung");
    try {
      for (let step = 0; step < steps && !found.length; step++) {
        const files = [...model.keys()].filter((f) => /\.(scl|db|udt)$/.test(f));
        const k = Math.floor(next() * 100);
        let act = "";
        const ed = vscode.window.activeTextEditor;
        const rel = ed ? relative(root(), ed.document.uri.fsPath).split("\\").join("/") : undefined;
        if (k < 15 || !ed || !rel || !model.has(rel)) {
          const f = pick(files);
          act = `open ${f}`;
          await show(f);
        } else if (k < 40) {
          const doc = ed.document;
          const line = Math.floor(next() * doc.lineCount);
          if (next() < 0.6) {
            const s = pick(STATEMENTS);
            act = `insert at ${rel}:${line + 1} ${JSON.stringify(s)}`;
            await ed.edit((e) => e.insert(new vscode.Position(line, 0), s));
          } else {
            act = `delete line ${rel}:${line + 1}`;
            await ed.edit((e) => e.delete(doc.lineAt(line).rangeIncludingLineBreak));
          }
        } else if (k < 52) {
          act = `save ${rel}`;
          await ed.document.save();
          model.set(rel, readFileSync(join(root(), rel), "utf8"));
        } else if (k < 58) {
          act = `undo in ${rel}`;
          await vscode.commands.executeCommand("undo");
        } else if (k < 62) {
          act = `revert and close ${rel}`;
          await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
        } else if (k < 70 && rel.endsWith(".scl")) {
          act = `format ${rel}`;
          const edits = await format(ed.document);
          if (edits.length) {
            const w = new vscode.WorkspaceEdit();
            w.set(ed.document.uri, edits);
            await vscode.workspace.applyEdit(w);
            const again = await format(ed.document);
            if (again.length) found.push(`format is not idempotent on ${rel}`);
          }
        } else if (k < 76) {
          const from = pick(["count", "speed", "start", "running"]);
          act = `rename #${from} in ${rel}`;
          const i = ed.document.getText().search(new RegExp(`#${from}\\b`));
          if (i >= 0) {
            const edit = await vscode.commands.executeCommand<vscode.WorkspaceEdit>("vscode.executeDocumentRenameProvider", ed.document.uri, ed.document.positionAt(i + 1), pick(["total", "Drehzahl", "läuft"])).then(
              (x) => x,
              () => undefined,
            );
            if (edit) await vscode.workspace.applyEdit(edit);
          }
        } else if (k < 82) {
          const f = pick(files.filter((x) => !vscode.workspace.textDocuments.some((t) => t.uri.fsPath === file(x).fsPath)));
          act = `external edit ${f}`;
          const t = model.get(f)!.replace(/BEGIN\r?\n/, (m) => `${m}\t#count := 1;\n`);
          writeFileSync(join(root(), f), t);
          model.set(f, t);
        } else if (k < 86) {
          const n = `Neu_${Math.floor(next() * 1000)}`;
          const f = `plc/PLC_1/blocks/${pick(["", "a b/", "Ordner Ü/"])}${n}.scl`;
          act = `create ${f}`;
          const w = new vscode.WorkspaceEdit();
          w.createFile(file(f), { ignoreIfExists: true, contents: new TextEncoder().encode(`FUNCTION "${n}" : Void\nVERSION : 0.1\nBEGIN\n\t"Global".go := TRUE;\nEND_FUNCTION\n`) });
          await vscode.workspace.applyEdit(w);
          model.set(f, readFileSync(join(root(), f), "utf8"));
        } else if (k < 90) {
          const f = pick(files.filter((x) => !vscode.workspace.textDocuments.some((t) => t.uri.fsPath === file(x).fsPath && t.isDirty)));
          act = `delete ${f}`;
          const w = new vscode.WorkspaceEdit();
          w.deleteFile(file(f), { ignoreIfNotExists: true });
          await vscode.workspace.applyEdit(w);
          model.delete(f);
        } else if (k < 94) {
          const f = pick(files.filter((x) => !vscode.workspace.textDocuments.some((t) => t.uri.fsPath === file(x).fsPath && t.isDirty)));
          const to = f.replace(/\/([^/]+)$/, "/verschoben/$1");
          act = `move ${f} to ${to}`;
          if (!model.has(to)) {
            const w = new vscode.WorkspaceEdit();
            w.renameFile(file(f), file(to), { ignoreIfExists: true });
            await vscode.workspace.applyEdit(w);
            model.set(to, model.get(f)!);
            model.delete(f);
          }
        } else {
          const s = pick(["projectView.grouping", "codeLens.enabled", "statusBar.enabled", "projectView.showReadOnly"] as const);
          const cur = settings.inspect(s)?.globalValue;
          const value = s === "projectView.grouping" ? (cur === "type" ? "folder" : "type") : cur === false;
          act = `setting rung.${s} = ${JSON.stringify(value)}`;
          await settings.update(s, value, vscode.ConfigurationTarget.Global);
        }
        actions.push(act);
        await sleep(200);
        // invariants
        const alive = await Promise.race([vscode.commands.executeCommand("vscode.executeWorkspaceSymbolProvider", "Main").then(() => true, () => false), sleep(10_000).then(() => false)]);
        if (!alive) found.push("the language server does not answer");
        const disk = new Map(allFiles().map((f) => [f, readFileSync(join(root(), f), "utf8")]));
        for (const [f, t] of model) if (disk.get(f) !== t) found.push(`file ${disk.has(f) ? "changed" : "lost"} behind the editor: ${f}`);
        for (const f of disk.keys()) if (!model.has(f)) found.push(`file appeared: ${f}`);
        if (step % 6 === 5 || step === steps - 1) {
          await saveDirty();
          for (const doc of vscode.workspace.textDocuments) {
            const r2 = relative(root(), doc.uri.fsPath).split("\\").join("/");
            // saved with the BOM it was read with, which the document text leaves out
            if (model.has(r2)) model.set(r2, (readFileSync(doc.uri.fsPath, "utf8").startsWith("\uFEFF") ? "\uFEFF" : "") + doc.getText());
          }
          actions.push("save all");
          let last: string[] = [];
          await waitFor("agreement", () => (last = differences()).length === 0, 15_000, 500).catch(() => found.push(...last));
        }
      }
      if (SOAK) {
        const grown = (process.memoryUsage().heapUsed - heap0) / 1e6;
        if (grown > 300) found.push(`extension host heap grew by ${grown.toFixed(0)} MB`);
      }
    } finally {
      await saveDirty();
      await closeAll();
      for (const s of ["projectView.grouping", "codeLens.enabled", "statusBar.enabled", "projectView.showReadOnly"]) await settings.update(s, undefined, vscode.ConfigurationTarget.Global);
      // the project as it was, for the next seed
      for (const f of allFiles()) if (!snapshot.has(f)) unlinkSync(join(root(), f));
      for (const [f, t] of snapshot) {
        mkdirSync(dirname(join(root(), f)), { recursive: true });
        if (!existsSync(join(root(), f)) || readFileSync(join(root(), f), "utf8") !== t) writeFileSync(join(root(), f), t);
      }
      await sleep(1000);
    }
    void OBJECTS;
    return { problems: found, actions };
  }
});
