// SPDX-License-Identifier: MIT
// Language client for `rung lsp --stdio` (diagnostics, completion, hover, …).
import * as vscode from "vscode";
import { LanguageClient, type LanguageClientOptions, type ServerOptions } from "vscode-languageclient/node";
import type { Output } from "./output";
import type { RungCli } from "./runner/cli";
import type { RungWorkspace } from "./workspace";

export class Lsp implements vscode.Disposable {
  private client: LanguageClient | undefined;
  /** The workspace the running server indexes. */
  private root: string | undefined;
  private readonly sub: vscode.Disposable;
  private trustWait: vscode.Disposable | undefined;

  constructor(
    private readonly ws: RungWorkspace,
    private readonly cli: RungCli,
    private readonly out: Output,
  ) {
    // another folder chosen (or the chosen one gone): the server follows, so it never answers for a different project
    this.sub = ws.onDidChange(() => {
      if (this.client && ws.root !== this.root) void this.restart();
    });
  }

  async start(): Promise<void> {
    // Restricted Mode: no server until the person trusts the folder; then it starts as it does on opening
    if (!vscode.workspace.isTrusted) {
      this.trustWait ??= vscode.workspace.onDidGrantWorkspaceTrust(() => void this.start());
      return;
    }
    this.root = this.ws.root;
    const inv = this.cli.invocation(["lsp", "--stdio"]);
    // No `transport`: stdio is the default, and TransportKind.stdio would append a second "--stdio"
    // after the verbatim cmd.exe line of a rung.cmd shim.
    const serverOptions: ServerOptions = {
      command: inv.file,
      args: inv.args,
      options: { cwd: this.ws.root, ...(inv.shell ? { windowsVerbatimArguments: true } : {}) } as never,
    };
    const clientOptions: LanguageClientOptions = {
      // TwinCAT sources stay XML-highlighted; the server reads the ST inside their CDATA sections.
      documentSelector: [
        { scheme: "file", language: "scl" },
        { scheme: "file", language: "s7dcl" },
        { scheme: "file", pattern: "**/*.{TcPOU,TcDUT,TcGVL,TcIO}" },
        // test files: read and edited for the test table, never as SCL
        { scheme: "file", pattern: "**/tests/**/*.test.{yaml,yml}" },
      ],
      synchronize: { fileEvents: vscode.workspace.createFileSystemWatcher("**/{plc/**/*.{scl,db,udt,awl,s7dcl,xml},*.{st,TcPOU,TcDUT,TcGVL,TcIO}}") },
      outputChannel: this.out.channel,
      // Monitor Values draws its own line ends here; the server's inlay hints are for editors without that
      // the folder chosen with rung: Choose Workspace, not the window's first one
      initializationOptions: { monitor: false, ...(this.ws.root ? { root: this.ws.root } : {}) },
    };
    this.out.debug(`language server: ${inv.display}`);
    try {
      this.client = new LanguageClient("rung", "rung language server", serverOptions, clientOptions);
      await this.client.start();
    } catch (e) {
      const pick = await vscode.window.showErrorMessage(`The rung language server did not start (${String(e)}). Set "rung.command" to the rung executable.`, "Open setting", "Show output");
      if (pick === "Open setting") await vscode.commands.executeCommand("workbench.action.openSettings", "rung.command");
      if (pick === "Show output") this.out.show();
    }
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  /** One of rung's own requests (rung/usages); undefined while the server is not running. */
  async request<T>(method: string, params: unknown): Promise<T | undefined> {
    if (!this.client?.isRunning()) return undefined;
    return this.client.sendRequest<T>(method, params);
  }

  async stop(): Promise<void> {
    const c = this.client;
    this.client = undefined;
    if (c?.needsStop()) await c.stop().catch(() => undefined);
    await c?.dispose().catch(() => undefined);
  }

  dispose(): void {
    this.sub.dispose();
    this.trustWait?.dispose();
    void this.stop();
  }
}
