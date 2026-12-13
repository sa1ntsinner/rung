// SPDX-License-Identifier: MIT
// Language client for `rung lsp --stdio` (diagnostics, completion, hover, …).
import { existsSync } from "node:fs";
import * as vscode from "vscode";
import { LanguageClient, type LanguageClientOptions, type ServerOptions } from "vscode-languageclient/node";
import type { Output } from "./output";
import type { RungCli } from "./runner/cli";
import type { RungWorkspace } from "./workspace";

export class Lsp implements vscode.Disposable {
  private client: LanguageClient | undefined;
  /** The workspace the running server indexes. */
  private root: string | undefined;
  private folders = "";
  private readonly sub: vscode.Disposable;
  private trustWait: vscode.Disposable | undefined;
  private readonly reverts: vscode.Disposable;
  /** starts and stops one after another: overlapping restarts (the command twice, rung init) would leave a server behind */
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly ws: RungWorkspace,
    private readonly cli: RungCli,
    private readonly out: Output,
  ) {
    // another folder chosen (or the chosen one gone): the server follows, so it never answers for a different project
    this.sub = ws.onDidChange(() => {
      if (this.client && (ws.root !== this.root || this.folders !== this.folderList())) void this.restart();
    });
    // unsaved edits of a deleted file thrown away (Don't Save): VS Code keeps the document a few minutes more, and the
    // server its text, so Problems would list a file that is gone. The server drops it now; saved, it is back.
    this.reverts = vscode.workspace.onDidChangeTextDocument((e) => {
      const d = e.document;
      if (e.contentChanges.length || d.isDirty || d.uri.scheme !== "file" || existsSync(d.uri.fsPath) || !this.client?.isRunning()) return;
      void this.client.sendNotification("textDocument/didClose", { textDocument: { uri: d.uri.toString() } }).catch(() => undefined);
    });
  }

  start(): Promise<void> {
    return this.serial(() => this.startNow());
  }

  private folderList(): string {
    return JSON.stringify(vscode.workspace.workspaceFolders?.map((folder) => folder.uri.toString()) ?? []);
  }

  private serial(fn: () => Promise<void>): Promise<void> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async startNow(): Promise<void> {
    // Restricted Mode: wait for trust before starting a process.
    if (!vscode.workspace.isTrusted) {
      this.trustWait ??= vscode.workspace.onDidGrantWorkspaceTrust(() => void this.start());
      return;
    }
    // a second start while one runs: the server is there already
    if (this.client) return;
    this.root = this.ws.root;
    this.folders = this.folderList();
    const inv = this.cli.invocation(["lsp", "--stdio"]);
    // No `transport`: stdio is the default, and TransportKind.stdio would append a second "--stdio"
    // after the verbatim cmd.exe line of a rung.cmd shim.
    const serverOptions: ServerOptions = {
      command: inv.file,
      args: inv.args,
      options: { cwd: this.ws.root, ...(inv.env ? { env: { ...process.env, ...inv.env } } : {}), ...(inv.shell ? { windowsVerbatimArguments: true } : {}) } as never,
    };
    const clientOptions: LanguageClientOptions = {
      // TwinCAT sources stay XML-highlighted; the server reads the ST inside their CDATA sections.
      documentSelector: [
        { scheme: "file", language: "scl" },
        { scheme: "file", language: "s7dcl" },
        { scheme: "file", pattern: "**/*.{TcPOU,TcDUT,TcGVL,TcIO}" },
        { scheme: "file", pattern: "**/rung.toml" },
        // test files: read and edited for the test table, never as SCL
        { scheme: "file", pattern: "**/tests/**/*.test.{yaml,yml}" },
      ],
      synchronize: { fileEvents: vscode.workspace.createFileSystemWatcher("**/{plc/**/*.{scl,db,udt,awl,s7dcl,xml},*.{st,TcPOU,TcDUT,TcGVL,TcIO}}") },
      outputChannel: this.out.channel,
      // Monitor Values draws its own line ends here; the server's inlay hints are for editors without that
      // the folder chosen with rung: Choose Workspace, not the window's first one
      initializationOptions: { monitor: false, ...(this.ws.root ? { root: this.ws.root } : {}) },
      // VS Code keeps a deleted file's document for a while after its tab closes and opens it in a restarted server,
      // whose Problems would then list a file rung lint no longer sees. Unsaved edits in it still count.
      middleware: { didOpen: (doc, next) => (doc.isDirty || existsSync(doc.uri.fsPath) ? next(doc) : Promise.resolve()) },
    };
    this.out.debug(`language server: ${inv.display}`);
    try {
      this.client = new LanguageClient("rung", "rung language server", serverOptions, clientOptions);
      await this.client.start();
    } catch (e) {
      // not awaited: a restart waiting behind this one must not wait for the person to answer
      void vscode.window.showErrorMessage(`The rung language server did not start (${String(e)}). Set "rung.command" to the rung executable.`, "Open setting", "Show output").then(async (pick) => {
        if (pick === "Open setting") await vscode.commands.executeCommand("workbench.action.openSettings", "rung.command");
        if (pick === "Show output") this.out.show();
      });
    }
  }

  restart(): Promise<void> {
    return this.serial(async () => {
      await this.stopNow();
      await this.startNow();
    });
  }

  /** One of rung's own requests (rung/usages); undefined while the server is not running. */
  async request<T>(method: string, params: unknown): Promise<T | undefined> {
    if (!this.client?.isRunning()) return undefined;
    return this.client.sendRequest<T>(method, params);
  }

  stop(): Promise<void> {
    return this.serial(() => this.stopNow());
  }

  private async stopNow(): Promise<void> {
    const c = this.client;
    this.client = undefined;
    if (c?.needsStop()) await c.stop().catch(() => undefined);
    await c?.dispose().catch(() => undefined);
  }

  dispose(): void {
    this.sub.dispose();
    this.trustWait?.dispose();
    this.reverts.dispose();
    void this.stop();
  }
}
