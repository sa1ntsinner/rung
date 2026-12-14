// SPDX-License-Identifier: BUSL-1.1
// rung lsp: Language Server Protocol adapter over the workspace index and the rung sync diagnostics.
import { watch, type FSWatcher } from "node:fs";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileUri, sourcePath } from "./fileUri.js";
import {
  CodeActionKind,
  createConnection,
  DiagnosticSeverity,
  DiagnosticTag,
  DocumentSymbol,
  MarkupKind,
  MessageType,
  ProposedFeatures,
  SymbolKind,
  TextDocuments,
  TextDocumentSyncKind,
  CompletionItemKind,
  DocumentHighlightKind,
  InsertTextFormat,
  ErrorCodes,
  Message,
  ResponseError,
  type Connection,
  type Diagnostic as LspDiagnostic,
  type MessageReader,
  type MessageWriter,
} from "vscode-languageserver/node.js";
import { TextDocument } from "vscode-languageserver-textdocument";
import { CONFIG_FILE, readSourceText } from "@rung/core";
import { OwnerClient, type Diagnostic as SyncDiagnostic } from "@rung/sync";
import { TAG_TEXT, WorkspaceIndex, deviceOfUri, scopedTo, uriKey } from "./workspace.js";
import { ELEMENTARY_TYPES, STANDARD } from "./catalog.js";
import { declarationModel } from "./declarations.js";
import { semanticTokens, TOKEN_MODIFIERS, TOKEN_TYPES } from "./semantic.js";
import { formatScl } from "./format.js";
import { incomingCalls, outgoingCalls, prepareCallHierarchy, type HierarchyItem } from "./callHierarchy.js";
import { planDeclarationEdit, type DeclOp } from "./declarationEdit.js";
import { parsePastedRows } from "./declarationPaste.js";
import { isSimaticMl } from "./simaticml.js";
import { complete, definition, diagnostics, documentHighlights, hover, isConfigUri, outline, references, rename, renameTarget, signatureHelp, usagesAt, type CompletionKind, type OutlineSymbol, type UsageSite } from "./features.js";
import { codeActions, freeMemory } from "./actions.js";
import { nestedTestKeyEdits, testFilesOf, testKeyEdits } from "./testkeys.js";
import { baseText, interfaceImpact, workspaceTests } from "./impact.js";
import { testSkeleton } from "./testSkeleton.js";
import { workspaceNewObject, type NewObjectRequest } from "./newObject.js";
import { testModel, type TestModel } from "./testModel.js";
import { planTestEdit, type TestOp } from "./testEdit.js";
import { keyProblem, keyProblems, testSymbols, valueProblem } from "./testSymbols.js";

/** where requests the lifecycle refuses go (see messageStrategy) */
const NOT_INITIALIZED = "rung/$notInitialized";
const SHUT_DOWN = "rung/$shutDown";

/** a rung test file: kept as text for the test table, never read as SCL */
const TEST_FILE = /\.test\.ya?ml$/i;
import { foldingRanges } from "./folding.js";
import { pathMembers, workspaceSymbols, type FoundSymbol } from "./symbols.js";
import { Monitoring, MONITOR_COMMAND, STOP_MONITOR_COMMAND, type MonitorProvider } from "./monitor.js";
import { ladderOf } from "./ladder.js";

const SEVERITY = { error: DiagnosticSeverity.Error, warning: DiagnosticSeverity.Warning, information: DiagnosticSeverity.Information, info: DiagnosticSeverity.Information, hint: DiagnosticSeverity.Hint } as const;
const COMPLETION_KIND: Record<CompletionKind, CompletionItemKind> = {
  variable: CompletionItemKind.Variable,
  field: CompletionItemKind.Field,
  function: CompletionItemKind.Function,
  class: CompletionItemKind.Class,
  keyword: CompletionItemKind.Keyword,
  type: CompletionItemKind.TypeParameter,
  constant: CompletionItemKind.Constant,
  module: CompletionItemKind.Module,
};
const OUTLINE_KIND = { block: SymbolKind.Class, section: SymbolKind.Namespace, variable: SymbolKind.Variable, region: SymbolKind.Namespace } as const;
const GLOBAL_KIND = { FB: SymbolKind.Class, FC: SymbolKind.Function, OB: SymbolKind.Event, DB: SymbolKind.Module, UDT: SymbolKind.Struct, PRG: SymbolKind.Module, GVL: SymbolKind.Namespace, GVAR: SymbolKind.Variable, TAG: SymbolKind.Variable, OBJECT: SymbolKind.Object } as const;
const globalKind = (s: FoundSymbol) => (s.constant ? SymbolKind.Constant : GLOBAL_KIND[s.kind]);

export type { MessageReader, MessageWriter };

export interface ServerHandle {
  connection: Connection;
  index: WorkspaceIndex;
  dispose(): void;
}

export interface ServerOptions {
  monitor?: MonitorProvider;
  /** Renames a block, data type or DB in TIA Portal the way rung rename does (the CLI fills it in). */
  renamer?: Renamer;
}

export interface Renamer {
  /**
   * fileUri is the object's workspace file. TIA Portal renames it and keeps every use, and rung writes the files
   * that follow: the editor gets no text edits. Resolves with the renamed object's file and how many others followed.
   */
  rename(fileUri: string, newName: string): Promise<{ newUri?: string; users: number }>;
}

export function startServer(reader?: MessageReader, writer?: MessageWriter, options: ServerOptions = {}): ServerHandle {
  // The protocol's order (LSP 3.17, lifecycle messages): before initialize a request is refused as
  // ServerNotInitialized and a notification dropped, after shutdown a request is refused as InvalidRequest; exit
  // always goes through. The refused requests are handed on renamed, to the handlers below that refuse them.
  let lifecycle: "new" | "running" | "shutdown" = "new";
  const messageStrategy = {
    handleMessage(m: Message, next: (m: Message) => void) {
      if (Message.isRequest(m)) {
        if (lifecycle === "new" && m.method === "initialize") lifecycle = "running";
        else if (lifecycle !== "running") return next({ ...m, method: lifecycle === "new" ? NOT_INITIALIZED : SHUT_DOWN } as Message);
        else if (m.method === "shutdown") lifecycle = "shutdown";
      } else if (Message.isNotification(m) && lifecycle === "new" && m.method !== "exit") return;
      next(m);
    },
  };
  const connection = reader && writer ? createConnection(ProposedFeatures.all, reader, writer, { messageStrategy }) : createConnection(ProposedFeatures.all, process.stdin, process.stdout, { messageStrategy });
  connection.onRequest(NOT_INITIALIZED, () => new ResponseError(ErrorCodes.ServerNotInitialized, "rung lsp: initialize first"));
  connection.onRequest(SHUT_DOWN, () => new ResponseError(ErrorCodes.InvalidRequest, "rung lsp: shut down, exit is all that is left"));
  const documents = new TextDocuments(TextDocument);
  const index = new WorkspaceIndex();
  const workspaces: { root: string; index: WorkspaceIndex }[] = [];
  const looseFiles = new Map<string, WorkspaceIndex>();
  const emptyIndex = new WorkspaceIndex();
  let root: string | undefined;
  let syncDiags = new Map<string, SyncDiagnostic[]>();
  let syncSource: string | undefined;
  const watchers: FSWatcher[] = [];
  let owner: OwnerClient | null = null;
  let pollTimer: NodeJS.Timeout | undefined;
  const timers = new Map<string, NodeJS.Timeout>();
  let refreshSupport = false;
  let snippetSupport = false;
  let progressSupport = false;
  /** What rung watch is doing now (sending a file, compiling), shown by the editor as progress. */
  let phase: { done(): void; report(message: string): void } | undefined;
  let monitor = options.monitor ? new Monitoring(index, options.monitor, () => {
    if (refreshSupport) void connection.languages.inlayHint.refresh().catch(() => undefined);
  }, (message) => void connection.sendNotification("window/showMessage", { type: MessageType.Error, message }).catch(() => undefined)) : undefined;

  const inside = (parent: string, path: string) => {
    const rel = relative(parent, path);
    return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
  };
  const workspaceFor = (uri: string) => {
    if (!uri.startsWith("file:")) return undefined;
    try {
      const path = sourcePath(uriKey(uri));
      return workspaces.find((ws) => inside(ws.root, path));
    } catch { return undefined; }
  };
  const indexFor = (uri: string) => workspaceFor(uri)?.index ?? (!root ? index : looseFiles.get(uriKey(uri)) ?? emptyIndex);
  const pos = (uri: string, offset: number) => indexFor(uri).docs.get(uri)!.lines.position(offset);
  const range = (uri: string, start: number, end: number) => ({ start: pos(uri, start), end: pos(uri, end) });
  const offsetOf = (uri: string, p: { line: number; character: number }) => indexFor(uri).docs.get(uri)?.lines.offset(p.line, p.character) ?? 0;
  const relPath = (uri: string) => (root ? relative(root, sourcePath(uri)).split(sep).join("/") : "");
  const syncFor = (uri: string) => syncDiags.size && workspaceFor(uri)?.index === index ? syncDiags.get(relPath(uri)) : undefined;

  /**
   * What the editor shows for each file (by uriKey) and the spelling it was sent under, so a recheck that finds the
   * same says nothing, while a file the editor opens under its own spelling (file:///c%3A/...) still gets its list.
   */
  const sent = new Map<string, { uri: string; json: string }>();
  async function publish(uri: string) {
    const index = indexFor(uri);
    const key = uriKey(uri);
    const doc = index.docs.get(uri);
    if (!doc) {
      // a file gone from the workspace takes its problems with it
      const last = sent.get(key);
      if (last && sent.delete(key) && !disposed) await connection.sendDiagnostics({ uri: last.uri, diagnostics: [] }).catch(() => undefined);
      return;
    }
    const items: LspDiagnostic[] = diagnostics(index, uri).map((d) => ({ range: range(uri, d.start, d.end), severity: SEVERITY[d.severity], message: d.message + (d.tiaLine ? ` (TIA line ${d.tiaLine})` : ""), code: d.code, source: "rung", ...(d.unnecessary ? { tags: [DiagnosticTag.Unnecessary] } : {}) }));
    const synced = syncFor(uri);
    // Compile/conflict diagnostics describe the saved file, so leave them off unsaved edits.
    if (synced && (await readFile(sourcePath(uri), "utf8").catch(() => undefined)) === doc.text) {
      for (const d of synced) {
        const line = d.line ? Math.max(0, d.line - 1) : 0;
        items.push({ range: { start: { line, character: 0 }, end: { line, character: 200 } }, severity: SEVERITY[d.severity], message: d.message + (d.tiaLine ? ` (TIA line ${d.tiaLine})` : ""), code: d.code, source: "rung sync" });
      }
    }
    // a publish already reading the file when the server stopped has no connection left to send to;
    // the client may also close the stream before it says shutdown
    if (disposed || index.docs.get(uri) !== doc || synced !== syncFor(uri)) return;
    const json = JSON.stringify(items);
    const last = sent.get(key);
    if (!last && !items.length && isConfigUri(uri)) return;
    if (last?.uri === uri && last.json === json) return;
    sent.set(key, { uri, json });
    await connection.sendDiagnostics({ uri, diagnostics: items }).catch(() => undefined);
  }

  function schedule(uri: string) {
    if (disposed) return;
    const key = uriKey(uri);
    clearTimeout(timers.get(key));
    timers.set(key, setTimeout(() => {
      timers.delete(key);
      void publish(uri);
    }, 150));
    if (!isConfigUri(uri)) scheduleAll();
  }

  // A file's problems can come from another file (a call missing a new input, an instance DB renamed away, a type),
  // and the Problems view lists closed files too: every file is checked again once the edits pause, one at a time
  // and yielding between them, so the editor's requests never wait for the whole workspace. A newer edit starts the
  // round over.
  let restTimer: NodeJS.Timeout | undefined;
  let restRun = 0;
  function scheduleAll(delay = 400) {
    if (disposed) return;
    clearTimeout(restTimer);
    const run = ++restRun;
    restTimer = setTimeout(async () => {
      const indexes = workspaces.length ? workspaces.map((ws) => ws.index) : [index];
      for (const d of indexes.flatMap((index) => [...index.docs.values()])) {
        if (run !== restRun || disposed) return;
        if (!d.parsed) continue;
        await publish(d.uri);
        await new Promise((r) => setImmediate(r));
      }
    }, delay);
  }

  let phaseRun = 0;
  /** rung watch's "sending Fx_Motor.scl to TIA Portal", "compiling …" as the editor's progress, until the pass reports. */
  async function showPhase(p: { phase: string; detail: string }) {
    if (!progressSupport) return;
    const message = p.phase === "sending" ? `sending ${p.detail.split("/").pop()} to TIA Portal` : `${p.phase} ${p.detail}`;
    if (phase) return phase.report(message);
    const run = ++phaseRun;
    const progress = await connection.window.createWorkDoneProgress();
    // the pass reported while the editor was asked for a progress: nothing to show any more
    if (run !== phaseRun) return progress.done();
    progress.begin("rung", undefined, message);
    phase = progress;
  }
  function endPhase() {
    phaseRun++;
    phase?.done();
    phase = undefined;
  }

  async function loadSyncDiagnostics() {
    if (!root) return;
    let raw: string;
    try {
      raw = await readFile(join(root, ".rung", "diagnostics.json"), "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return;
      raw = "{}";
    }
    // polled every two seconds without rung watch: the same file changes nothing
    if (raw === syncSource) return;
    const byPath = new Map<string, SyncDiagnostic[]>();
    try {
      const parsed = JSON.parse(raw)?.items;
      if (Array.isArray(parsed)) for (const item of parsed) {
        if (typeof item?.path !== "string") continue;
        const group = byPath.get(item.path);
        if (group) group.push(item);
        else byPath.set(item.path, [item]);
      }
    } catch {
      return; // half written: the next poll reads it whole
    }
    const first = syncSource === undefined;
    syncSource = raw;
    const previous = syncDiags;
    for (const [path, items] of byPath) {
      const old = previous.get(path);
      if (old && JSON.stringify(items) === JSON.stringify(old)) byPath.set(path, old);
    }
    syncDiags = byPath;
    for (const d of index.docs.values()) {
      if (first && d.parsed) schedule(d.uri);
      else if (d.uri.startsWith("file:")) {
        const path = relPath(d.uri);
        if (byPath.get(path) !== previous.get(path)) schedule(d.uri);
      }
    }
  }

  connection.onInitialize(async (params) => {
    refreshSupport = params.capabilities.workspace?.inlayHint?.refreshSupport === true;
    snippetSupport = params.capabilities.textDocument?.completion?.completionItem?.snippetSupport === true;
    progressSupport = params.capabilities.window?.workDoneProgress === true;
    // an editor with monitoring of its own (rung's VS Code extension) turns this one off
    if ((params.initializationOptions as { monitor?: boolean } | undefined)?.monitor === false) monitor = undefined;
    // the folder the editor chose (rung's VS Code extension, in a window of several folders), else the first one
    const chosen = (params.initializationOptions as { root?: string } | undefined)?.root;
    const folder = params.workspaceFolders?.[0]?.uri ?? params.rootUri ?? undefined;
    root = chosen ?? (folder ? sourcePath(folder) : undefined);
    if (root) {
      workspaces.push({ root, index });
      for (const { uri } of params.workspaceFolders ?? []) {
        if (!uri.startsWith("file:")) continue;
        const path = sourcePath(uri);
        if (workspaces.some((ws) => relative(ws.root, path) === "")) continue;
        if (chosen && !(await stat(join(path, CONFIG_FILE)).catch(() => undefined))?.isFile()) continue;
        workspaces.push({ root: path, index: new WorkspaceIndex() });
      }
      workspaces.sort((a, b) => b.root.length - a.root.length);
      await Promise.all(workspaces.map((ws) => ws.index.load(ws.root)));
      // An outer folder may also contain an explicitly opened inner workspace.
      if (workspaces.length > 1) for (const ws of workspaces) {
        for (const uri of ws.index.docs.keys()) if (workspaceFor(uri) !== ws) ws.index.remove(uri);
      }
      await loadSyncDiagnostics();
    }
    return {
      capabilities: {
        textDocumentSync: TextDocumentSyncKind.Incremental,
        completionProvider: { triggerCharacters: ["#", '"', "."] },
        signatureHelpProvider: { triggerCharacters: ["(", ","], retriggerCharacters: [":"] },
        documentHighlightProvider: true,
        hoverProvider: true,
        definitionProvider: true,
        referencesProvider: true,
        renameProvider: true,
        documentSymbolProvider: true,
        workspaceSymbolProvider: true,
        foldingRangeProvider: true,
      callHierarchyProvider: true,
      documentFormattingProvider: true,
      semanticTokensProvider: { legend: { tokenTypes: [...TOKEN_TYPES], tokenModifiers: [...TOKEN_MODIFIERS] }, full: true },
        inlayHintProvider: !!monitor,
        codeActionProvider: { codeActionKinds: [CodeActionKind.QuickFix, ...(monitor ? [CodeActionKind.Empty] : [])] },
        executeCommandProvider: { commands: ["rung.lsp.createFile", ...(monitor ? [MONITOR_COMMAND, STOP_MONITOR_COMMAND] : [])] },
      },
      serverInfo: { name: "rung", version: "0.3.9" },
    };
  });

  function watchWorkspace({ root, index }: { root: string; index: WorkspaceIndex }) {
    const configPath = join(root, CONFIG_FILE);
    const configUri = fileUri(configPath);
    let configRead = 0;
    async function refreshConfig() {
      const read = ++configRead;
      const text = await readFile(configPath, "utf8").catch((e: NodeJS.ErrnoException) => e.code === "ENOENT" ? null : undefined);
      if (disposed || read !== configRead || documents.all().some((d) => uriKey(d.uri) === uriKey(configUri))) return;
      if (text == null) {
        if (text === undefined) return; // a temporarily locked file keeps its diagnostics
        index.remove(configUri);
      } else index.set(configUri, text, 0);
      schedule(configUri);
    }
    // The PLC watcher only sees plc/. The config can also be created or replaced by another process.
    const watched = index.layout === "rung" ? join(root, "plc") : root;
    if (watched !== root) {
      try {
        watchers.push(watch(root, (_e, file) => {
          if (!file || String(file) === CONFIG_FILE) void refreshConfig();
        }).on("error", () => void refreshConfig()));
      } catch { /* the root may have gone away */ }
    }
    // Files rewritten by rung sync (or edited elsewhere) are re-read; open buffers win.
    try {
      // rung workspaces mirror into plc/; VCI exports and IEC projects are watched from the root
      watchers.push(watch(watched, { recursive: true }, (_e, file) => {
        if (!file || /(^|[\\/])\./.test(String(file))) return;
        if (watched === root && String(file) === CONFIG_FILE) void refreshConfig();
        // `rung init` in the open folder: from now on it is a rung workspace (system DBs, views and all)
        if (index.layout !== "rung" && (String(file) === CONFIG_FILE || String(file) === "plc")) {
          const indexedUris = [...index.docs.values()].filter((d) => d.parsed).map((d) => d.uri);
          const config = index.docs.get(configUri);
          index.docs.clear();
          if (config) index.set(config.uri, config.text, config.version);
          void index.load(root).then(() => {
            const open = documents.all().filter((d) => indexFor(d.uri) === index);
            for (const d of open) index.set(d.uri, d.getText(), d.version);
            // every file published or waiting to be, again against the new index
            for (const uri of new Set([...indexedUris, ...open.map((d) => d.uri)])) schedule(uri);
          });
          return;
        }
        if (index.layout === "rung" && watched === root && !/^plc[\\/]/i.test(String(file))) return;
        if (index.layout !== "rung" && !/\.(scl|db|udt|awl|st|xml|TcPOU|TcDUT|TcGVL|TcIO)$/i.test(String(file))) return;
        const uri = fileUri(join(watched, String(file)));
        if (indexFor(uri) !== index) return;
        const currentBuffer = () => documents.all().find((d) => uriKey(d.uri) === uriKey(uri));
        const open = currentBuffer();
        // an open buffer wins over the file; saved, its compile problems (which describe the file) show again. A file
        // deleted under it leaves the workspace all the same: VS Code holds documents open for a while after their tab
        // closes, and rung lint and the sync no longer see it. Saved again (or edited), the buffer is back.
        if (open)
          return void stat(sourcePath(uri)).then(
            () => {
              if (!index.docs.get(open.uri)) index.set(open.uri, open.getText(), open.version);
              schedule(open.uri);
            },
            (e: NodeJS.ErrnoException) => {
              if (e.code === "ENOENT" && index.docs.get(open.uri)) index.remove(open.uri);
              schedule(open.uri);
            },
          );
        void readSourceText(sourcePath(uri)).then(
          (t) => {
            if (currentBuffer()) return; // the editor may have opened the file while the read was in flight
            if (index.layout !== "rung" && /\.xml$/i.test(String(file)) && !isSimaticMl(t) && !/technology objects/i.test(String(file))) return;
            index.set(uri, t, 0);
            schedule(uri);
          },
          (e: NodeJS.ErrnoException) => {
            if (e.code !== "ENOENT" || currentBuffer()) return;
            index.remove(uri);
            schedule(uri);
          },
        );
      }).on("error", () => { /* the watched folder may be unavailable */ }));
    } catch {
      /* no plc folder yet */
    }
    void refreshConfig();
  }

  connection.onInitialized(async () => {
    if (!root) return;
    for (const workspace of workspaces) watchWorkspace(workspace);
    owner = await OwnerClient.connect(root);
    if (owner)
      await owner
        .subscribe((event, params) => {
          if (event === "diagnostics") void loadSyncDiagnostics();
          if (event === "phase") void showPhase(params as { phase: string; detail: string });
          if (event === "report" || event === "error") endPhase();
        })
        .catch(() => {});
    else pollTimer = setInterval(() => void loadSyncDiagnostics(), 2000);
  });

  documents.onDidChangeContent((e) => {
    if (TEST_FILE.test(e.document.uri)) return;
    if (e.document.languageId === "toml" && !isConfigUri(e.document.uri)) return;
    monitor?.stop(e.document.uri);
    const key = uriKey(e.document.uri);
    let index = indexFor(e.document.uri);
    if (index === emptyIndex) {
      index = new WorkspaceIndex();
      looseFiles.set(key, index);
    }
    index.set(e.document.uri, e.document.getText(), e.document.version);
    schedule(e.document.uri);
  });
  documents.onDidClose(async (e) => {
    const uri = e.document.uri;
    if (TEST_FILE.test(uri)) return;
    if (e.document.languageId === "toml" && !isConfigUri(uri)) return;
    monitor?.stop(uri);
    if (looseFiles.delete(uriKey(uri))) return schedule(uri);
    const index = indexFor(uri);
    const wasOpen = index.docs.get(uri);
    try {
      const saved = await readSourceText(sourcePath(uri));
      if (index.docs.get(uri) !== wasOpen) return;
      index.set(uri, saved, 0);
    } catch {
      if (index.docs.get(uri) !== wasOpen) return;
      index.remove(uri);
    }
    // unsaved edits thrown away: the file's problems are the disk's again
    schedule(uri);
  });

  connection.onCompletion((p) =>
    complete(indexFor(p.textDocument.uri), p.textDocument.uri, offsetOf(p.textDocument.uri, p.position), snippetSupport).map((c) => ({
      label: c.label,
      kind: COMPLETION_KIND[c.kind],
      ...(c.detail ? { detail: c.detail } : {}),
      ...(c.insertText ? { insertText: c.insertText } : {}),
      ...(c.snippet ? { insertTextFormat: InsertTextFormat.Snippet } : {}),
      ...(c.replaceStart !== undefined ? { textEdit: { range: range(p.textDocument.uri, c.replaceStart, offsetOf(p.textDocument.uri, p.position)), newText: c.insertText! } } : {}),
      ...(c.documentation ? { documentation: c.documentation } : {}),
    })),
  );
  connection.onSignatureHelp((p) => signatureHelp(indexFor(p.textDocument.uri), p.textDocument.uri, offsetOf(p.textDocument.uri, p.position)) ?? null);
  connection.onDocumentHighlight((p) => documentHighlights(indexFor(p.textDocument.uri), p.textDocument.uri, offsetOf(p.textDocument.uri, p.position)).map((h) => ({
    range: range(p.textDocument.uri, h.start, h.end),
    kind: h.kind === "write" ? DocumentHighlightKind.Write : DocumentHighlightKind.Read,
  })));
  connection.onHover((p) => {
    const h = hover(indexFor(p.textDocument.uri), p.textDocument.uri, offsetOf(p.textDocument.uri, p.position));
    return h ? { contents: { kind: MarkupKind.Markdown, value: h.markdown }, range: range(p.textDocument.uri, h.start, h.end) } : null;
  });
  connection.onDefinition((p) => {
    const index = indexFor(p.textDocument.uri);
    const d = definition(index, p.textDocument.uri, offsetOf(p.textDocument.uri, p.position));
    return d && index.docs.get(d.uri) ? { uri: d.uri, range: range(d.uri, d.start, d.end) } : null;
  });
  connection.onReferences((p) => {
    const index = indexFor(p.textDocument.uri);
    return references(index, p.textDocument.uri, offsetOf(p.textDocument.uri, p.position), p.context.includeDeclaration)
      .filter((l) => index.docs.get(l.uri))
      .map((l) => ({ uri: l.uri, range: range(l.uri, l.start, l.end) }));
  });
  // rung's own request: who writes and who reads what is under the cursor, with the line and the block
  // the declaration table: the block at the position (or the file's first) as sections and rows with exact ranges
  /** In a tag table: the bit memory a new tag gets, the next free one of its PLC. */
  const nextTagAddress = (uri: string) => (TAG_TEXT.test(uri) ? freeMemory(indexFor(uri), 1, uri) : undefined);
  connection.onRequest("rung/declarations", (p: { textDocument: { uri: string }; position?: { line: number; character: number } }) => {
    const index = indexFor(p.textDocument.uri);
    const doc = index.docs.get(p.textDocument.uri);
    if (!doc?.parsed) return null;
    const offset = p.position ? offsetOf(p.textDocument.uri, p.position) : undefined;
    const isFb = (name: string) => scopedTo(index, p.textDocument.uri).global(name)?.block?.kind === "FB";
    // the errors and warnings the editor shows, on the cells they are about
    return declarationModel(p.textDocument.uri, documents.get(p.textDocument.uri)?.version ?? 0, doc.text, doc.parsed, offset, isFb, diagnostics(index, p.textDocument.uri), nextTagAddress(p.textDocument.uri));
  });
  // the data types a declaration table offers: elementary, TIA's instruction FBs, the file's PLC's UDTs and FBs
  // a LAD block's networks as a ladder the editor draws (read-only), FBD/STL/SCL networks as text
  connection.onRequest("rung/ladder", async (p: { textDocument: { uri: string } }) => {
    const uri = p.textDocument.uri;
    const text = documents.get(uri)?.getText() ?? indexFor(uri).docs.get(uri)?.text ?? (await readSourceText(sourcePath(uri)).catch(() => undefined));
    if (text === undefined) return { error: "the file is not there" };
    try {
      return ladderOf(text);
    } catch (e) {
      return { error: (e as Error).message };
    }
  });
  connection.onRequest("rung/typeNames", (p: { textDocument: { uri: string } }) => ({
    elementary: ELEMENTARY_TYPES.filter((t) => t !== "Void"),
    types: [
      ...STANDARD.filter((s) => s.kind === "functionBlock").map((s) => ({ name: s.name, kind: "SFB" })),
      ...scopedTo(indexFor(p.textDocument.uri), p.textDocument.uri).allGlobals().filter((g) => g.kind === "UDT" || g.kind === "FB").map((g) => ({ name: `"${g.name}"`, kind: g.kind })),
    ],
  }));
  // a test file for the test table: its cases with exact ranges, what the block under test lets it set and expect,
  // and the keys that name nothing in that block
  const blockUnderTest = (test: TestModel, uri: string) => {
    const index = indexFor(uri);
    const name = test.block?.value;
    if (!name) return undefined;
    // plc: in the file, or the tests/<PLC>/ folder it is kept in
    const folder = /\/tests\/([^/]+)\/[^/]+$/.exec(uri)?.[1];
    const plc = test.plc?.value ?? folder;
    const all = index.allGlobals().filter((g) => (g.kind === "FB" || g.kind === "FC") && g.name.toLowerCase() === name.toLowerCase() && g.block);
    // with no PLC named, a name every candidate of which is in one PLC is that PLC's (copies of a block in conflict)
    const devices = new Set(all.map((x) => deviceOfUri(x.uri)?.toLowerCase()));
    const g = all.find((x) => plc && deviceOfUri(x.uri)?.toLowerCase() === plc.toLowerCase()) ?? (!plc && devices.size === 1 ? (all.find((x) => /\/plc\//.test(x.uri)) ?? all[0]) : undefined);
    const doc = g && index.docs.get(g.uri);
    return g && doc?.parsed ? declarationModel(g.uri, 0, doc.text, doc.parsed, g.block!.start) : undefined;
  };
  connection.onRequest("rung/testModel", (p: { textDocument: { uri: string } }) => {
    const doc = documents.get(p.textDocument.uri);
    if (!doc || !TEST_FILE.test(p.textDocument.uri)) return null;
    const model = testModel(doc.getText());
    const block = blockUnderTest(model, p.textDocument.uri);
    const symbols = block ? testSymbols(block) : [];
    const temps = block ? block.sections.filter((s) => s.title === "Temp").flatMap((s) => s.rows.map((r) => r.name)) : [];
    return { uri: p.textDocument.uri, version: doc.version, model, symbols, problems: block ? keyProblems(model, symbols, temps, block.block?.name) : [], ...(block ? {} : { noBlock: model.block ? `No block ${model.block.value} in this workspace` : "The file names no block:" }) };
  });
  connection.onRequest("rung/testEdit", (p: { textDocument: { uri: string; version: number }; op: TestOp }) => {
    const doc = documents.get(p.textDocument.uri);
    if (!doc || !TEST_FILE.test(p.textDocument.uri)) return { ok: false, reason: "The file is not open" };
    if (p.textDocument.version !== doc.version) return { ok: false, reason: "The file changed. Review this value again." };
    const text = doc.getText();
    const model = testModel(text);
    // what rung test would refuse (a name the block does not have, a value its type cannot hold) is not written
    const block = blockUnderTest(model, p.textDocument.uri);
    const symbols = block ? testSymbols(block) : [];
    const typeOf = (key: string) => symbols.find((s) => s.name.toLowerCase() === key.toLowerCase())?.type;
    const op = p.op;
    if (block && (op.op === "setValue" || op.op === "addEntry" || op.op === "setKey")) {
      const key = op.op === "setKey" ? op.newKey : op.key;
      const temps = block.sections.filter((s) => s.title === "Temp").flatMap((s) => s.rows.map((r) => r.name));
      const unknown = keyProblem(key.trim(), symbols, temps, block.block?.name);
      if (unknown) return { ok: false, reason: unknown };
      const current = model.cases[op.case]?.steps[op.step]?.[op.part]?.entries.find((e) => e.key === op.key)?.value;
      const value = op.op === "setKey" ? current : op.value;
      const type = typeOf(key.trim());
      const bad = type && value !== undefined ? valueProblem(type, value) : undefined;
      if (bad) return { ok: false, reason: bad };
    }
    const plan = planTestEdit(text, model, op, { isString: (key) => /^W?(STRING|CHAR)\b/i.test(typeOf(key) ?? "") });
    if (!plan.ok) return plan;
    return { ok: true, version: doc.version, edits: plan.edits.map((e) => ({ range: { start: doc.positionAt(e.start), end: doc.positionAt(e.end) }, old: e.old, newText: e.text })) };
  });
  // a new object's file (the new-object wizard): its path and TIA Portal's text for it, or why it cannot be made
  connection.onRequest("rung/newObject", async (p: NewObjectRequest) => {
    if (!root) return { reason: "No rung workspace is open." };
    if (!p || typeof p.name !== "string" || typeof p.plc !== "string" || !["FB", "FC", "DB", "UDT", "TAGS"].includes(p.kind)) return { reason: "Not a new object." };
    return workspaceNewObject(index, root, p);
  });
  // a block's first test (Create test): its text and path, and the test files that already name the block
  connection.onRequest("rung/testSkeleton", async (p: { textDocument: { uri: string }; position?: { line: number; character: number } }) => {
    const index = indexFor(p.textDocument.uri);
    const doc = index.docs.get(p.textDocument.uri);
    if (!doc?.parsed) return null;
    const offset = p.position ? offsetOf(p.textDocument.uri, p.position) : undefined;
    const model = declarationModel(p.textDocument.uri, 0, doc.text, doc.parsed, offset);
    if (!model.block) return null;
    const root = workspaceFor(p.textDocument.uri)?.root;
    const device = deviceOfUri(p.textDocument.uri);
    const plcs = new Set([...index.docs.keys()].map((u) => deviceOfUri(u)).filter(Boolean));
    const skeleton = testSkeleton(model, { ...(device ? { plc: device } : {}), severalPlcs: plcs.size > 1 });
    return { ...skeleton, existing: root ? await testFilesOf(root, model.block.name, device) : [] };
  });
  // rows pasted into a declaration table, read for a preview (nothing is written)
  // the Live Values pick list: what can follow "DB".a. (read-only, from the index)
  connection.onRequest("rung/members", (p: { path?: unknown }) => (Array.isArray(p?.path) ? pathMembers(index, p.path.map(String)) : []));
  connection.onRequest("rung/declarationPaste", (p: { text: string }) => parsePastedRows(typeof p?.text === "string" ? p.text : ""));
  // a declaration table's edit: the text edits for one operation, against the version the table showed
  connection.onRequest("rung/declarationEdit", (p: { textDocument: { uri: string; version: number }; position?: { line: number; character: number }; op: DeclOp }) => {
    const doc = indexFor(p.textDocument.uri).docs.get(p.textDocument.uri);
    const live = documents.get(p.textDocument.uri)?.version ?? 0;
    if (!doc?.parsed) return { ok: false, reason: "The file is not open" };
    if (p.textDocument.version !== live) return { ok: false, reason: "The file changed. Review this value again." };
    const offset = p.position ? offsetOf(p.textDocument.uri, p.position) : undefined;
    const plan = planDeclarationEdit(doc.text, declarationModel(p.textDocument.uri, live, doc.text, doc.parsed, offset, undefined, [], nextTagAddress(p.textDocument.uri)), p.op);
    if (!plan.ok) return plan;
    return { ok: true, version: plan.version, edits: plan.edits.map((e) => ({ range: range(p.textDocument.uri, e.start, e.end), old: e.old, newText: e.text })) };
  });
  // what the interface in the editor (saved or not) breaks against the version TIA Portal has
  connection.onRequest("rung/impact", async (p: { textDocument: { uri: string } }) => {
    const root = workspaceFor(p.textDocument.uri)?.root;
    if (!root) return { reason: "No rung workspace is open." };
    const before = await baseText(root, p.textDocument.uri);
    if (before === undefined) return { reason: "This block is not in TIA Portal yet (never synced): nothing uses it there." };
    return interfaceImpact(indexFor(p.textDocument.uri), p.textDocument.uri, before, await workspaceTests(root)) ?? { reason: "The file holds no FB, FC or PLC data type." };
  });
  connection.onRequest("rung/usages", (p: { textDocument: { uri: string }; position: { line: number; character: number } }) => {
    const index = indexFor(p.textDocument.uri);
    const r = usagesAt(index, p.textDocument.uri, offsetOf(p.textDocument.uri, p.position));
    const line = (uri: string, start: number) => {
      const text = index.docs.get(uri)?.text ?? "";
      const from = text.lastIndexOf("\n", start - 1) + 1;
      const to = text.indexOf("\n", start);
      return text.slice(from, to < 0 ? undefined : to).trim();
    };
    const out = (s: UsageSite) => ({
      uri: s.uri,
      range: range(s.uri, s.start, s.end),
      kind: s.kind,
      block: s.block,
      text: line(s.uri, s.start),
      ...(s.calledFrom ? { calledFrom: s.calledFrom.map((c) => ({ block: c.block, uri: c.uri, range: range(c.uri, c.start, c.start) })) } : {}),
      ...(s.through ? { through: { block: s.through.block, param: s.through.param, uri: s.through.uri, range: range(s.through.uri, s.through.start, s.through.start), text: line(s.through.uri, s.through.start) } } : {}),
      ...(s.whole ? { whole: true } : {}),
      ...(s.handedTo ? { handedTo: s.handedTo } : {}),
    });
    const list = (l: UsageSite[]) => l.filter((s) => index.docs.get(s.uri)).map(out);
    return { writes: list(r.writes), reads: list(r.reads), ...(r.handedOn ? { handedOn: list(r.handedOn) } : {}), ...(r.hmi ? { hmi: r.hmi } : {}) };
  });
  connection.onRenameRequest(async (p) => {
    const uri = p.textDocument.uri;
    const index = indexFor(uri);
    const root = workspaceFor(uri)?.root;
    // a test file's keys follow a parameter's rename; renaming from the test file is the YAML editor's
    if (TEST_FILE.test(uri)) return null;
    const offset = offsetOf(uri, p.position);
    const target = renameTarget(index, uri, offset);
    if (target) {
      // a block, data type or DB: renamed in TIA Portal, so its uses there follow too, and rung writes the files
      if (!root || !options.renamer) throw new Error(`"${target.name}" is renamed in TIA Portal: rung rename "${target.name}" ${p.newName}`);
      // rung renames what is on disk and rewrites the files that follow: an unsaved buffer would name another
      // object, or overwrite that rewrite when saved
      const unsaved: string[] = [];
      for (const d of documents.all()) {
        if (indexFor(d.uri) !== index) continue;
        const disk = await readFile(sourcePath(d.uri), "utf8").catch(() => undefined);
        if (disk !== d.getText()) unsaved.push(relative(root, sourcePath(d.uri)).split(sep).join("/"));
      }
      if (unsaved.length) throw new Error(`Save ${unsaved.join(", ")} first: rung renames "${target.name}" in TIA Portal and in the files on disk`);
      const done = await options.renamer.rename(target.uri, p.newName);
      const followed = done.users ? `; ${done.users} ${done.users === 1 ? "file that uses it follows" : "files that use it follow"}` : "";
      void connection.sendNotification("window/showMessage", { type: MessageType.Info, message: `Renamed "${target.name}" to "${p.newName}" in TIA Portal${followed}` }).catch(() => undefined);
      if (done.newUri) void connection.window.showDocument({ uri: done.newUri }).catch(() => undefined);
      return { changes: {} };
    }
    const r = rename(index, uri, offset, p.newName);
    if (!Array.isArray(r)) throw new Error(r.error);
    const changes: Record<string, { range: ReturnType<typeof range>; newText: string }[]> = {};
    for (const e of r) (changes[e.uri] ??= []).push({ range: range(e.uri, e.start, e.end), newText: e.newText });
    // a block's parameter is named by its tests too: set: { Start: true }, expect: { "Data.Running": true }
    const decl = r[0];
    const block = decl && index.blockAt(decl.uri, decl.start);
    const v = block?.vars.find((x) => x.start === decl!.start);
    if (root && block && v && (block.kind === "FB" || block.kind === "FC") && ["Input", "Output", "InOut", "Static"].includes(v.section))
      for (const [file, edits] of await testKeyEdits(root, block.name, v.name, p.newName, deviceOfUri(decl!.uri))) changes[fileUri(file)] = edits;
    if (root && decl) for (const [file, edits] of await nestedTestKeyEdits(root, index, decl, p.newName))
      (changes[fileUri(file)] ??= []).push(...edits);
    return { changes };
  });
  connection.onCodeAction((p) => {
    const uri = p.textDocument.uri;
    const fixes = codeActions(indexFor(uri), uri, offsetOf(uri, p.range.start), offsetOf(uri, p.range.end)).map((f) => {
      const byUri = new Map<string, { range: ReturnType<typeof range>; newText: string }[]>();
      for (const e of f.edits) byUri.set(e.uri, [...(byUri.get(e.uri) ?? []), { range: range(e.uri, e.start, e.end), newText: e.newText }]);
      const documentChanges = [...byUri].map(([u, edits]) => ({ textDocument: { uri: u, version: documents.get(u)?.version ?? null }, edits }));
      return {
        title: f.title,
        kind: CodeActionKind.QuickFix,
        isPreferred: !!f.preferred,
        diagnostics: p.context.diagnostics.filter((d) => d.code === f.code),
        edit: { documentChanges },
        // a new file is written by the server with its content (an LSP create-file edit carries none)
        ...(f.create ? { command: { title: f.title, command: "rung.lsp.createFile", arguments: [f.create.uri, f.create.text] } } : {}),
      };
    });
    return [...fixes, ...(p.context.only?.length && !p.context.only.includes(CodeActionKind.Empty) ? [] : monitor?.actions(uri) ?? [])];
  });
  connection.languages.inlayHint.on((p) => monitor?.hints(p.textDocument.uri, p.range) ?? []);
  connection.onExecuteCommand(async (p) => {
    if (p.command === MONITOR_COMMAND || p.command === STOP_MONITOR_COMMAND) {
      const [uri, instance] = p.arguments ?? [];
      if (typeof uri !== "string" || (instance !== undefined && typeof instance !== "string")) return;
      if (p.command === STOP_MONITOR_COMMAND) monitor?.stop(uri);
      else if (documents.get(uri)) await monitor?.start(uri, instance);
      return;
    }
    if (p.command !== "rung.lsp.createFile") return;
    const [uri, text] = (p.arguments ?? []) as [string, string];
    if (typeof uri !== "string") return;
    const root = workspaceFor(uri)?.root;
    if (!root) return;
    const path = sourcePath(uri);
    // only new sources inside the workspace's plc folder
    if (!resolve(path).toLowerCase().startsWith(resolve(root, "plc").toLowerCase() + sep) || !/\.(scl|db|udt)$/i.test(path)) return;
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text, { flag: "wx" }).catch(() => {}); // never over an existing file
  });
  connection.onWorkspaceSymbol((p) =>
    workspaceSymbols(index, p.query).map((s) => ({ name: s.name, kind: globalKind(s), location: { uri: s.uri, range: range(s.uri, s.start, s.end) }, ...(s.container ? { containerName: s.container } : {}) })),
  );
  connection.languages.semanticTokens.on((p) => {
    const index = indexFor(p.textDocument.uri);
    const doc = index.docs.get(p.textDocument.uri);
    const data: number[] = [];
    if (!doc) return { data };
    let line = 0;
    let char = 0;
    for (const tk of semanticTokens(index, p.textDocument.uri)) {
      const a = doc.lines.position(tk.start);
      const b = doc.lines.position(tk.end);
      if (a.line !== b.line) continue; // a token is on one line
      data.push(a.line - line, a.line === line ? a.character - char : a.character, b.character - a.character, TOKEN_TYPES.indexOf(tk.type), tk.modifiers.reduce((m, x) => m | (1 << TOKEN_MODIFIERS.indexOf(x)), 0));
      line = a.line;
      char = a.character;
    }
    return { data };
  });
  // call hierarchy: items carry the block in data; ranges become positions in their own files
  const lspRange = (uri: string, start: number, end: number) => {
    const d = indexFor(uri).docs.get(uri);
    return d ? { start: d.lines.position(start), end: d.lines.position(end) } : { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
  };
  const toItem = (it: HierarchyItem) => ({
    name: it.name,
    kind: it.kind === "FB" ? SymbolKind.Class : SymbolKind.Function,
    detail: it.kind,
    uri: it.uri,
    range: lspRange(it.uri, it.start, it.end),
    selectionRange: lspRange(it.uri, it.nameStart, it.nameEnd),
    data: it,
  });
  connection.languages.callHierarchy.onPrepare((p) => {
    const index = indexFor(p.textDocument.uri);
    const d = index.docs.get(p.textDocument.uri);
    const it = d ? prepareCallHierarchy(index, p.textDocument.uri, d.lines.offset(p.position.line, p.position.character)) : undefined;
    return it ? [toItem(it)] : null;
  });
  connection.languages.callHierarchy.onIncomingCalls((p) => {
    const it = p.item.data as HierarchyItem;
    return incomingCalls(indexFor(it.uri), it).map((c) => ({ from: toItem(c.from), fromRanges: c.ranges.map((r) => lspRange(c.from.uri, r.start, r.end)) }));
  });
  connection.languages.callHierarchy.onOutgoingCalls((p) => {
    const it = p.item.data as HierarchyItem;
    return outgoingCalls(indexFor(it.uri), it).map((c) => ({ to: toItem(c.to), fromRanges: c.ranges.map((r) => lspRange(it.uri, r.start, r.end)) }));
  });
  // Format Document: SCL as TIA Portal writes it (format.ts); TwinCAT/IEC files and text with errors are left alone
  connection.onDocumentFormatting((p) => {
    const doc = documents.get(p.textDocument.uri);
    if (!doc || !/\.scl$/i.test(p.textDocument.uri)) return [];
    const text = doc.getText();
    const formatted = formatScl(text);
    if (formatted === undefined || formatted === text) return [];
    return [{ range: { start: { line: 0, character: 0 }, end: doc.positionAt(text.length) }, newText: formatted }];
  });
  connection.onFoldingRanges((p) => {
    const doc = indexFor(p.textDocument.uri).docs.get(p.textDocument.uri);
    return doc ? foldingRanges(doc) : [];
  });
  connection.onDocumentSymbol((p) => {
    const conv = (s: OutlineSymbol): DocumentSymbol => ({
      name: s.name,
      ...(s.detail ? { detail: s.detail } : {}),
      kind: OUTLINE_KIND[s.kind],
      range: range(p.textDocument.uri, s.start, s.end),
      selectionRange: range(p.textDocument.uri, s.start, s.end),
      children: s.children.map(conv),
    });
    return outline(indexFor(p.textDocument.uri), p.textDocument.uri).map(conv);
  });
  // the editor may end the process right after the answer: the PLC's Web API session is logged out first
  connection.onShutdown(async () => {
    dispose();
    await monitor?.closed(3000);
  });

  let disposed = false;
  function dispose() {
    disposed = true;
    monitor?.stop(undefined, false);
    for (const watcher of watchers) watcher.close();
    clearInterval(pollTimer);
    owner?.close();
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
    clearTimeout(restTimer);
  }

  documents.listen(connection);
  connection.listen();
  return { connection, index, dispose };
}
