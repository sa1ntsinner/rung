// SPDX-License-Identifier: BUSL-1.1
// An editor in a test: drives rung's language server over an in-memory JSON-RPC connection on a real folder,
// keeps its own buffers like VS Code does, and records what the server published.
import { PassThrough } from "node:stream";
import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createMessageConnection, StreamMessageReader, StreamMessageWriter, type MessageConnection } from "vscode-jsonrpc/node.js";
import { uriKey, WorkspaceIndex, diagnostics, formatScl } from "@rung/lsp";
import { startServer, type ServerHandle } from "../../src/server.js";
import { OwnerServer } from "@rung/sync";
import { main } from "../../../cli/src/main.js";

export interface Diag {
  line: number;
  severity: string;
  code?: string;
  message: string;
}
interface LspDiag {
  range: { start: { line: number } };
  severity: number;
  code?: string;
  message: string;
  source: string;
}
const SEVERITY = ["", "error", "warning", "info", "hint"];

export interface Buffer {
  uri: string;
  text: string;
  version: number;
  /** Undo stack of earlier texts, as an editor keeps them. */
  undo: string[];
}

export class Editor {
  readonly buffers = new Map<string, Buffer>();
  /** Last publish per file (uriKey). */
  readonly published = new Map<string, Diag[]>();
  lastPublish = 0;
  readonly messages: string[] = [];

  private constructor(readonly root: string, readonly server: ServerHandle, readonly client: MessageConnection, readonly owner: OwnerServer | undefined) {}

  /** `watch`: an owner (rung watch) is running, so the server does not poll .rung/diagnostics.json. */
  static async open(root: string, opts: { watch?: boolean; vscodeUris?: boolean } = {}): Promise<Editor> {
    const owner = opts.watch === false ? undefined : await OwnerServer.start(root, {});
    const toServer = new PassThrough();
    const toClient = new PassThrough();
    const server = startServer(new StreamMessageReader(toServer), new StreamMessageWriter(toClient));
    const client = createMessageConnection(new StreamMessageReader(toClient), new StreamMessageWriter(toServer));
    const ed = new Editor(root, server, client, owner);
    ed.vscodeUris = opts.vscodeUris ?? true;
    client.onNotification("textDocument/publishDiagnostics", (p: { uri: string; diagnostics: LspDiag[] }) => {
      ed.lastPublish = Date.now();
      ed.published.set(
        uriKey(p.uri),
        p.diagnostics.filter((d) => d.source === "rung").map((d) => ({ line: d.range.start.line + 1, severity: SEVERITY[d.severity]!, ...(d.code ? { code: String(d.code) } : {}), message: d.message })),
      );
    });
    client.onNotification("window/showMessage", (p: { message: string }) => ed.messages.push(p.message));
    client.onRequest("window/workDoneProgress/create", () => null);
    client.listen();
    await client.sendRequest("initialize", { processId: null, rootUri: pathToFileURL(root).href, capabilities: {} });
    await client.sendNotification("initialized", {});
    // the first diagnostics of every file, then quiet
    for (const t0 = Date.now(); !ed.lastPublish && Date.now() - t0 < 30_000; ) await new Promise((r) => setTimeout(r, 50));
    await ed.settle();
    return ed;
  }

  vscodeUris = true;
  /** The URI an editor sends: VS Code writes `file:///c%3A/...` on Windows. */
  uri(rel: string): string {
    const u = pathToFileURL(join(this.root, ...rel.split("/"))).href;
    return this.vscodeUris ? u.replace(/^file:\/\/\/([A-Za-z]):/, (_, d: string) => `file:///${d.toLowerCase()}%3A`) : u;
  }
  rel(uri: string): string {
    return relative(this.root, fileURLToPath(uri)).replace(/\\/g, "/");
  }

  async openDoc(rel: string): Promise<Buffer> {
    const uri = this.uri(rel);
    const existing = this.buffers.get(rel);
    if (existing) return existing;
    const text = await readFile(join(this.root, rel), "utf8");
    const b: Buffer = { uri, text, version: 1, undo: [] };
    this.buffers.set(rel, b);
    await this.client.sendNotification("textDocument/didOpen", { textDocument: { uri, languageId: "scl", version: 1, text } });
    return b;
  }

  async change(rel: string, text: string, undoable = true): Promise<void> {
    const b = this.buffers.get(rel)!;
    if (undoable) b.undo.push(b.text);
    b.text = text;
    b.version++;
    await this.client.sendNotification("textDocument/didChange", { textDocument: { uri: b.uri, version: b.version }, contentChanges: [{ text }] });
  }

  async closeDoc(rel: string): Promise<void> {
    const b = this.buffers.get(rel);
    if (!b) return;
    this.buffers.delete(rel);
    await this.client.sendNotification("textDocument/didClose", { textDocument: { uri: b.uri } });
  }

  async format(rel: string): Promise<string | undefined> {
    const b = this.buffers.get(rel)!;
    const edits = (await this.client.sendRequest("textDocument/formatting", { textDocument: { uri: b.uri }, options: { tabSize: 4, insertSpaces: true } })) as { newText: string }[] | null;
    return edits?.length ? edits[0]!.newText : undefined;
  }

  async renameAt(rel: string, line: number, character: number, newName: string): Promise<Record<string, { range: { start: { line: number; character: number }; end: { line: number; character: number } }; newText: string }[]> | string> {
    const b = this.buffers.get(rel)!;
    try {
      const r = (await this.client.sendRequest("textDocument/rename", { textDocument: { uri: b.uri }, position: { line, character }, newName })) as { changes?: Record<string, never[]> } | null;
      return r?.changes ?? {};
    } catch (e) {
      return (e as Error).message;
    }
  }

  /** Waits until the server has been quiet (no publish) for `quietMs`: longer than the server's 400 ms pass over
   *  every file, which may be the only publish after an edit that leaves the edited file's own problems alone. */
  async settle(quietMs = 650, maxMs = 15_000): Promise<void> {
    const t0 = Date.now();
    const since = Date.now();
    for (;;) {
      await new Promise((r) => setTimeout(r, 50));
      const last = Math.max(this.lastPublish, since);
      if (Date.now() - last >= quietMs) return;
      if (Date.now() - t0 > maxMs) return;
    }
  }

  async alive(): Promise<boolean> {
    try {
      await Promise.race([this.client.sendRequest("workspace/symbol", { query: "zzz_none" }), new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 5000))]);
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    await this.client.sendRequest("shutdown").catch(() => undefined);
    this.server.dispose();
    this.client.dispose();
    await this.owner?.close();
  }
}

/** What `rung lint` reports on the folder as it is on disk plus the editor's unsaved buffers. */
export async function expectedDiagnostics(root: string, buffers: Map<string, Buffer>): Promise<Map<string, Diag[]>> {
  const index = new WorkspaceIndex();
  await index.load(root);
  for (const b of buffers.values()) index.set(b.uri, b.text, 1);
  const out = new Map<string, Diag[]>();
  for (const uri of index.docs.keys()) {
    const doc = index.docs.get(uri)!;
    out.set(uriKey(uri), diagnostics(index, uri).map((d) => ({ line: doc.lines.position(d.start).line + 1, severity: d.severity, ...(d.code ? { code: d.code } : {}), message: shown(d) })));
  }
  return out;
}

/** A problem's text as the editor and `rung lint` print it: with TIA Portal's line of the body, if it has one. */
const shown = (d: { message: string; tiaLine?: number }) => d.message + (d.tiaLine ? ` (TIA line ${d.tiaLine})` : "");

/** `rung lint --json` in this process, by workspace-relative path. */
export async function cliLint(root: string): Promise<Map<string, Diag[]>> {
  let stdout = "";
  await main(["lint", root, "--json"], { cwd: root, stdout: (s) => (stdout += s), stderr: () => undefined, env: {} });
  const items = (JSON.parse(stdout) as { items: { path: string; line: number; severity: string; code?: string; message: string; tiaLine?: number }[] }).items;
  const out = new Map<string, Diag[]>();
  for (const i of items) {
    const list = out.get(i.path) ?? [];
    list.push({ line: i.line, severity: i.severity, ...(i.code ? { code: i.code } : {}), message: shown(i) });
    out.set(i.path, list);
  }
  return out;
}

export const diagKey = (d: Diag) => `${d.line}:${d.severity === "information" ? "info" : d.severity}:${d.code ?? ""}:${d.message}`;
export const sameDiags = (a: Diag[] = [], b: Diag[] = []) => JSON.stringify(a.map(diagKey).sort()) === JSON.stringify(b.map(diagKey).sort());

export { formatScl, uriKey };
