// SPDX-License-Identifier: MIT
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { existsSync, readFileSync, realpathSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const vscode = require("vscode");

const problems = () => vscode.languages.getDiagnostics().flatMap(([uri, diagnostics]) =>
  diagnostics.filter((d) => d.source === "rung" || d.source === "rung sync").map((d) => ({
    file: uri.fsPath, code: d.code, line: d.range.start.line, message: d.message,
  })),
);

async function waitFor(label, ready) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (await ready()) return;
    await delay(50);
  }
  assert.fail(`Timed out waiting for ${label}. Rung diagnostics: ${JSON.stringify(problems())}`);
}

const fileKey = (uri) => realpathSync.native(uri.fsPath).toLowerCase();

async function checkLanguage(root, api) {
  const sources = await vscode.workspace.findFiles(new vscode.RelativePattern(root, "plc/**/*.{scl,db,udt,tags.st}"));
  for (const suffix of [".scl", ".db", ".udt", ".tags.st"]) {
    assert.ok(sources.some((uri) => uri.path.endsWith(suffix)), `Fixture has a ${suffix} source`);
  }
  const published = new Set();
  const listener = vscode.languages.onDidChangeDiagnostics(({ uris }) => {
    for (const uri of uris) published.add(uri.toString());
  });
  try {
    const docs = [];
    for (const uri of sources) {
      const doc = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(doc, { preview: false });
      docs.push(doc);
    }
    const block = docs.find((doc) => doc.fileName.endsWith("FB_Conveyor.scl"));
    assert.ok(block, "Conveyor block was opened");
    const position = block.positionAt(block.getText().indexOf("#Start") + 1);
    await waitFor("SCL hover from the installed language server", async () =>
      (await vscode.commands.executeCommand("vscode.executeHoverProvider", block.uri, position))?.length > 0);
    await waitFor("diagnostics for every opened source", () => sources.every((uri) =>
      published.has(uri.toString()) || vscode.languages.getDiagnostics().some(([u]) => u.toString() === uri.toString())));
    assert.deepEqual(problems(), [], "the clean mirror has no rung diagnostics");
    console.log(`Clean mirror: ${sources.length} sources, zero rung diagnostics`);

    const caller = docs.find((doc) => doc.fileName.endsWith("ReadConveyor.scl"));
    const type = docs.find((doc) => doc.fileName.endsWith("ConveyorState.udt"));
    const main = docs.find((doc) => doc.fileName.endsWith("Main.scl"));
    const use = caller.positionAt(caller.getText().indexOf(".Ready") + 2);
    const defs = await vscode.commands.executeCommand("vscode.executeDefinitionProvider", caller.uri, use);
    assert.deepEqual(defs.map((location) => fileKey(location.uri ?? location.targetUri)), [fileKey(type.uri)]);
    const decl = type.positionAt(type.getText().indexOf("Ready"));
    const refs = await vscode.commands.executeCommand("vscode.executeReferenceProvider", type.uri, decl);
    assert.ok(refs.some((location) => fileKey(location.uri) === fileKey(caller.uri)), "Find References locates the PLC use");
    const affected = [type, caller, main];
    assert.ok(refs.some((location) => fileKey(location.uri) === fileKey(main.uri)), "Find References locates the write");
    assert.ok(refs.every((location) => affected.some((doc) => fileKey(doc.uri) === fileKey(location.uri))), "References stay in this project");
    const usages = await api.lsp.request("rung/usages", {
      textDocument: { uri: type.uri.toString() }, position: decl,
    });
    assert.ok(usages.reads.some((site) => fileKey(vscode.Uri.parse(site.uri)) === fileKey(caller.uri)));
    assert.ok(usages.writes.some((site) => fileKey(vscode.Uri.parse(site.uri)) === fileKey(main.uri)));
    const edit = await vscode.commands.executeCommand("vscode.executeDocumentRenameProvider", caller.uri, use, "Available");
    assert.deepEqual(edit.entries().map(([uri, edits]) => [fileKey(uri), edits.length]).sort(),
      affected.map((doc) => [fileKey(doc.uri), 1]).sort(), "Rename visits each affected file exactly once");
    assert.ok(await vscode.workspace.applyEdit(edit));
    for (const doc of affected) {
      assert.equal(doc.getText().match(/\bAvailable\b/g)?.length, 1);
      assert.ok(!doc.getText().includes("Ready"));
    }
    const undo = new vscode.WorkspaceEdit();
    for (const doc of affected) {
      const start = doc.positionAt(doc.getText().indexOf("Available"));
      undo.replace(doc.uri, new vscode.Range(start, start.translate(0, "Available".length)), "Ready");
    }
    assert.ok(await vscode.workspace.applyEdit(undo));
    console.log("Definition, references and three-file rename passed");

    const range = new vscode.Range(position, position.translate(0, "Start".length));
    const editor = await vscode.window.showTextDocument(block, { preview: false });
    assert.ok(await editor.edit((edit) => edit.replace(range, "Missing")));
    await waitFor("UNDECLARED for the edited block", () => problems().some((d) => d.code === "UNDECLARED"));
    assert.deepEqual(problems(), [{
      file: block.uri.fsPath, code: "UNDECLARED", line: position.line, message: "#Missing is not declared in FB_Conveyor (TIA line 1)",
    }]);
    console.log("Unsaved edit: exactly one UNDECLARED diagnostic");

    assert.ok(await editor.edit((edit) => edit.replace(new vscode.Range(position, position.translate(0, "Missing".length)), "Start")));
    await waitFor("diagnostics to clear after restoring the block", () => problems().length === 0);
  } finally {
    listener.dispose();
  }
}

async function checkOutside(uri) {
  const document = await vscode.workspace.openTextDocument(uri);
  const pos = document.positionAt(document.getText().indexOf("#Start") + 1);
  await waitFor("the standalone file's definition", async () => {
    const defs = await vscode.commands.executeCommand("vscode.executeDefinitionProvider", uri, pos);
    return defs?.length === 1 && fileKey(defs[0].uri ?? defs[0].targetUri) === fileKey(uri);
  });
  const references = await vscode.commands.executeCommand("vscode.executeReferenceProvider", uri, pos);
  assert.ok(references.length);
  assert.ok(references.every((location) => fileKey(location.uri) === fileKey(uri)));
  const edit = await vscode.commands.executeCommand("vscode.executeDocumentRenameProvider", uri, pos, "Enable");
  assert.deepEqual(edit.entries().map(([file, edits]) => [fileKey(file), edits.length]), [[fileKey(uri), 2]]);
  assert.deepEqual(problems().filter((problem) => problem.file === uri.fsPath), []);
  console.log("External file: local definition, references and rename stayed in the file");
}

async function checkTests(api, root) {
  const tests = api.tests();
  await tests.discoverNow();
  assert.equal(tests.ctrl.items.size, 1);
  const file = tests.ctrl.items.get("tests/conveyor.test.yaml");
  assert.equal(fileKey(file.uri), fileKey(vscode.Uri.joinPath(root, "tests", "conveyor.test.yaml")));
  assert.equal(file.children.size, 1);
  const reports = [];
  const listener = tests.onDidReport((report) => reports.push(report));
  try {
    await tests.runIn(file.uri, 0);
    assert.equal(reports.length, 2, JSON.stringify(reports));
    assert.deepEqual(reports[0].running, [0]);
    assert.equal(reports[1].cases?.length, 1);
    assert.equal(reports[1].cases[0].passed, true);
    assert.equal(reports[1].cases[0].assertions, 1);
    assert.equal(file.children.size, 1);
  } finally { listener.dispose(); }
  console.log("Testing controller: one listed case, one run, one passing check");
}

async function checkWatch(api, root) {
  const objects = join(process.env.RUNG_GOLDEN_USER, "bridge.json");
  writeFileSync(objects, JSON.stringify({ project: { path: "not-the-test-project.ap20" }, objects: [] }));
  // The fake refuses the project. Its error can only reach Activity over the actual watch pipe.
  const watchRoot = process.env.RUNG_GOLDEN_WATCH_ROOT ?? root.fsPath;
  const child = spawn(process.env.RUNG_GOLDEN_NODE, [process.env.RUNG_GOLDEN_RUNTIME, "watch", watchRoot], {
    cwd: process.env.RUNG_GOLDEN_USER, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, RUNG_BRIDGE: process.env.RUNG_GOLDEN_NODE,
      RUNG_BRIDGE_ARGS: JSON.stringify([process.env.RUNG_GOLDEN_FAKE]), FAKE_OBJECTS: objects },
  });
  const closed = once(child, "close");
  const existing = new Map(api.activity.entries.map((entry) => [entry, entry.count ?? 1]));
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });
  try {
    await waitFor("watch owner and its error via IPC", () => {
      assert.equal(child.exitCode, null, output);
      return api.ws.owner?.pid === child.pid && api.activity.entries.some((entry) =>
        (entry.count ?? 1) > (existing.get(entry) ?? 0) && entry.kind === "error" && entry.label.includes("Project is not open in any TIA Portal instance"));
    });
    if (process.env.RUNG_GOLDEN_PEER) {
      const owner = join(root.fsPath, ".rung", "owner.json");
      writeFileSync(join(process.env.RUNG_GOLDEN_USER, "watch-ready"), JSON.parse(readFileSync(owner, "utf8")).pipe);
      const peer = join(process.env.RUNG_GOLDEN_PEER, "watch-ready");
      await waitFor("the other Git worktree's watch", () => existsSync(peer) && readFileSync(peer, "utf8").length > 0);
      assert.notEqual(readFileSync(peer, "utf8"), readFileSync(join(process.env.RUNG_GOLDEN_USER, "watch-ready"), "utf8"));
    }
    console.log("Watch: found this project's owner and received its IPC event");
  } finally {
    child.kill();
    await closed;
  }
}

exports.run = async () => {
  const roots = vscode.workspace.workspaceFolders?.map((folder) => folder.uri);
  assert.ok(roots?.length, "VS Code opened the mirror");
  const extension = vscode.extensions.getExtension("sa1ntsinner.rung-scl");
  assert.ok(extension, "VSIX is installed");
  assert.equal(realpathSync.native(dirname(extension.extensionPath)), realpathSync.native(process.env.RUNG_GOLDEN_EXTENSIONS),
    "VS Code loaded rung from the isolated VSIX install");
  const api = await extension.activate();
  const command = api.cli.invocation(["lsp", "--stdio"]).display;
  const user = process.env.RUNG_GOLDEN_USER;
  const shim = join(user, "User", "globalStorage", extension.id, "rung.cmd");
  const expected = roots[0].authority ? join(dirname(shim), "rung-") : shim;
  assert.ok(command.toLowerCase().includes(expected.toLowerCase()), `Expected the VSIX's rung, got: ${command}`);

  if (process.env.RUNG_GOLDEN_PEER) {
    writeFileSync(join(user, "window-ready"), "");
    await waitFor("the other Git worktree window", () => existsSync(join(process.env.RUNG_GOLDEN_PEER, "window-ready")));
  }
  // Opening the same source name outside the selected root must not poison its index.
  const outside = process.env.RUNG_GOLDEN_OUTSIDE;
  const other = outside ? vscode.Uri.file(outside) : roots[1] && vscode.Uri.joinPath(roots[1], "plc/PLC_1/blocks/Main.scl");
  if (other) {
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(other), { preview: false });
    if (outside) await checkOutside(other);
  }

  const failures = [];
  for (const root of roots) {
    for (const [label, check] of [
      ["language", () => checkLanguage(root, api)],
      ["testing", async () => {
        if (api.ws.root !== root.fsPath) {
          await api.ws.choose(root.fsPath);
          await api.lsp.start();
        }
        await checkTests(api, root);
      }],
      ["watch", () => checkWatch(api, root)],
    ]) {
      try { await check(); }
      catch (error) {
        console.error(`${label} failed in ${root.fsPath}:`, error);
        failures.push(label);
      }
    }
  }
  assert.deepEqual(failures, [], "checks that failed");
  writeFileSync(join(user, "golden-passed"), "");
};
