// SPDX-License-Identifier: MIT
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

const started: { cwd: string; root?: string }[] = [];
let options: { middleware?: { didOpen?: (doc: unknown, next: (doc: unknown) => Promise<void>) => Promise<void> } } = {};
/** clients started and not yet stopped */
let running = 0;
let changeListener: (e: unknown) => void = () => {};
const notes: { method: string; params: unknown }[] = [];
vi.mock("vscode", () => ({ workspace: { isTrusted: true, createFileSystemWatcher: () => ({}), onDidChangeTextDocument: (f: (e: unknown) => void) => ((changeListener = f), { dispose() {} }) }, window: {}, commands: {} }));
vi.mock("vscode-languageclient/node", () => ({
  LanguageClient: class {
    constructor(_id: string, _name: string, server: { options: { cwd: string } }, client: { initializationOptions: { root?: string } }) {
      options = client as typeof options;
      started.push({ cwd: server.options.cwd, root: client.initializationOptions.root });
    }
    stopped = false;
    async start() {
      running++;
      await new Promise((r) => setTimeout(r, 20));
    }
    isRunning() { return true; }
    needsStop() { return !this.stopped; }
    async stop() {
      if (!this.stopped) running--;
      this.stopped = true;
    }
    async dispose() {}
    async sendNotification(method: string, params: unknown) {
      notes.push({ method, params });
    }
  },
}));
import { Lsp } from "../src/lsp";

it("restarts the language server on the folder chosen in a window of several", async () => {
  let listener = () => {};
  const ws = { root: "C:\\work\\line-a", onDidChange: (f: () => void) => ((listener = f), { dispose() {} }) };
  const cli = { invocation: () => ({ file: "rung", args: ["lsp", "--stdio"], display: "rung lsp --stdio" }) };
  const out = { channel: {}, debug() {}, show() {} };
  const lsp = new Lsp(ws as never, cli as never, out as never);
  await lsp.start();
  listener(); // something else changed: same folder, no restart
  ws.root = "C:\\work\\line-b";
  listener();
  await vi.waitFor(() => expect(started).toHaveLength(2));
  expect(started).toEqual([{ cwd: "C:\\work\\line-a", root: "C:\\work\\line-a" }, { cwd: "C:\\work\\line-b", root: "C:\\work\\line-b" }]);
  lsp.dispose();
});

it("runs one language server when restarts overlap (Restart Language Server twice, rung init)", async () => {
  const ws = { root: "C:/work/line-a", onDidChange: () => ({ dispose() {} }) };
  const cli = { invocation: () => ({ file: "rung", args: ["lsp", "--stdio"], display: "rung lsp --stdio" }) };
  const out = { channel: {}, debug() {}, show() {} };
  const lsp = new Lsp(ws as never, cli as never, out as never);
  await lsp.start();
  await Promise.all([lsp.restart(), lsp.restart(), lsp.restart()]);
  expect(running).toBe(1);
  await lsp.stop();
  expect(running).toBe(0);
});

it("does not open a deleted file's document in the server (VS Code keeps it after the tab closes)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rung-lsp-open-"));
  writeFileSync(join(dir, "Here.scl"), "");
  const ws = { root: dir, onDidChange: () => ({ dispose() {} }) };
  const cli = { invocation: () => ({ file: "rung", args: ["lsp", "--stdio"], display: "rung lsp --stdio" }) };
  const lsp = new Lsp(ws as never, cli as never, { channel: {}, debug() {}, show() {} } as never);
  await lsp.start();
  const sent: string[] = [];
  const doc = (name: string, isDirty = false) => ({ uri: { scheme: "file", fsPath: join(dir, name) }, isDirty, name });
  for (const d of [doc("Here.scl"), doc("Gone.scl"), doc("Gone.scl", true)]) await options.middleware!.didOpen!(d, async (x) => void sent.push(`${(x as { name: string }).name}${(x as { isDirty: boolean }).isDirty ? "*" : ""}`));
  // the unsaved edits of a deleted file are the person's work: they still count
  expect(sent).toEqual(["Here.scl", "Gone.scl*"]);
  await lsp.stop();
});

it("closes a deleted file's document in the server once its unsaved edits are thrown away", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rung-lsp-revert-"));
  const ws = { root: dir, onDidChange: () => ({ dispose() {} }) };
  const cli = { invocation: () => ({ file: "rung", args: ["lsp", "--stdio"], display: "rung lsp --stdio" }) };
  const lsp = new Lsp(ws as never, cli as never, { channel: {}, debug() {}, show() {} } as never);
  await lsp.start();
  notes.length = 0;
  const doc = (name: string, isDirty: boolean) => ({ uri: { scheme: "file", fsPath: join(dir, name), toString: () => `file:///${name}` }, isDirty });
  changeListener({ document: doc("Gone.scl", true), contentChanges: [] }); // still the person's work
  changeListener({ document: doc("Gone.scl", false), contentChanges: [{}] }); // an edit, not a revert
  writeFileSync(join(dir, "Here.scl"), "");
  changeListener({ document: doc("Here.scl", false), contentChanges: [] }); // saved: the file is there
  expect(notes).toEqual([]);
  changeListener({ document: doc("Gone.scl", false), contentChanges: [] }); // reverted (Don't Save)
  expect(notes).toEqual([{ method: "textDocument/didClose", params: { textDocument: { uri: "file:///Gone.scl" } } }]);
  await lsp.stop();
});
