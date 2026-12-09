// SPDX-License-Identifier: BUSL-1.1
// `rung lsp --stdio` at the protocol level, as Neovim, Zed and VS Code talk to it: the lifecycle (nothing before
// initialize, nothing after shutdown, exit codes), positions in UTF-16 code units on lines with umlauts, Cyrillic
// and an emoji, in open files and in closed ones saved with a BOM, and cancellation.
import { describe, it, expect, afterEach } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const FB = 'FUNCTION_BLOCK "Förderband"\nVERSION : 0.1\n   VAR\n      count : Int;\n   END_VAR\n\nBEGIN\n\t(* Größe Насос 🙂 *) #count := #count + 1;\nEND_FUNCTION_BLOCK\n';
const MAIN = 'ORGANIZATION_BLOCK "Main"\nVERSION : 0.1\nVAR_TEMP\n   t : Int;\nEND_VAR\nBEGIN\n\t#t := 1;\nEND_ORGANIZATION_BLOCK\n';
type Problem = { code: string; severity: number; message: string; range: { start: { line: number } } };
type Publication = { uri: string; diagnostics: Problem[] };
type Msg = { id?: number; method?: string; params?: Publication; result?: unknown; error?: { code: number; message: string } };

const roots: string[] = [];
const procs: { p: ChildProcess; exited: Promise<unknown> }[] = [];
afterEach(async () => {
  // the server runs in the folder: Windows removes it only once the process is gone
  for (const { p, exited } of procs.splice(0)) {
    p.kill();
    await exited;
  }
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true });
});

function server(fb = FB) {
  const root = mkdtempSync(join(tmpdir(), "rung-lsp-protocol-"));
  roots.push(root);
  const blocks = join(root, "plc", "PLC_1", "blocks");
  mkdirSync(blocks, { recursive: true });
  writeFileSync(join(root, "rung.toml"), 'format = 1\n[project]\npath = "offline-only.ap21"\ntiaVersion = "V21"\n');
  // saved by an editor that writes a BOM; no editor shows it as a character
  const uri = pathToFileURL(join(blocks, "Förderband.scl")).href;
  writeFileSync(join(blocks, "Förderband.scl"), "\uFEFF" + fb);
  writeFileSync(join(blocks, "Main.scl"), MAIN);
  const p = spawn(process.execPath, [cli, "lsp", "--stdio"], { cwd: root, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const { promise: problems, resolve: published } = Promise.withResolvers<Problem[]>();
  let buf = Buffer.alloc(0);
  const waiting = new Map<number, (m: Msg) => void>();
  p.stdout!.on("data", (d: Buffer) => {
    buf = Buffer.concat([buf, d]);
    for (;;) {
      const h = buf.indexOf("\r\n\r\n");
      if (h < 0) return;
      const len = Number(/Content-Length: (\d+)/i.exec(buf.subarray(0, h).toString())![1]);
      if (buf.length < h + 4 + len) return;
      const m = JSON.parse(buf.subarray(h + 4, h + 4 + len).toString("utf8")) as Msg;
      buf = buf.subarray(h + 4 + len);
      if (m.id !== undefined && !m.method) waiting.get(m.id)?.(m);
      else if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: null }); // the server's own requests
      else if (m.method === "textDocument/publishDiagnostics" && m.params?.uri === uri) published(m.params.diagnostics);
    }
  });
  const exited = new Promise<number | null>((r) => p.on("exit", (code) => r(code)));
  procs.push({ p, exited });
  const send = (m: object) => {
    const s = JSON.stringify(m);
    p.stdin!.write(`Content-Length: ${Buffer.byteLength(s)}\r\n\r\n${s}`);
  };
  let id = 0;
  const request = (method: string, params?: unknown) =>
    new Promise<Msg>((r) => {
      const i = ++id;
      waiting.set(i, r);
      send({ jsonrpc: "2.0", id: i, method, params });
    });
  const notify = (method: string, params?: unknown) => send({ jsonrpc: "2.0", method, params });
  const initialize = async () => {
    const r = await request("initialize", { processId: null, rootUri: pathToFileURL(root).href, capabilities: { general: { positionEncodings: ["utf-8", "utf-16"] } } });
    notify("initialized", {});
    return r;
  };
  return { request, notify, initialize, uri, root, problems, exited, lastId: () => id };
}

const at = (uri: string, line: number, character: number) => ({ textDocument: { uri }, position: { line, character } });
// `#count` after the comment on line 7: the tab, `(* Größe Насос 🙂 *) ` (the emoji is two UTF-16 code units)
const COUNT = "\t(* Größe Насос 🙂 *) ".length;

describe("rung lsp at the protocol level", () => {
  it("publishes the same SCL compile diagnostics that rung lint reports", async () => {
    const s = server(`FUNCTION_BLOCK "Förderband"
VAR_INPUT
  en : Bool;
END_VAR
VAR_TEMP
  r : Real;
  x : Int;
END_VAR
BEGIN
  "Unmirrored"(EN := TRUE);
  #x := 12 / (1 / 159);
  #r := 2.0 / (1.5 - 1.5);
END_FUNCTION_BLOCK
`);
    const codes = ["RESERVED_PARAMETER", "EN_ARGUMENT", "DIVISION_BY_ZERO"];
    const lint = spawnSync(process.execPath, [cli, "lint", "--json"], { cwd: s.root, encoding: "utf8", windowsHide: true });
    expect(lint.stderr).toBe("");
    const cliProblems = JSON.parse(lint.stdout).items
      .filter((d: { code: string }) => codes.includes(d.code));
    expect(cliProblems.map((d: { code: string }) => d.code)).toEqual([...codes, "DIVISION_BY_ZERO"]);
    expect(lint.status).toBe(1);
    await s.initialize();
    const lspProblems = (await s.problems).filter((d) => codes.includes(d.code)).map((d) => ({
      code: d.code, line: d.range.start.line + 1, severity: d.severity, message: d.message,
    }));
    expect(lspProblems).toEqual(cliProblems.map((d: { code: string; line: number; severity: string; message: string; tiaLine?: number }) => ({
      code: d.code, line: d.line, severity: d.severity === "error" ? 1 : 2,
      message: d.message + (d.tiaLine ? ` (TIA line ${d.tiaLine})` : ""),
    })));
  });

  it("refuses requests before initialize and drops notifications", async () => {
    const s = server();
    const early = await s.request("textDocument/hover", at(s.uri, 0, 0));
    expect(early.error?.code).toBe(-32002);
    s.notify("textDocument/didOpen", { textDocument: { uri: s.uri, languageId: "scl", version: 1, text: "garbage" } });
    const init = await s.initialize();
    expect(init.result).toBeTruthy();
    // the didOpen before initialize did not count: the server reads the file
    const h = await s.request("textDocument/hover", at(s.uri, 7, COUNT + 2));
    expect(JSON.stringify(h.result)).toContain("count");
  });

  it("counts UTF-16 code units, in open files and in closed ones with a BOM", async () => {
    const s = server();
    const init = await s.initialize();
    const enc = (init.result as { capabilities: { positionEncoding?: string } }).capabilities.positionEncoding;
    expect(enc === undefined || enc === "utf-16").toBe(true);
    const ranges = async () => {
      const refs = (await s.request("textDocument/references", { ...at(s.uri, 7, COUNT + 2), context: { includeDeclaration: true } })).result as { range: { start: { line: number; character: number } } }[];
      const sym = (await s.request("workspace/symbol", { query: "Förderband" })).result as { location: { range: unknown } }[];
      return { refs: refs.map((r) => `${r.range.start.line}:${r.range.start.character}`), block: sym[0]!.location.range };
    };
    const closed = await ranges();
    expect(closed.refs).toEqual(["3:6", `7:${COUNT}`, `7:${COUNT + 10}`]);
    expect(closed.block).toEqual({ start: { line: 0, character: 15 }, end: { line: 0, character: 27 } });
    s.notify("textDocument/didOpen", { textDocument: { uri: s.uri, languageId: "scl", version: 1, text: FB } });
    expect(await ranges()).toEqual(closed);
    const hover = (await s.request("textDocument/hover", at(s.uri, 7, COUNT + 2))).result as { range: unknown };
    expect(hover.range).toEqual({ start: { line: 7, character: COUNT }, end: { line: 7, character: COUNT + 6 } });
    // an edit right after the emoji, in UTF-16 positions: #count moves one on
    const emoji = "	(* Größe Насос 🙂".length;
    s.notify("textDocument/didChange", { textDocument: { uri: s.uri, version: 2 }, contentChanges: [{ range: { start: { line: 7, character: emoji }, end: { line: 7, character: emoji } }, text: "!" }] });
    const after = (await s.request("textDocument/hover", at(s.uri, 7, COUNT + 3))).result as { range: unknown };
    expect(after.range).toEqual({ start: { line: 7, character: COUNT + 1 }, end: { line: 7, character: COUNT + 7 } });
  });

  it("answers a cancelled request (a result or RequestCancelled) and keeps serving", async () => {
    const s = server();
    await s.initialize();
    const pending = s.request("workspace/symbol", { query: "" });
    s.notify("$/cancelRequest", { id: s.lastId() });
    const r = await pending;
    expect(r.error === undefined || r.error.code === -32800).toBe(true);
    s.notify("$/cancelRequest", { id: 999 }); // not a request of ours: ignored
    expect(((await s.request("workspace/symbol", { query: "Main" })).result as unknown[]).length).toBe(1);
  });

  it("refuses requests after shutdown and exits with 0 on exit", async () => {
    const s = server();
    await s.initialize();
    expect((await s.request("shutdown")).error).toBeUndefined();
    expect((await s.request("textDocument/hover", at(s.uri, 0, 0))).error?.code).toBe(-32600);
    s.notify("exit");
    expect(await s.exited).toBe(0);
  });

  it("exits with 1 on exit without shutdown", async () => {
    const s = server();
    await s.initialize();
    s.notify("exit");
    expect(await s.exited).toBe(1);
  });
});
