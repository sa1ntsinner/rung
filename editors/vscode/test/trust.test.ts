// SPDX-License-Identifier: MIT
// Restricted Mode: a folder the person has not trusted starts no rung process (no language server, no watch, no
// setup, no command); trusting it starts the language server as opening a trusted folder does.
import { beforeEach, expect, it, vi } from "vitest";

const trust = vi.hoisted(() => ({ trusted: false, grant: [] as (() => void)[] }));
const spawned = vi.hoisted(() => [] as string[]);
vi.mock("vscode", () => ({
  workspace: {
    get isTrusted() { return trust.trusted; },
    onDidGrantWorkspaceTrust: (f: () => void) => (trust.grant.push(f), { dispose() {} }),
    getConfiguration: () => ({ get: (_k: string, d: unknown) => d }),
    createFileSystemWatcher: () => ({}),
    onDidChangeConfiguration: () => ({ dispose() {} }),
    onDidChangeTextDocument: () => ({ dispose() {} }),
  },
  window: { createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }), showInformationMessage: vi.fn(async () => undefined), showErrorMessage: vi.fn(async () => undefined), withProgress: vi.fn() },
  commands: { executeCommand: vi.fn() },
  ThemeIcon: class {},
  ThemeColor: class {},
  StatusBarAlignment: { Left: 1 },
  Disposable: class { constructor(private readonly f = () => {}) {} dispose() { this.f(); } },
  MarkdownString: class { value = ""; appendMarkdown(s: string) { this.value += s; } appendText(s: string) { this.value += s; } },
  EventEmitter: class { event = () => ({ dispose() {} }); fire() {} dispose() {} },
  ProgressLocation: { Notification: 15 },
}));
vi.mock("vscode-languageclient/node", () => ({
  LanguageClient: class {
    constructor() { spawned.push("lsp"); }
    async start() {}
    isRunning() { return true; }
    needsStop() { return true; }
    async stop() {}
    async dispose() {}
  },
}));
vi.mock("../src/runner/terminal", () => ({
  startProcess: (inv: { args: string[] }) => (spawned.push(inv.args.join(" ")), { child: {}, done: Promise.resolve({ code: 0, output: "" }) }),
  killTree: () => {},
}));
import { RungCli } from "../src/runner/cli";
import { Lsp } from "../src/lsp";
import { StatusBar } from "../src/statusBar";
import { Activity } from "../src/core/activity";

const ws = { root: "C:\\work\\line", onDidChange: () => ({ dispose() {} }) };
const out = { channel: {}, info() {}, debug() {}, error() {}, block() {}, show() {} };
const terminals = { get: () => ({ run: async (inv: { args: string[] }) => (spawned.push(inv.args.join(" ")), { code: 0, output: "" }) }), dedicated: () => terminals.get() };

beforeEach(() => {
  trust.trusted = false;
  trust.grant.length = 0;
  spawned.length = 0;
});

it("runs no rung command in a restricted folder", async () => {
  const cli = new RungCli(ws as never, out as never, terminals as never);
  for (const args of [["lint"], ["setup"], ["watch"], ["sync"]]) {
    const captured = await cli.capture(args);
    expect(captured.code).toBeNull();
    const ran = await cli.run(args);
    expect(ran.code).toBeNull();
  }
  expect(() => cli.invocation(["watch"])).toThrow(/trust/i);
  expect(spawned).toEqual([]);
  trust.trusted = true;
  await cli.capture(["lint"]);
  expect(spawned).toHaveLength(1);
  expect(spawned[0]).toMatch(/\blint\b/);
});

it("starts the language server only once the folder is trusted", async () => {
  const cli = new RungCli(ws as never, out as never, terminals as never);
  const lsp = new Lsp(ws as never, cli, out as never);
  await Promise.all([lsp.start(), lsp.restart()]);
  expect(spawned).toEqual([]);
  expect(trust.grant).toHaveLength(1);
  trust.trusted = true;
  for (const f of trust.grant) f();
  await vi.waitFor(() => expect(spawned).toEqual(["lsp"]));
});

it("says in the status bar why rung waits, and a click opens the trust dialog", () => {
  const event = () => ({ dispose() {} });
  const folder = { ...ws, hasConfig: true, conflicts: [], objects: [], devices: () => [], config: undefined, writes: "off" };
  const status = new StatusBar(folder as never, { status: "stopped", onDidChange: event } as never, { online: () => [], get: () => ({}), onDidChange: event } as never, new Activity(), { onEvent: event } as never);
  expect(status.text).toMatch(/trust this folder/);
  expect(status.accessibleLabel).toBe("rung waits until you trust this folder");
  expect((status as unknown as { item: { command: { command: string } } }).item.command.command).toBe("workbench.trust.manage");
  trust.trusted = true;
  for (const f of trust.grant) f();
  expect(status.text).not.toMatch(/trust/);
});
