// SPDX-License-Identifier: BUSL-1.1
// One two-way reconciliation pass between the workspace and TIA Portal (rung sync; rung watch repeats it).
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import {
  BlobStore,
  Journal,
  MAX_ABSOLUTE_PATH,
  WorkspaceError,
  addressToStem,
  blockNumberKind,
  bundleHash,
  declaredBlockNumber,
  normalizeText,
  escapeSegment,
  formatAddress,
  ignoredSourceReason,
  isContained,
  parseAddress,
  pathKey,
  pathToAddress,
  preflight,
  publishBundle,
  replaceGuarded,
  sha256,
  shellPath,
  writeFileAtomic,
  type ObjectState,
  type RungConfig,
  type StateFile,
  type StateStore,
} from "@rung/core";
import { BridgeError, WarningCodes, type BridgeClient, type CompileMessage } from "@rung/bridge-client";
import { preparePass, takeInventory, type Inventory, type Warning } from "./inventory.js";
import { SOURCE_FORMS, mergeBundle, mergeText } from "./merge.js";
import {
  baseBundle,
  buildState,
  diskHash,
  isLockError,
  isReadOnlyEntry,
  localStatus,
  markUsersStale,
  stillNamingOld,
  caseOrphan,
  readOnlyReason,
  renameInTests,
  renamesInTia,
  mapStaged,
  planPublication,
  readBundle,
  rel2abs,
  stageExport,
  stageForImport,
  type BridgeLike,
  type StagedExport,
} from "./objects.js";
import { FATAL_BRIDGE_CODES, isFresh } from "./pull.js";
import { placeCompileMessages } from "./compile-lines.js";
import { dryState, type Plan, type PlanEntry } from "./plan.js";
import { readTombstones, recordTombstone, sameAsTombstone, tombstoneOf } from "./tombstones.js";

export type SyncBridge = BridgeLike & Pick<BridgeClient, "importObject" | "compile"> & Partial<Pick<BridgeClient, "receipts" | "receiptLosses" | "archive">>;

export interface Diagnostic {
  address: string;
  /** Workspace-relative path of the primary file. */
  path: string;
  severity: "error" | "warning" | "info";
  code: string;
  message: string;
  line?: number;
  tiaLine?: number;
  column?: number;
  /** TIA revision the object had when the message was produced. */
  revision?: string;
  /** The object's files when the message was produced: a compile message stands while they do (an inconsistent
   *  block's TIA revision is not stable from one listing to the next, its files are). */
  fileHash?: string;
}

export interface SyncReport {
  exported: number;
  imported: number;
  created: number;
  merged: number;
  unchanged: number;
  conflicts: number;
  removed: number;
  pendingDeletes: number;
  warnings: Warning[];
  diagnostics: Diagnostic[];
  /** A quick pass (syncQuick): the objects it looked at; its warnings and diagnostics are about those alone. */
  objects?: string[];
  /** A quick pass TIA Portal refused an import of as stale: a complete pass merges that object and reports with this one. */
  needsComplete?: boolean;
  /** Files moved in this pass; JSON carries every file, terminals show a bounded sample. */
  changes?: { path: string; action: "export" | "import" | "create" | "merge" | "remove" | "restore"; relaid?: boolean }[];
  /** A preview (SyncOptions.preview): what the pass would have done. */
  plan?: Plan;
  /** The archive TIA Portal wrote before this pass's first write of the day (sync.backup = "daily"). */
  backup?: { path: string; bytes: number };
  /** What this pass compiled in TIA Portal (addresses), so a clean compile can say so. */
  compiled?: string[];
  /** The PLCs this pass compiled whole (sync.compile = "all"): their compile messages answer every older one. */
  compiledPlcs?: string[];
}

const backupsFile = (root: string) => join(root, ".rung", "backups.json");

/** The day's first write is due an archive: none yet today, or the last one was of another project. */
async function backupDue(root: string, cfg: RungConfig, now: number): Promise<boolean> {
  try {
    const last = JSON.parse(await readFile(backupsFile(root), "utf8")) as { at?: number; project?: string };
    return last.project !== cfg.project.path || typeof last.at !== "number" || new Date(last.at).toDateString() !== new Date(now).toDateString();
  } catch {
    return true;
  }
}

export async function recordBackup(root: string, cfg: RungConfig, path: string, now: number): Promise<void> {
  await writeFileAtomic(backupsFile(root), JSON.stringify({ at: now, project: cfg.project.path, path }, null, 2) + "\n");
}

export interface SyncOptions {
  config: RungConfig;
  now?: () => number;
  onProgress?: (done: number, total: number) => void;
  /**
   * The caller combines this report with another before it hands it on (rung watch) and marks its SOURCE_LOSS
   * warnings as told itself (lossesTold); otherwise syncOnce does as it returns.
   */
  lossesToldByCaller?: boolean;
  /**
   * Imports TIA Portal refused, kept across passes by rung watch: the same content is not sent again while
   * neither the file nor anything in TIA Portal changed (it would be refused again, every poll). A one-shot
   * rung sync passes none and always tries.
   */
  refused?: Map<string, Refusal>;
  /**
   * How long an object TIA Portal gives no revision for (watch and force tables, which it exports each time to
   * compare) counts as checked: rung watch sets it so it does not export every table on every poll. Imports compare
   * the real content first, so a TIA edit seen later is merged, never overwritten. A one-shot rung sync checks always.
   */
  unversionedMs?: number;
  /**
   * rung sync --preview: the pass decides as it always does, on a copy of the state, and writes nothing: no import, no
   * file, no state on disk, no diagnostics. It plans as if writes were on; the report's plan says what it would do.
   */
  preview?: boolean;
  /** What the pass is doing now, for editors to show: sending a file to TIA Portal, compiling, archiving. */
  /** Tag-table checks supplied by the caller, avoiding a sync → lsp dependency cycle. */
  validateTags?: (path: string, text: string) => { code: string; message: string; line: number }[];
  onPhase?: (phase: "sending" | "compiling" | "archiving", detail: string) => void;
}

export interface Refusal {
  /** What was sent and what TIA Portal held besides the object (see refusalKey). */
  key: string;
  code: string;
  message: string;
}

/** Bridge answers to an import that the same content gets again from the same project. */
const REFUSALS = new Set(["IMPORT_FAILED", "UNSUPPORTED_OBJECT", "BAD_REQUEST", "READ_ONLY", "NAME_TAKEN"]);

interface ImportJob {
  address: string;
  name: string;
  form: string;
  stem: string;
  bundle: Record<string, string>;
  /** For a merge: the workspace files the merged bundle was made from. */
  local?: Record<string, string>;
  /** For a merge: TIA Portal's version it was merged with. */
  tia?: Record<string, string>;
  /** TIA revision the bundle was based on, or "absent" for a new object. */
  expected: string;
  /** Raw disk hashes of the files as read, used to guard the canonical rewrite. */
  captured: StateFile[];
  kind: "update" | "create" | "merge";
  rank: number;
  deps: string[];
}

/** What the bridge adds to an import's answer that the person must know: the import itself went in. */
/** Text forms whose start values the bridge can read from the text itself (SIMATIC SD keeps them elsewhere). */
const BASE_CHECKED_FORMS = new Set(["scl", "db", "udt", "awl"]);

const IMPORT_HINTS: Readonly<Record<string, string>> = {
  SAVE_FAILED: "in TIA Portal, but saving the project failed: save it in TIA Portal, or a crash of TIA Portal loses it",
  SAVE_HELD: "in TIA Portal, not saved: TIA Portal had unsaved changes of its own, and a save would have saved them too. Save the project in TIA Portal",
  PASSWORD_PROMPT_CANCELLED: "TIA Portal asked for a know-how protection password during the import; rung cancelled it",
};

/**
 * Why a file may not go to TIA Portal with the block number it declares, or undefined. TIA Portal takes a number
 * another block of the kind has, without a word (seen live on V20: a second FC10, and the next compile moved the
 * automatically numbered original to FC11), and a source naming its block FC 10 replaces the block of that number.
 * The bridge refuses it too; this says it before anything is sent, in the preview as well.
 */
function numberClash(job: ImportJob, inv: Inventory, queue: ImportJob[]): { message: string; detail: string } | undefined {
  const declared = (j: ImportJob) => (parseAddress(j.address).kind === "block" ? declaredBlockNumber(j.form, j.bundle["." + j.form] ?? "") : undefined);
  const d = declared(job);
  if (!d) return undefined;
  const { device, name } = parseAddress(job.address);
  const at = `${d.kind}${d.number}`;
  const holds = (e: { blockType?: string; number?: number; kind: string }) => e.kind === "block" && blockNumberKind(e.blockType) === d.kind && e.number === d.number;
  const blocks = inv.items.filter((i) => i.address.device === device);
  if (blocks.some((i) => i.entry.address === job.address && holds(i.entry))) return undefined; // its own number
  const other = blocks.find((i) => i.entry.address !== job.address && holds(i.entry));
  const source = job.form === "scl" || job.form === "awl" || job.form === "db";
  if (other) {
    const otherName = parseAddress(other.entry.address).name;
    if (source) return { detail: `not sent: ${d.as} would replace ${otherName} in TIA Portal`, message: `The source names its block ${d.as}, and ${at} is ${otherName} in TIA Portal: TIA Portal would replace ${otherName} with this block. Give the block a name instead of a number. Nothing was sent to TIA Portal` };
    return { detail: `not sent: ${at} is ${otherName} in TIA Portal`, message: `${name} declares ${at} (${d.as}), but ${at} is ${otherName} in TIA Portal. TIA Portal would give both blocks that number, and its next compile moves or refuses one of them. Write a free ${d.kind} number in the file instead. Nothing was sent to TIA Portal` };
  }
  const twin = queue.find((j) => j !== job && parseAddress(j.address).device === device && declared(j)?.kind === d.kind && declared(j)?.number === d.number);
  if (!twin) return undefined;
  const twinPath = twin.captured.find((c) => c.role === "primary")?.path ?? twin.stem + "." + twin.form;
  return { detail: `not sent: ${twinPath} declares ${at} too`, message: `${name} declares ${at} (${d.as}), and ${twinPath} declares ${at} too: TIA Portal would give both blocks that number. Write a free ${d.kind} number in one of the files instead. Nothing was sent to TIA Portal` };
}

const stemOf = (s: Pick<ObjectState, "path" | "form">) => s.path.slice(0, -(s.form.length + 1));
/** TIA Portal's names ignore letter case on every platform, whatever the filesystem under the workspace does. */
const nameKey = (p: string) => p.normalize("NFC").toLowerCase();

/** Why a file edit stays in the workspace: writes not turned on for this copy, or sync.import = "manual". */
const notSent = (cfg: RungConfig, what: string): [string, string] =>
  cfg.writesOff ? ["WRITES_OFF", `${what} not sent to TIA Portal: writes are off in this workspace (rung writes on)`] : ["IMPORT_MANUAL", `${what} not sent to TIA (sync.import = manual)`];
/** The sends whose outcome was never recorded, newest first (a state written before operation ids: files only). */
function sendsOf(st: ObjectState): { files: StateFile[]; op?: string }[] {
  const older = (st.sent ?? []).map((s) => (Array.isArray(s) ? { files: s as StateFile[] } : s));
  return [...(st.sending ? [{ files: st.sending, ...(st.sendingOp ? { op: st.sendingOp } : {}) }] : []), ...older];
}
const sameTexts = (a: Record<string, string>, b: Record<string, string>) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());
/** The same texts but for spaces and line breaks outside '…' and "…": TIA Portal's own layout of what was sent. */
/** TIA Portal's placeholder actuals (Low:=_real_in_, Q=>_bool_out_) taken out of every call, with their commas. */
function withoutCallPlaceholders(files: Record<string, string>): Record<string, string> {
  const ph = String.raw`\w+\s*(?::=|=>)\s*_\w+?_(?:in|out|inout)_`;
  const last = new RegExp(String.raw`\s*,\s*` + ph + String.raw`(?=\s*\))`, "g");
  const any = new RegExp(ph + String.raw`\s*,?`, "g");
  return Object.fromEntries(Object.entries(files).map(([k, v]) => [k, v.replace(last, "").replace(any, "")]));
}
const sameLayoutFree = (a: Record<string, string>, b: Record<string, string>) => {
  const squeeze = (x: Record<string, string>) => Object.fromEntries(Object.entries(x).map(([k, v]) => [k, withoutLayout(v)]));
  return sameTexts(squeeze(a), squeeze(b));
};
export function withoutLayout(text: string): string {
  let out = "";
  let quote: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      out += c;
      if (c === "$" && quote === "'") out += text[++i] ?? ""; // $' and $$ inside a string
      else if (c === quote) quote = undefined; // '' and "" inside a literal close and reopen: the same text either way
    } else if (c === "/" && text[i + 1] === "/") {
      // a line comment ends at its line break, which stays: "// note\n#x := 1;" is not "// note #x := 1;"
      const end = text.indexOf("\n", i);
      const stop = end < 0 ? text.length : end;
      out += text.slice(i, stop).replace(/\s+/g, "") + "\n";
      i = stop;
    } else if ((c === "(" || c === "/") && text[i + 1] === "*") {
      // a block comment as one piece: a quote in it opens no string
      const close = c === "(" ? "*)" : "*/";
      const end = text.indexOf(close, i + 2);
      const stop = end < 0 ? text.length : end + 2;
      out += text.slice(i, stop).replace(/\s+/g, "");
      i = stop - 1;
    } else if (c === "'" || c === '"') {
      quote = c;
      out += c;
    } else if (!/\s/.test(c)) out += c;
  }
  return out;
}
const CREATABLE = new Set(["scl", "awl", "db", "udt", "xml", "s7dcl", "tags.xml", "tags.st", "st"]);
const CONFLICT_SUFFIXES = [".conflict", ".tia"];

interface LocalFile {
  path: string;
  form: string;
  stem: string;
}

/**
 * Primary files in the workspace: address → the files that claim it (normally one). Conflict artefacts,
 * dotfiles and companions are skipped; a file that looks like a source but is not one rung reads is reported.
 */
async function scanWorkspace(root: string): Promise<{ files: Map<string, LocalFile[]>; ignored: { path: string; reason: string }[] }> {
  const out = new Map<string, LocalFile[]>();
  const ignored: { path: string; reason: string }[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const abs = join(dir, e.name);
      if (e.isDirectory()) {
        await walk(abs);
        continue;
      }
      if (CONFLICT_SUFFIXES.some((s) => e.name.endsWith(s))) continue;
      const rel = relative(root, abs).split(sep).join("/");
      // a link (perhaps to a file outside the workspace) is never read, so never sent to TIA Portal
      if (!e.isFile()) {
        if (pathToAddress(rel)) ignored.push({ path: rel, reason: "a link, not a file: rung syncs only files that are in the workspace" });
        continue;
      }
      const hit = pathToAddress(rel);
      if (!hit) {
        const reason = ignoredSourceReason(rel);
        if (reason) ignored.push({ path: rel, reason });
        continue;
      }
      const address = formatAddress(hit.address);
      out.set(address, [...(out.get(address) ?? []), { path: rel, form: hit.form, stem: rel.slice(0, -(hit.form.length + 1)) }]);
    }
  };
  await walk(join(root, "plc"));
  return { files: out, ignored };
}

/** Staging folders older than this are left over from an interrupted pass (a live one exists for seconds). */
const STAGING_MAX_AGE_MS = 30 * 60_000;

async function sweepStaging(root: string, now: number): Promise<void> {
  const dir = join(root, ".rung", "tmp");
  let names: string[];
  try {
    // .rung/ can come with the repository: a .rung or .rung/tmp that is a link out of it is never swept (whatever
    // lies there would be deleted); a link inside tmp is removed as a link, never followed
    if (!(await isContained(root, dir))) return;
    names = await readdir(dir);
  } catch {
    return;
  }
  for (const n of names) {
    const p = join(dir, n);
    try {
      if (now - (await stat(p)).mtimeMs > STAGING_MAX_AGE_MS) await rm(p, { recursive: true, force: true });
    } catch {
      /* gone or in use: the next pass tries again */
    }
  }
}


/**
 * Local companion files of a stem (e.g. .s7res next to .s7dcl) plus the primary. On Windows and macOS a file
 * renamed only by letter case (fx_a.scl for Fx_A.scl) is the same file, so it still belongs to the stem.
 */
async function localBundle(root: string, stem: string, primaryPath: string): Promise<{ bundle: Record<string, string>; captured: StateFile[] }> {
  const dir = rel2abs(root, stem.split("/").slice(0, -1).join("/"));
  const leaf = stem.split("/").pop()!;
  const bundle: Record<string, string> = {};
  const captured: StateFile[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const name = entry.name;
    // a link (perhaps to a file outside the workspace) is never read: only real files go to TIA Portal
    if (!entry.isFile() || !pathKey(name).startsWith(pathKey(leaf + ".")) || CONFLICT_SUFFIXES.some((s) => name.endsWith(s))) continue;
    // the suffix is plain ASCII: as long in the name as in its folded form; the primary keeps its own (.scl for .SCL)
    const found = name.slice(name.length - (pathKey(name).length - pathKey(leaf).length));
    const primary = pathKey(stem + found) === pathKey(primaryPath);
    const suffix = primary ? primaryPath.slice(stem.length) : found;
    const rel = stem + suffix;
    const bytes = await readFile(join(dir, name));
    bundle[suffix] = bytes.toString("utf8").replace(/^﻿/, "").replace(/\r\n/g, "\n");
    captured.push({ path: rel, role: primary ? "primary" : "companion" + suffix, hash: sha256(bytes) });
  }
  return { bundle, captured };
}

/**
 * What other blocks see of a source: its header and declarations, for the forms where rung can tell them apart from
 * the body. undefined where it cannot (data types, tag tables, LAD as SD, network settings): their users always compile.
 */
function interfaceOf(form: string, text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const squeeze = (s: string) => s.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trim();
  if (form === "scl" || form === "awl" || form === "db") {
    const begin = /^[ \t]*BEGIN[ \t]*$/im.exec(text);
    return begin ? squeeze(text.slice(0, begin.index)) : undefined;
  }
  if (form === "xml") {
    const m = /<Interface>[\s\S]*?<\/Interface>/.exec(text);
    return m ? squeeze(m[0]) : undefined;
  }
  return undefined;
}

/**
 * Quoted identifiers a source refers to (its own name excluded), and the data types it names unquoted
 * (`x : ARRAY [1..9] OF BufferUDT;`, which TIA Portal takes too). In SCL, DB and tag sources a name in a comment or
 * a '…' string refers to nothing: a header comment naming the instance DB must not make the FB wait for it.
 */
export function referencedNames(texts: string[], self: string): string[] {
  const names = new Set<string>();
  const code = (t: string) => (t.trimStart().startsWith("<") ? t : t.replace(/"[^"\r\n]*"|\/\/[^\n]*|\(\*[\s\S]*?\*\)|\/\*[\s\S]*?\*\/|'(?:\$.|[^'$])*'/g, (m) => (m.startsWith('"') ? m : " ")));
  for (const t of texts) {
    const c = code(t);
    for (const m of c.matchAll(/"([^"\r\n]+)"/g)) if (m[1] !== self) names.add(m[1]!);
    if (c.trimStart().startsWith("<")) continue;
    // a name no object of the sync has (Int, Bool) waits for nothing
    for (const m of c.matchAll(/(?:(?<![:=<>]):(?!=)|\bOF\b)\s*([A-Za-z_]\w*)\s*(?=[;:\[]|$)/gim)) if (m[1] !== self) names.add(m[1]!);
  }
  return [...names];
}

function rankOf(form: string, texts: string[]): number {
  if (form === "udt" || form === "tags.xml" || form === "tags.st") return 0;
  if (form === "db") return 1;
  if (texts.some((t) => /^\s*ORGANIZATION_BLOCK\b/m.test(t))) return 3;
  return 2;
}

/**
 * Writes this pass's diagnostics. Compile messages of earlier passes stay while their object was not
 * compiled again and still has the TIA revision they were produced for: a broken block stays red.
 */
/**
 * The imported objects plus every mirrored object that names one of them: instance DBs of a changed FB and
 * the blocks that call it are inconsistent in TIA until they are compiled too.
 */
/** The tags and constants of a tag table, as text (`Start AT %I0.0 : Bool;`, `Max : Int := 5;`) or SimaticML. */
/** XML text as written in a SimaticML file (`Start &amp; Go`) back to the name. */
const fromXml = (s: string) => s.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&apos;/g, "'").replace(/&amp;/g, "&");
/** A name as a SimaticML attribute writes it (Name="Start &amp; Go"). */
const toXml = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function tagNames(text: string): string[] {
  if (text.trimStart().startsWith("<")) return [...text.matchAll(/<SW\.Tags\.Plc(?:Tag|UserConstant)\b[\s\S]*?<Name>([^<]+)<\/Name>/g)].map((m) => fromXml(m[1]!));
  return [...text.matchAll(/^[ \t]*(?:"([^"\r\n]+)"|([A-Za-z_]\w*))(?:[ \t]*\{[^}]*\})?[ \t]+(?:AT\b|:)/gim)].map((m) => m[1] ?? m[2]!).filter((n) => !/^(VAR_GLOBAL|END_VAR|CONSTANT)$/i.test(n));
}

async function withUsers(root: string, state: StateStore, imported: string[]) {
  const out = new Set(imported);
  const devices = new Set(imported.map((a) => parseAddress(a).device));
  const texts = new Map<string, string>();
  const candidates = state.all().filter((s) => !s.readOnly && s.files[0] && devices.has(parseAddress(s.address).device));
  // TIA Portal's names ignore letter case: "a"() calls A
  for (const s of candidates) texts.set(s.address, (await readFile(join(root, s.files[0]!.path), "utf8").catch(() => "")).toLowerCase());
  // "Start & Go" in SCL and SD text, Name="Start &amp; Go" in a SimaticML (LAD/FBD) block
  const usersOf = (names: string[]) =>
    candidates.filter((s) => names.some((n) => texts.get(s.address)!.includes(`"${n.toLowerCase()}"`) || texts.get(s.address)!.includes(`"${toXml(n).toLowerCase()}"`)));
  // a tag table is used through its tags ("Start_PB"), not its own name; a deleted one is read from its last version
  const blobs = new BlobStore(root);
  const names: string[] = [];
  for (const a of imported) {
    if (parseAddress(a).kind !== "tagtable") {
      names.push(parseAddress(a).name);
      continue;
    }
    const f = state.get(a)?.files[0];
    const text = f ? await readFile(join(root, f.path), "utf8").catch(() => blobs.get(f.hash).then((b) => b.toString("utf8"), () => "")) : "";
    names.push(...tagNames(text));
  }
  const first = usersOf(names).filter((s) => !out.has(s.address));
  for (const s of first) out.add(s.address);
  // An instance DB or a DB using a UDT must compile before the blocks that use it.
  const dbUsers = new Map<string, string[]>();
  for (const s of first.filter((s) => s.form === "db")) {
    const users = usersOf([parseAddress(s.address).name]).map((u) => u.address).filter((a) => a !== s.address);
    dbUsers.set(s.address, users);
    for (const a of users) out.add(a);
  }
  return { addresses: [...out], dbUsers };
}

async function writeDiagnostics(root: string, items: Diagnostic[], keep: (d: Diagnostic) => boolean = () => false, untouched: (d: Diagnostic) => boolean = () => false): Promise<number> {
  const file = join(root, ".rung", "diagnostics.json");
  let seq = 0;
  let previous: Diagnostic[] = [];
  try {
    const old = JSON.parse(await readFile(file, "utf8")) as { seq: number; items?: Diagnostic[] };
    seq = old.seq ?? 0;
    previous = old.items ?? [];
  } catch {
    /* first run */
  }
  // a quick pass leaves what it did not look at (a conflict elsewhere, a pending delete) as the last pass found it
  const kept = previous.filter((d) => !/^\s*Compiling finished\b/i.test(d.message) && (untouched(d) || (d.code === "COMPILE" && keep(d))));
  const key = (d: Diagnostic) => `${d.address}\u0000${d.line ?? ""}\u0000${d.message}`;
  const seen = new Set(items.map(key));
  const all = [...kept.filter((d) => !seen.has(key(d))), ...items];
  await writeFileAtomic(file, JSON.stringify({ seq: seq + 1, items: all }, null, 2) + "\n");
  return seq + 1;
}

/**
 * What `rung compile` found, recorded where `rung status` and the editors look. A compile of the whole PLC answers
 * for every compile message of that PLC; a compile of some objects for theirs.
 */
export async function recordCompile(
  root: string,
  device: string,
  scope: string[] | "all",
  messages: readonly (CompileMessage & { file?: string })[],
  revisionOf: (address: string) => string | undefined,
  fileHashOf: (address: string) => string | undefined = () => undefined,
): Promise<void> {
  const items: Diagnostic[] = messages
    .filter((m) => !(m.severity === "info" && /^No block was compiled/i.test(m.description)))
    .map((m) => {
      const address = m.address ?? `plc:${device}`;
      const revision = revisionOf(address);
      const fileHash = fileHashOf(address);
      return { address, path: m.file ?? "", severity: m.severity, code: "COMPILE", message: m.description, ...(m.line ? { line: m.line } : {}), ...(m.section === "body" && m.bodyLine ? { tiaLine: m.bodyLine } : {}), ...(m.column ? { column: m.column } : {}), ...(revision ? { revision } : {}), ...(fileHash ? { fileHash } : {}) };
    });
  const answered = (d: Diagnostic) => (scope === "all" ? ofPlcs(d.address, [device]) : scope.includes(d.address)) || items.some((i) => i.address === d.address);
  // a compile that answered for a block also answers whether TIA Portal still holds it uncompiled
  await writeDiagnostics(root, items, (d) => !answered(d), (d) => d.code !== "COMPILE" && !(d.code === "INCONSISTENT" && answered(d)));
}

/**
 * One two-way sync. Importing a UDT or an FB changes the TIA revision of the DBs and blocks that use it, so a
 * change to both in the same pass would have to wait for the next one (STALE_REVISION): that pass runs right away.
 */
export async function syncOnce(root: string, bridge: SyncBridge, state: StateStore, opts: SyncOptions): Promise<SyncReport> {
  if (opts.preview) return syncPass(root, bridge, dryState(state), opts);
  const first = await syncPass(root, bridge, state, opts);
  const told = (r: SyncReport) => (opts.lossesToldByCaller ? r : lossesTold(state, r));
  if (first.imported + first.created === 0 || !first.warnings.some((w) => w.code === "STALE_REVISION")) return told(first);
  return told(mergePasses(first, await syncPass(root, bridge, state, opts)));
}

/**
 * The report is complete and goes back to whoever asked: the losses it carries are told. Until then (a retry pass, a
 * watch pass combining two, an interruption) they stay to be told by the next report.
 */
export async function lossesTold(state: StateStore, report: SyncReport): Promise<SyncReport> {
  const said = new Set(report.warnings.filter((w) => w.code === "SOURCE_LOSS").map((w) => w.address + "\u0000" + (w.message ?? "")));
  const told = state.pendingLosses().filter((l) => l.messages.every((m) => said.has(l.address + "\u0000" + m))).map((l) => l.op);
  if (told.length) {
    state.lossesReported(told);
    await state.flush();
  }
  return report;
}

/** Whether an address is one of these PLCs' objects (the name escaped in it: CON → %43ON) or the PLC itself. */
function ofPlcs(address: string, plcs: Iterable<string> | undefined): boolean {
  for (const p of plcs ?? []) if (address === `plc:${p}` || address === `plc:${escapeSegment(p)}` || address.startsWith(`plc:${escapeSegment(p)}/`)) return true;
  return false;
}

/** A pass TIA Portal refused an import of as stale, and the pass that ran right after it, reported as one. */
export function mergePasses(first: SyncReport, second: SyncReport): SyncReport {
  const key = (x: { address: string; code: string; message?: string }) => `${x.address}\u0000${x.code}\u0000${x.message ?? ""}`;
  const unique = <T extends { address: string; code: string; message?: string }>(list: T[]) => [...new Map(list.map((x) => [key(x), x])).values()];
  return {
    exported: first.exported + second.exported,
    imported: first.imported + second.imported,
    created: first.created + second.created,
    merged: first.merged + second.merged,
    unchanged: second.unchanged,
    conflicts: second.conflicts,
    removed: first.removed + second.removed,
    pendingDeletes: second.pendingDeletes,
    warnings: unique([...first.warnings.filter((w) => w.code !== "STALE_REVISION"), ...second.warnings]),
    // what the second pass compiled again answers the first pass's messages about it (a caller compiled in its old
    // text before its own import, refused as stale until the block it calls was in)
    diagnostics: unique([...first.diagnostics.filter((d) => !(d.code === "COMPILE" && (second.compiled?.includes(d.address) || ofPlcs(d.address, second.compiledPlcs)))), ...second.diagnostics]),
    changes: [...(first.changes ?? []), ...(second.changes ?? [])],
    ...((first.backup ?? second.backup) ? { backup: first.backup ?? second.backup } : {}),
    ...(first.compiled || second.compiled ? { compiled: [...new Set([...(first.compiled ?? []), ...(second.compiled ?? [])])] } : {}),
    ...(first.compiledPlcs || second.compiledPlcs ? { compiledPlcs: [...new Set([...(first.compiledPlcs ?? []), ...(second.compiledPlcs ?? [])])] } : {}),
  };
}

const emptyReport = (): SyncReport => ({ exported: 0, imported: 0, created: 0, merged: 0, unchanged: 0, conflicts: 0, removed: 0, pendingDeletes: 0, warnings: [], diagnostics: [], changes: [] });

/**
 * A pass for files rung watch saw change: only their objects are imported, compiled and written back, without
 * listing the project. Each import names the revision TIA Portal had at the last complete pass and TIA Portal refuses
 * it if the object changed since, so nothing of TIA's is overwritten. Anything else (a new, deleted or renamed file,
 * a conflict, an interrupted send, an object marked stale or read-only) needs a complete pass: then this returns null,
 * having changed nothing. When TIA Portal refused an import as stale (a caller whose revision the block it calls just
 * moved), that object is marked for the merge and the report, with what did go in, says `needsComplete`.
 */
export async function syncQuick(root: string, bridge: SyncBridge, state: StateStore, opts: SyncOptions, paths: readonly string[]): Promise<SyncReport | null> {
  const picked = new Map<string, LocalFile>();
  for (const path of new Set(paths)) {
    const st = state.all().find((s) => s.files.some((f) => f.path === path));
    if (!st) {
      const name = path.slice(path.lastIndexOf("/") + 1);
      if (name.startsWith(".") || CONFLICT_SUFFIXES.some((s) => name.endsWith(s)) || !pathToAddress(path)) continue; // not a file rung mirrors
      return null; // a new or renamed source
    }
    if (picked.has(st.address)) continue;
    const status = await localStatus(root, st.files);
    if (status === "clean") continue; // rung's own write-back, or saved unchanged
    const plain = (st.status === "synced" || st.status === "fileDirty") && !st.readOnly && !st.sending && !st.sent;
    if (status === "missing" || !plain || !st.tiaFingerprint || st.tiaFingerprint === "none" || st.tiaFingerprint.startsWith("stale:")) return null;
    picked.set(st.address, { path: st.path, form: st.form, stem: stemOf(st) });
  }
  if (!picked.size) return { ...emptyReport(), objects: [] };
  const r = await syncPass(root, bridge, state, opts, picked);
  return { ...r, objects: [...picked.keys()], ...(r.warnings.some((w) => w.code === "STALE_REVISION") ? { needsComplete: true } : {}) };
}

/** The objects of a quick pass as the last complete pass left them; TIA Portal's real revision is checked by the import. */
async function quickInventory(root: string, bridge: SyncBridge, state: StateStore, cfg: RungConfig, picked: Map<string, LocalFile>, warn: (w: Warning) => void): Promise<Inventory> {
  const { info, devices, blocked } = await preparePass(root, bridge, state, cfg, warn);
  const items: Inventory["items"] = [];
  for (const address of picked.keys()) {
    const st = state.get(address);
    if (!st) continue; // finished or dropped by the journal recovery just now
    const parsed = parseAddress(address);
    items.push({ entry: { address, kind: parsed.kind, knowHowProtected: false, isFailsafe: false, isSystem: false, fingerprint: st.tiaFingerprint }, address: parsed, stem: stemOf(st) });
  }
  return { info, devices, items, blocked, skipped: new Set(), collisions: [], tooLong: [] };
}

async function syncPass(root: string, bridge: SyncBridge, state: StateStore, opts: SyncOptions, quick?: Map<string, LocalFile>): Promise<SyncReport> {
  const now = opts.now ?? Date.now;
  // a preview shows what the pass would send once writes are on, whatever they are now
  const cfg = opts.preview && opts.config.sync.import !== "auto" ? { ...opts.config, sync: { ...opts.config.sync, import: "auto" as const }, writesOff: undefined } : opts.config;
  const report = emptyReport();
  const warn = (address: string, code: string, message?: string, path = state.get(address)?.path) => report.warnings.push({ address, code, ...(message ? { message } : {}), ...(path ? { path } : {}) });
  const diag = (d: Diagnostic) => {
    report.diagnostics.push(d);
    const st = state.get(d.address);
    if (st && d.severity === "error" && d.code !== "COMPILE" && st.status === "fileDirty") state.upsert({ ...st, notSent: { code: d.code, message: d.message } });
  };
  const plan: Plan | undefined = opts.preview ? { entries: [], compile: [] } : undefined;
  const planned = (e: PlanEntry) => plan!.entries.push(e);

  const inv = quick ? await quickInventory(root, bridge, state, cfg, quick, (w) => report.warnings.push(w)) : await takeInventory(root, bridge, state, cfg, (w) => report.warnings.push(w), !!plan);
  if (!plan) await sweepStaging(root, Date.now()); // file times are real time, whatever clock the pass runs on
  const items = new Map(inv.items.map((i) => [i.entry.address, i]));
  // TIA Portal exports no block it holds uncompiled: rung status names them, not only the pass that tripped on one
  for (const i of inv.items)
    if (i.entry.isConsistent === false) {
      const path = state.get(i.entry.address)?.path;
      report.diagnostics.push({ address: i.entry.address, path: path ?? "", severity: "warning", code: "INCONSISTENT", message: "not compiled in TIA Portal since its last change (rung compile)" });
    }
  const scan = quick ? { files: new Map([...quick].filter(([a]) => items.has(a)).map(([a, f]) => [a, [f]])), ignored: [] } : await scanWorkspace(root);
  for (const f of scan.ignored) warn(f.path, "IGNORED_FILE", f.reason);
  // one file per object: the one rung mirrors; a second one (X.awl next to X.scl, X.scl next to
  // X.protected.yaml) is never read, and two new files for one object create nothing
  const local = new Map<string, LocalFile>();
  for (const [address, list] of scan.files) {
    const st = state.get(address);
    const primary = st ? list.find((f) => f.path === st.path) : list.length === 1 ? list[0] : undefined;
    for (const f of list)
      if (f !== primary)
        warn(
          f.path,
          "IGNORED_FILE",
          !st
            ? `${list.map((x) => x.path).join(" and ")} are the same object; keep one`
            : !primary
              ? // the mirrored file is gone and another language took its place
                `${parseAddress(address).name} is in TIA Portal as ${st.path}, deleted here; to write it in this file's language: rung confirm-delete ${st.path}, then rung sync creates it from ${f.path}`
              : `a second file for ${parseAddress(address).name}; rung mirrors it as ${st.path}`,
        );
    if (primary) local.set(address, primary);
  }
  const bound = (a: string) => {
    try {
      return inv.devices.includes(parseAddress(a).device);
    } catch {
      return false;
    }
  };
  // files of a PLC this workspace does not sync are not read: say so once per folder (a typo, a block from elsewhere)
  for (const device of new Set([...local.keys()].filter((a) => !bound(a)).map((a) => parseAddress(a).device)))
    warn(
      `plc/${escapeSegment(device)}`,
      "IGNORED_FILE",
      inv.info.devices.includes(device)
        ? `${device} is not among the devices in rung.toml; the files under it are not synced`
        : `the project has no PLC ${device} (its PLCs: ${inv.info.devices.join(", ")}); the files under it are not synced`,
    );
  // a quick pass looks at its own objects only: every other one would look deleted in TIA Portal
  const addresses = quick ? [...items.keys()] : [...new Set([...items.keys(), ...state.all().map((s) => s.address).filter(bound), ...[...local.keys()].filter(bound)])].sort();

  // An object renamed in TIA Portal only by letter case is the same object (and, on Windows and macOS, the same
  // file): the new address takes over the old one's state (as in pull), instead of a conflict with its own file
  // and a delete. Its files then follow the new name.
  const orphans = new Map<string, ObjectState>();
  if (!quick) for (const s of state.all()) if (!items.has(s.address) && bound(s.address) && !inv.skipped.has(s.address) && !inv.blocked.has(s.address)) orphans.set(nameKey(stemOf(s)), s);
  const adopted = new Set<string>();
  const adoptedFrom = new Set<string>();
  // renamed or moved in TIA Portal (V20 and later): the same object by its lasting identity, its file follows and
  // the files that name it come back from TIA with the new name
  const none = new Map<string, ObjectState>();
  const { ids, renamed, recognized } = quick ? { ids: {} as Record<string, string>, renamed: none, recognized: none } : await renamesInTia(root, bridge, state, inv.items, orphans.values(), FATAL_BRIDGE_CODES);
  await markUsersStale(root, state, recognized);
  for (const i of inv.items) {
    const o = i.stem && !state.get(i.entry.address) ? (renamed.get(i.entry.address) ?? caseOrphan(i.entry.address, orphans.get(nameKey(i.stem)), recognized)) : undefined;
    if (!o || adoptedFrom.has(o.address) || o.status === "importing") continue;
    state.remove(o.address);
    state.upsert({ ...o, address: i.entry.address, ...(ids[i.entry.address] ? { tiaId: ids[i.entry.address] } : {}) });
    adopted.add(i.entry.address);
    adoptedFrom.add(o.address);
    if (renamed.get(i.entry.address) !== o || plan) continue;
    const from = parseAddress(o.address);
    const to = parseAddress(i.entry.address);
    const tests = from.name === to.name ? [] : await renameInTests(root, from.name, to.name, to.device);
    // the old file coming back with git (another branch) is this object under its old name, not a new block
    const tomb = tombstoneOf(o, { to: i.entry.address });
    if (tomb) await recordTombstone(root, tomb).catch(() => undefined);
    warn(i.entry.address, "RENAMED_IN_TIA", `${from.name === to.name ? "moved" : `renamed from ${from.name}`} in TIA Portal; its file moved here from ${o.path}${tests.length ? `, and the tests that named it: ${tests.join(", ")}` : ""}`, i.stem + o.path.slice(stemOf(o).length));
  }
  /** A mirrored object TIA Portal takes this file for, its name differing only in letter case (Fx_A for fx_a.scl). */
  const caseTwin = (address: string, file: LocalFile): { name: string; path: string } | undefined => {
    const s = state.all().find((x) => x.address !== address && nameKey(x.path) === nameKey(file.path));
    if (s) return { name: parseAddress(s.address).name, path: s.path };
    const i = inv.items.find((x) => x.entry.address !== address && x.stem && nameKey(x.stem) === nameKey(file.stem));
    return i ? { name: i.address.name, path: `${i.stem}.${file.form}` } : undefined;
  };

  const journal = new Journal(root);
  const pendingOps: string[] = [];
  const checkpoint = async () => {
    await state.flush();
    for (const op of pendingOps.splice(0)) await journal.done(op);
  };
  const publish = async (address: string, prevFiles: readonly StateFile[], staged: StagedExport, readOnly: boolean, force = false) => {
    if (plan) {
      const path = staged.primary.path;
      const before = await readFile(rel2abs(root, path), "utf8").catch(() => undefined);
      planned({ address, path, action: force ? "restore" : "export", ...(before !== undefined ? { before } : {}), after: staged.texts.get("." + staged.result.form) ?? "" });
      return undefined;
    }
    const pub = await planPublication(root, prevFiles, staged.files);
    if (pub.localEdit && !force) throw new WorkspaceError("LOCAL_CHANGES", `${staged.primary.path} changed locally; not overwritten`);
    const next = await buildState(root, address, staged, readOnly, now());
    const tiaId = ids[address] ?? state.get(address)?.tiaId;
    if (tiaId) next.tiaId = tiaId;
    if (pub.targets.length || pub.removes.length) {
      const opId = randomUUID();
      await publishBundle(root, { opId, address, targets: pub.targets, removes: pub.removes, nextState: next }, { keepJournal: true, force });
      pendingOps.push(opId);
    }
    state.upsert(next);
    report.changes!.push({ path: staged.primary.path, action: force ? "restore" : "export" });
    return next;
  };
  const writeConflict = async (st: ObjectState, stem: string, files: Record<string, string>, staged: StagedExport, source: boolean) => {
    if (plan) {
      planned({ address: st.address, path: st.path, action: "conflict", detail: `changed here and in TIA Portal on the same or neighbouring lines; run rung resolve ${shellPath(st.path)} --ours|--theirs|--merged after sync writes the conflict helpers` });
      report.conflicts++;
      return;
    }
    const local: Record<string, string> = {};
    if (source) {
      for (const [suffix, text] of Object.entries(files))
        if (text.includes("<<<<<<< file")) {
          await writeFileAtomic(rel2abs(root, stem + suffix + ".conflict"), text);
          const h = await diskHash(root, stem + suffix);
          if (h !== "absent") local[stem + suffix] = h;
        }
    } else {
      for (const [suffix, text] of staged.texts) await writeFileAtomic(rel2abs(root, stem + suffix + ".tia"), text);
    }
    state.upsert({
      ...st,
      status: "conflicted",
      conflict: { tiaFingerprint: staged.result.fingerprint, tiaFiles: staged.files, ...(staged.result.form !== st.form ? { tiaForm: staged.result.form } : {}), ...(Object.keys(local).length ? { local } : {}) },
      sending: undefined,
      sendingOp: undefined,
      sent: undefined,
    });
    report.conflicts++;
    diag({ address: st.address, path: st.path, severity: "error", code: "CONFLICT", message: `Edited here and in TIA Portal; ${source ? `markers in ${shellPath(st.path + ".conflict")}` : `TIA version in ${shellPath(st.path + ".tia")}`}; run rung resolve ${shellPath(st.path)} --ours|--theirs|--merged` });
  };

  /**
   * The sends of the last passes whose answer never came (Ctrl+C, a crash, a bridge that stopped) that TIA Portal may
   * hold now. With the bridge's receipts only the newest one it committed can be it: an older one that matches is
   * someone's change back to it, not rung's send.
   */
  // what a send TIA Portal took lost, as its receipt says (the answer that would have said so never came): noted by
  // operation the moment it is known, so neither an interruption nor a state replaced later can lose it
  const noteReceiptLosses = async (address: string, op: string) => {
    if (!bridge.receiptLosses || state.knowsLosses(op)) return;
    const lost = ((await bridge.receiptLosses([op])) ?? {})[op] ?? [];
    if (!lost.length) return;
    state.addLosses(op, address, lost);
    await state.flush();
  };
  const sendCandidates = async (cur: ObjectState) => {
    const sends = sendsOf(cur);
    if (sends.length && bridge.receipts && sends.every((s) => s.op)) {
      const landed = await bridge.receipts(sends.map((s) => s.op!));
      if (landed) {
        const newest = sends.find((s) => landed.includes(s.op!));
        if (newest) await noteReceiptLosses(cur.address, newest.op!);
        return newest ? [newest] : [];
      }
    }
    return sends;
  };

  const queue: ImportJob[] = [];
  let done = 0;
  for (const address of addresses) {
    try {
      if (inv.blocked.has(address) || inv.skipped.has(address) || adoptedFrom.has(address)) continue;
      const item = items.get(address);
      let st = state.get(address);
      const loc = local.get(address);
      if (item && !item.stem) continue; // path collision, already warned

      if (st?.status === "recoveryRequired" && st.sendingOp && bridge.receipts && (await bridge.receipts([st.sendingOp])) !== undefined) {
        // the bridge (or TIA Portal) stopped during an import while rung waited for the answer: with its receipts this
        // pass tells whether TIA Portal took what was sent, as after an interrupted send; what rung resolve would do
        await noteReceiptLosses(address, st.sendingOp);
        st = st.tiaFingerprint === "absent" ? { ...st, status: "importing" } : { ...st, status: "fileDirty", tiaFingerprint: st.tiaFingerprint.startsWith("stale:") ? st.tiaFingerprint : `stale:${st.tiaFingerprint}` };
        state.upsert(st);
      }

      if (st?.status === "importing") {
        // a create interrupted (Ctrl+C, a crash) before rung recorded how it ended
        const untouched = (await localStatus(root, st.files)) === "clean";
        const files = st.files;
        const sending = st.sending;
        // with the bridge's receipts: an object there that this create did not make is someone else's, new on both
        // sides (taken when the same, else a conflict keeping both), never published over the file
        const landed = item && st.sendingOp && bridge.receipts ? await bridge.receipts([st.sendingOp]) : undefined;
        const someoneElses = landed !== undefined && !landed.includes(st.sendingOp!);
        state.remove(address);
        st = undefined;
        if (item && untouched && !someoneElses) {
          // TIA Portal has it: finish what the import would have done (TIA's form of the file)
          await publish(address, files, await stageExport(root, bridge, address, item.stem!), isReadOnlyEntry(item.entry));
          report.created++;
          continue;
        }
        if (item && loc && cfg.sync.import === "auto" && !someoneElses) {
          // TIA Portal has it and the file was edited since. What the create sent is the base: if TIA Portal's
          // version is that (in its own layout), the file is simply newer; if someone changed it in TIA Portal
          // meanwhile, the two are merged, or a conflict where both changed the same lines
          const { bundle, captured } = await localBundle(root, loc.stem, loc.path);
          const name = parseAddress(address).name;
          const texts = Object.values(bundle);
          const job = { address, name, form: loc.form, stem: item.stem!, captured, rank: rankOf(loc.form, texts), deps: referencedNames(texts, name) };
          const sent = sending?.length ? await baseBundle(root, loc.stem, sending) : undefined;
          const staged = sent ? await stageExport(root, bridge, address, item.stem!) : undefined;
          const tia = staged ? Object.fromEntries(staged.texts) : undefined;
          const tiaIsBase = !sent || !staged || !tia || staged.result.form !== loc.form || sameLayoutFree(sent, tia);
          // from here on the object is an ordinary one with a file edit: what the create sent is its base, so a
          // send TIA Portal refuses (it changed meanwhile) leaves it for the next pass to merge. One snapshot:
          // the base's files and hash, and TIA Portal's fingerprint only where TIA Portal holds that base; where
          // it was changed since, no fingerprint, so the next pass exports it and merges again
          const base = sending?.length ? sending : files;
          const cur: ObjectState = { address, path: loc.path, form: loc.form, fileHash: bundleHash(base), files: base, tiaFingerprint: tiaIsBase ? (staged?.result.fingerprint ?? item.entry.fingerprint) : "", baseId: "", readOnly: isReadOnlyEntry(item.entry), warnings: [], status: "fileDirty" };
          state.upsert(cur);
          if (tiaIsBase) {
            queue.push({ ...job, bundle, expected: item.entry.fingerprint, kind: "update" });
            continue;
          }
          const m = mergeBundle(loc.form, sent, bundle, tia);
          if (m.kind === "conflict") await writeConflict(cur, loc.stem, m.files, staged, SOURCE_FORMS.has(loc.form));
          else if (sameTexts(m.files, tia)) {
            await publish(address, captured, staged, cur.readOnly);
            report.created++;
          } else queue.push({ ...job, bundle: m.files, local: bundle, tia, expected: staged.result.fingerprint, kind: "merge" });
          continue;
        }
        // not in TIA Portal: the file is simply new again
      }

      if (st?.status === "conflicted") {
        const hint = `Unresolved conflict; check ${shellPath(st.path + ".conflict")} or ${shellPath(st.path + ".tia")}; run rung resolve ${shellPath(st.path)} --ours|--theirs|--merged`;
        warn(address, "CONFLICT", hint, st.path);
        report.conflicts++;
        diag({ address, path: st.path, severity: "error", code: "CONFLICT", message: hint });
        continue;
      }
      if (st?.status === "recoveryRequired") {
        warn(address, "RECOVERY_REQUIRED", `the last import has an unknown outcome; check TIA Portal, then run rung resolve ${shellPath(st.path)} --ours|--theirs|--merged`, st.path);
        continue;
      }

      if (item && st) {
        const stem = item.stem!;
        const readOnly = isReadOnlyEntry(item.entry);
        const status = await localStatus(root, st.files);
        let staged: StagedExport | undefined;
        let tiaChanged = false;
        // an adopted state is written under the new name even when the object did not change, and so is one whose
        // file is not where its address puts it yet (a move whose export failed on an earlier pass)
        // a quick pass does not look: the import tells whether TIA Portal still has the revision it names
        const moving = adopted.has(address) || stemOf(st) !== stem;
        if (moving || (!quick && !isFresh(item.entry.fingerprint, st, now(), cfg.sync.weakVerifyMs, opts.unversionedMs))) {
          staged = await stageExport(root, bridge, address, stem);
          tiaChanged = bundleHash(staged.files) !== st.fileHash;
          if (!tiaChanged) state.upsert({ ...st, tiaFingerprint: staged.result.fingerprint, verifiedAt: now() });
        }
        let cur = state.get(address)!;
        if (cur.readOnly !== readOnly) {
          // e.g. tied to a library type in TIA Portal since the last pass
          cur = { ...cur, readOnly };
          state.upsert(cur);
        }

        // a file back where it was before a send TIA Portal took without answering (an undo) is the newer edit:
        // handled like an edited file, which asks which send TIA Portal holds before merging
        const undone = status === "clean" && tiaChanged && !moving && sendsOf(cur).length > 0 && !readOnly && cfg.sync.import === "auto";
        if (status === "clean" && !undone) {
          if (tiaChanged || moving) {
            await publish(address, cur.files, staged!, readOnly);
            report.exported++;
          } else {
            // a restored file ends a pending delete or a refused edit
            if (cur.status === "pendingDelete" || cur.status === "fileDirty" || cur.sending || cur.sent) state.upsert({ ...cur, status: "synced", notSent: undefined, sending: undefined, sendingOp: undefined, sent: undefined });
            report.unchanged++;
          }
          continue;
        }
        if (status === "missing") {
          // a PLC's network settings and its default tag table cannot be deleted: the file comes back
          const deletable = parseAddress(address).kind !== "hardware" && !isDefaultTagTable(address);
          if (!deletable) warn(address, "NOT_DELETABLE", isDefaultTagTable(address) ? "TIA Portal keeps a PLC's default tag table; the file was put back" : "a PLC's network settings stay with the PLC; the file was put back");
          if (deletable && !tiaChanged && !readOnly && cfg.sync.delete === "confirm") {
            state.upsert({ ...cur, status: "pendingDelete" });
            report.pendingDeletes++;
            if (plan) planned({ address, path: cur.path, action: "pending-delete", detail: `deleted here: rung confirm-delete ${shellPath(cur.path)} deletes it in TIA Portal, or restore the file` });
            const how = cfg.writesOff ? `with writes on (rung writes on), rung confirm-delete ${shellPath(cur.path)} deletes it in TIA Portal` : `run rung confirm-delete ${shellPath(cur.path)} to delete it in TIA Portal`;
            diag({ address, path: cur.path, severity: "warning", code: "DELETE_PENDING", message: `Deleted in the workspace; ${how}, or restore the file` });
            continue;
          }
          staged ??= await stageExport(root, bridge, address, stem);
          await publish(address, cur.files, staged, readOnly, true);
          report.exported++;
          if (tiaChanged) warn(address, "DELETE_CONFLICT", "deleted locally but changed in TIA; restored the TIA version");
          continue;
        }
        // modified locally
        cur = { ...cur, status: "fileDirty", notSent: undefined };
        state.upsert(cur);
        if (readOnly) {
          state.upsert({ ...cur, status: "fileDirty" });
          diag({ address, path: cur.path, severity: "error", code: "READ_ONLY_EDIT", message: `Read-only in rung: ${readOnlyReason(item.entry)}. The edit is not sent to TIA Portal; rung restore ${shellPath(cur.path)} takes TIA Portal's version back` });
          continue;
        }
        if (cfg.sync.import === "manual") {
          const [code, message] = notSent(cfg, "local edit");
          // TIA Portal changed it as well: its change comes into the file now, nothing goes to TIA Portal; both on the
          // same lines is a conflict now, not a surprise once writes are on
          if (tiaChanged && staged && staged.result.form === cur.form && SOURCE_FORMS.has(cur.form)) {
            const own = stemOf(cur);
            const { bundle, captured } = await localBundle(root, own, cur.path);
            const m = mergeBundle(cur.form, await baseBundle(root, own, cur.files), bundle, Object.fromEntries(staged.texts));
            if (m.kind === "conflict") {
              await writeConflict(cur, stem, m.files, staged, true);
              continue;
            }
            if (plan) planned({ address, path: cur.path, action: "export", detail: "TIA Portal's change merged into your edit, which stays in the file" });
            else {
              const recoveryDir = join(root, ".rung", "recovery", "merge-" + randomUUID());
              try {
                // over the file as it was read: saved again meanwhile, that save stays and the next pass merges it
                for (const [suffix, text] of Object.entries(m.files))
                  await replaceGuarded(rel2abs(root, own + suffix), Buffer.from(text, "utf8"), { expectedHash: captured.find((f) => f.path === own + suffix)?.hash ?? "absent", recoveryDir });
              } catch (e) {
                if (!(e instanceof WorkspaceError && e.code === "LOCAL_CHANGES")) throw e;
                state.upsert({ ...cur, status: "fileDirty", notSent: { code, message } });
                warn(address, code, message, cur.path);
                continue;
              }
              // TIA Portal's version is the base now; the file is that plus the person's edit, sent once writes are on
              cur = { ...(await buildState(root, address, staged, readOnly, now())), status: "fileDirty" };
              report.changes!.push({ path: cur.path, action: "export" });
            }
            report.exported++;
          }
          state.upsert({ ...cur, status: "fileDirty", notSent: { code, message } });
          warn(address, code, message, cur.path);
          continue;
        }
        const { bundle, captured } = await localBundle(root, stemOf(cur), cur.path);
        const name = parseAddress(address).name;
        const texts = Object.values(bundle);
        // an editor half-way through a save, or a sync client, leaves a file empty for a moment; sent, it would
        // empty the object in TIA Portal (an empty tag table there has no tags)
        if (!(bundle["." + cur.form] ?? "").trim()) {
          warn(cur.path, "EMPTY_FILE", `the file is empty; nothing is sent to TIA Portal (delete the file to delete ${name} there)`);
          continue;
        }
        if (!tiaChanged) {
          queue.push({ address, name, form: cur.form, stem, bundle, expected: cur.tiaFingerprint, captured, kind: "update", rank: rankOf(cur.form, texts), deps: referencedNames(texts, name) });
          continue;
        }
        // changed on both sides
        const base = await baseBundle(root, stemOf(cur), cur.files);
        const tia = Object.fromEntries(staged!.texts);
        if (staged!.result.form !== cur.form) {
          if (staged!.result.warnings?.includes(WarningCodes.START_VALUES_XML_FALLBACK)) {
            // not a conflict: the edit stays in the file, unsent, until the person moves it into the XML
            const why = staged!.result.notes?.join("; ") ?? `TIA Portal holds nested start values that ${cur.form} text would lose`;
            const message = `${why}. Your edit was not sent. Run rung restore ${shellPath(cur.path)} (your edit goes to .rung/recovery), then rung sync brings the .xml file; make the edit again there`;
            state.upsert({ ...cur, status: "fileDirty", notSent: { code: "START_VALUES", message } });
            warn(address, "START_VALUES", message, cur.path);
            continue;
          }
          // TIA Portal exports it in another form now (a tag table: .tags.xml → .tags.st). When only the form
          // changed, not the object, the edit is sent as it is and TIA's answer brings the new form.
          if (staged!.result.fingerprint === cur.tiaFingerprint) {
            queue.push({ address, name, form: cur.form, stem, bundle, expected: cur.tiaFingerprint, captured, kind: "update", rank: rankOf(cur.form, texts), deps: referencedNames(texts, name) });
            continue;
          }
          await writeConflict(cur, stem, bundle, staged!, false);
          continue;
        }
        // If TIA Portal already has the edits a send it never answered carried (TIA Portal may have changed other
        // lines since), those files are the base the file was edited from since: asked first, as a merge with the
        // older base could take an edit the person has undone since for TIA Portal's change and keep it
        let m: ReturnType<typeof mergeBundle> | undefined;
        for (const { files } of await sendCandidates(cur)) {
          const from = await baseBundle(root, stemOf(cur), files);
          const probe = mergeBundle(cur.form, base, from, tia);
          // in TIA Portal's own layout of it (it ends a source with a blank line the sent file may not have)
          if (probe.kind !== "conflict" && sameLayoutFree(probe.files, tia)) {
            m = mergeBundle(cur.form, from, bundle, tia);
            break;
          }
        }
        // TIA Portal's own copy of a call it filled with placeholders when the callee's interface changed (this pass's
        // import of the callee, or a change in TIA Portal) is not an edit: the file's text of the call goes in
        m ??= mergeBundle(cur.form, base, bundle, cur.form === "scl" && sameLayoutFree(base, withoutCallPlaceholders(tia)) ? base : tia);
        if (m.kind === "conflict") {
          await writeConflict(cur, stem, m.files, staged!, SOURCE_FORMS.has(cur.form));
          continue;
        }
        const mergedTexts = Object.values(m.files);
        if (sameTexts(m.files, tia)) {
          await publish(address, captured, staged!, readOnly, false);
          report.exported++;
        } else
          queue.push({ address, name, form: cur.form, stem, bundle: m.files, local: bundle, tia, expected: staged!.result.fingerprint, captured, kind: "merge", rank: rankOf(cur.form, mergedTexts), deps: referencedNames(mergedTexts, name) });
        continue;
      }

      if (item && !st) {
        const stem = item.stem!;
        const readOnly = isReadOnlyEntry(item.entry);
        const staged = await stageExport(root, bridge, address, stem);
        const present = await Promise.all(staged.files.map((f) => diskHash(root, f.path, f.hash)));
        if (present.every((h) => h === "absent")) {
          await publish(address, [], staged, readOnly);
          report.exported++;
        } else if (staged.files.every((f, i) => present[i] === f.hash)) {
          state.upsert(await buildState(root, address, staged, readOnly, now()));
          report.unchanged++;
        } else {
          const next = await buildState(root, address, staged, readOnly, now());
          const primarySuffix = "." + staged.result.form;
          const mine = (await readBundle(root, stem, staged.files)) ?? {};
          const files: Record<string, string> = {};
          if (SOURCE_FORMS.has(staged.result.form)) files[primarySuffix] = mergeText(null, mine[primarySuffix] ?? "", staged.texts.get(primarySuffix) ?? "").text;
          await writeConflict(next, stem, files, staged, SOURCE_FORMS.has(staged.result.form));
        }
        continue;
      }

      if (!item && st) {
        const status = await localStatus(root, st.files);
        if (status === "modified") {
          warn(address, "LOCAL_CHANGES", `deleted in TIA but edited locally; file kept (rung resolve ${shellPath(st.path)} --ours recreates it in TIA; rung resolve ${shellPath(st.path)} --theirs accepts the delete)`, st.path);
          state.upsert({ ...st, status: "conflicted", conflict: { tiaFingerprint: "absent", tiaFiles: st.files, deletedInTia: true } });
          if (plan) planned({ address, path: st.path, action: "conflict", detail: `deleted in TIA Portal but edited here; file kept until rung resolve ${shellPath(st.path)} --ours|--theirs|--merged` });
          continue;
        }
        if (plan) {
          planned({ address, path: st.path, action: "remove", detail: "deleted in TIA Portal: the file goes too" });
          report.removed++;
          continue;
        }
        const removes = [];
        for (const f of st.files) {
          const h = await diskHash(root, f.path, f.hash);
          if (h !== "absent") removes.push({ path: f.path, prevHash: h });
        }
        if (removes.length) await publishBundle(root, { opId: randomUUID(), address, targets: [], removes, nextState: st });
        // gone from TIA Portal (renamed or deleted there): its old file coming back with git is not a new block
        const gone = tombstoneOf(st, { by: "tia" });
        if (gone) await recordTombstone(root, gone).catch(() => undefined);
        state.remove(address);
        report.changes!.push({ path: st.path, action: "remove" });
        report.removed++;
        continue;
      }

      if (loc) {
        if (cfg.sync.import !== "auto") {
          const [code, message] = notSent(cfg, "new file");
          warn(address, code, message, loc.path);
          continue;
        }
        if (!CREATABLE.has(loc.form)) {
          warn(address, "UNSUPPORTED_OBJECT", `cannot create objects from ${loc.form} files`);
          continue;
        }
        // TIA Portal would take it for the object whose file it is: names ignore letter case there too
        const twin = caseTwin(address, loc);
        if (twin) {
          warn(loc.path, "IGNORED_FILE", `${twin.name} is mirrored as ${twin.path}; a name that differs only in letter case is the same object (rename it in TIA Portal: rung rename)`);
          continue;
        }
        // rung would create it in TIA Portal and then have no file to mirror it into
        const stem = addressToStem(parseAddress(address));
        if (preflight(root, [{ address, stem }]).tooLong.length) {
          warn(loc.path, "PATH_TOO_LONG", `not created in TIA Portal: rung's files for it need more than ${MAX_ABSOLUTE_PATH} characters (with ${join(root, stem)}); use shorter folder or block names`);
          continue;
        }
        const { bundle, captured } = await localBundle(root, loc.stem, loc.path);
        const name = parseAddress(address).name;
        const texts = Object.values(bundle);
        // a file being written (an editor's new file, a quick fix's DB before it is saved) creates nothing yet
        if (!(bundle["." + loc.form] ?? "").trim()) continue;
        // a block renamed by hand (git mv and its header): creating it would leave TIA Portal two blocks, the callers on the old one
        const from = await renamedBy(root, state, address, bundle["." + loc.form] ?? "");
        if (from) {
          // the new file goes first: while it is there, rung watch would create it
          const how = `to rename it in TIA Portal (its number and callers stay): 1. remove ${shellPath(loc.path)} 2. rung restore ${shellPath(from.path)} 3. rung rename ${shellPath(from.path)} ${name}. To make it a new block instead: rung confirm-delete ${shellPath(from.path)}`;
          diag({ address, path: loc.path, severity: "error", code: "LOOKS_LIKE_RENAME", message: `${from.path} renamed by hand, not created; ${how}` });
          if (plan) planned({ address, path: loc.path, action: "conflict", detail: `${from.path} renamed by hand: not created (the LOOKS_LIKE_RENAME error below says what to do)` });
          continue;
        }
        // the old file of a block rung renamed or deleted, brought back unchanged by git: that block, not a new one
        // (all its files: an edited companion, a LAD block's .s7res, makes it new)
        const tomb = (await readTombstones(root)).find((x) => x.address === address);
        const blobs = new BlobStore(root);
        const oldText = (hash: string) => blobs.get(hash).then((b) => normalizeText(b.toString("utf8")), () => undefined);
        if (tomb && (await sameAsTombstone(tomb, loc.path.slice(loc.stem.length), Object.fromEntries(Object.entries(bundle).map(([k, v]) => [k, normalizeText(v)])), oldText))) {
          const went = tomb.to ? `was renamed to ${parseAddress(tomb.to).name} in TIA Portal` : tomb.by === "tia" ? "is gone from TIA Portal (renamed or deleted there)" : "was deleted by rung";
          const how = `delete ${shellPath(loc.path)} (git brought back the old file?); change it and it is created as a new block`;
          diag({ address, path: loc.path, severity: "error", code: "CAME_BACK", message: `${name} ${went}; this is its old file, not created: ${how}` });
          if (plan) planned({ address, path: loc.path, action: "conflict", detail: `${name} ${went}: ${how}` });
          continue;
        }
        queue.push({ address, name, form: loc.form, stem, bundle, expected: "absent", captured, kind: "create", rank: rankOf(loc.form, texts), deps: referencedNames(texts, name) });
      }
    } catch (e) {
      if (e instanceof BridgeError && FATAL_BRIDGE_CODES.has(e.code)) {
        await checkpoint();
        throw e;
      }
      if (e instanceof BridgeError || e instanceof WorkspaceError) warn(address, e.code, e.message);
      else if (isLockError(e)) warn(address, "FILE_LOCKED", `${(e as NodeJS.ErrnoException).path ?? "a file"} is locked or not readable (${(e as NodeJS.ErrnoException).code}); retrying on the next pass`);
      else throw e;
    } finally {
      done++;
      opts.onProgress?.(done, addresses.length);
      if (done % 100 === 0) await checkpoint();
    }
  }

  // Imports in dependency order; cycles and dependants of failed creates are blocked, never guessed.
  const imported: string[] = [];
  /** What TIA Portal's compile during the import said, per object (bridges that tell). */
  const compiledByImport = new Map<string, CompileMessage[]>();
  /** Imported objects whose users must compile too. */
  const withCallers: string[] = [];
  // a block whose last compile failed left its instance DBs and callers uncompiled in TIA Portal: fixed, they compile too
  const failedBefore = new Set<string>(
    await readFile(join(root, ".rung", "diagnostics.json"), "utf8")
      .then((t) => ((JSON.parse(t) as { items?: Diagnostic[] }).items ?? []).filter((d) => d.code === "COMPILE" && d.severity === "error").map((d) => d.address))
      .catch(() => []),
  );
  const byName = new Map(queue.map((j) => [j.name, j]));
  const order: ImportJob[] = [];
  const visiting = new Set<string>();
  const cyclic = new Set<string>();
  const visited = new Set<string>();
  const visit = (j: ImportJob, stack: ImportJob[]): void => {
    if (visited.has(j.address)) return;
    if (visiting.has(j.address)) {
      for (const s of stack.slice(stack.indexOf(j))) cyclic.add(s.address);
      return;
    }
    visiting.add(j.address);
    for (const d of j.deps) {
      const dep = byName.get(d);
      if (dep) visit(dep, [...stack, j]);
    }
    visiting.delete(j.address);
    visited.add(j.address);
    order.push(j);
  };
  for (const j of [...queue].sort((a, b) => a.rank - b.rank || (a.address < b.address ? -1 : 1))) visit(j, [j]);

  const failed = new Set<string>();
  // the rest of the PLC as TIA Portal holds it: an import TIA Portal refused may succeed once that changed
  const others = (address: string) => {
    const device = parseAddress(address).device;
    const lines = inv.items.filter((i) => i.address.device === device && i.entry.address !== address).map((i) => `${i.entry.address}\u0000${i.entry.fingerprint}`);
    return sha256(Buffer.from(lines.sort().join("\n"), "utf8"));
  };
  const refusalKey = (job: ImportJob) => sha256(Buffer.from(JSON.stringify(Object.entries(job.bundle).sort()), "utf8")) + ":" + others(job.address);
  // before the first write of the day TIA Portal archives the project: a whole project to go back to. Without it
  // nothing is written; the next pass tries again
  let backupFailed: string | undefined;
  if (!plan && order.length && cfg.sync.backup === "daily" && bridge.archive && (await backupDue(root, cfg, now()))) {
    try {
      opts.onPhase?.("archiving", "the project, before the first write of the day");
      const b = await bridge.archive(cfg.sync.backupDir);
      if (b) {
        await recordBackup(root, cfg, b.path, now());
        report.backup = { path: b.path, bytes: b.bytes };
      }
    } catch (e) {
      if (!(e instanceof BridgeError) || FATAL_BRIDGE_CODES.has(e.code)) throw e;
      backupFailed = e.message;
    }
  }
  for (const job of order) {
    const st = state.get(job.address);
    const primaryPath = job.captured.find((c) => c.role === "primary")?.path ?? job.stem + "." + job.form;
    if (backupFailed) {
      failed.add(job.address);
      diag({ address: job.address, path: primaryPath, severity: "error", code: "BACKUP_FAILED", message: `Not sent: TIA Portal could not archive the project first (${backupFailed}). rung writes nothing without that archive; sync.backup = "off" in rung.toml turns it off` });
      continue;
    }
    // an object TIA Portal already holds is still there after its update failed: its users go in and compile against it
    const blockedBy = job.deps.map((d) => byName.get(d)).find((d) => d && ((failed.has(d.address) && d.kind === "create") || cyclic.has(d.address)));
    if (cyclic.has(job.address) || blockedBy) {
      failed.add(job.address);
      diag({ address: job.address, path: primaryPath, severity: "error", code: "DEPENDENCY_BLOCKED", message: cyclic.has(job.address) ? `Cyclic dependency between changed objects (${queue.filter((q) => cyclic.has(q.address) && q.address !== job.address).map((q) => q.name).join(", ")}): rung cannot tell which to import first. Move one aside, sync, then put it back and sync again` : `Waiting for ${blockedBy!.address}, which could not be imported` });
      continue;
    }
    if (job.form === "tags.st" && opts.validateTags) {
      const problems = opts.validateTags(primaryPath, job.bundle[".tags.st"] ?? "");
      if (problems.length) {
        failed.add(job.address);
        for (const p of problems) diag({ address: job.address, path: primaryPath, severity: "error", code: p.code, line: p.line, message: `${p.message}. Nothing was changed in TIA Portal` });
        continue;
      }
    }
    const key = opts.refused ? refusalKey(job) : "";
    const earlier = opts.refused?.get(job.address);
    if (earlier && earlier.key === key) {
      failed.add(job.address);
      diag({ address: job.address, path: primaryPath, severity: "error", code: earlier.code, message: earlier.message });
      continue;
    }
    // a file saved in another encoding (e.g. Windows-1252) would lose its umlauts on the way to TIA
    if (Object.values(job.bundle).some((t) => t.includes("�"))) {
      const bad = [];
      for (const c of job.captured) if (!isUtf8(await readFile(rel2abs(root, c.path)).catch(() => Buffer.alloc(0)))) bad.push(c.path);
      if (bad.length) {
        failed.add(job.address);
        diag({ address: job.address, path: bad[0]!, severity: "error", code: "INVALID_ENCODING", message: `${bad.join(", ")} is not UTF-8 (probably Windows-1252); save it as UTF-8, rung imports nothing until then` });
        continue;
      }
    }
    const clash = numberClash(job, inv, queue);
    if (clash) {
      failed.add(job.address);
      diag({ address: job.address, path: primaryPath, severity: "error", code: "NUMBER_TAKEN", message: clash.message });
      if (plan) planned({ address: job.address, path: primaryPath, action: "conflict", detail: clash.detail });
      continue;
    }
    if (plan) {
      // what TIA Portal holds now (the base it last had, or what it was merged with) against what it would get
      const suffix = "." + job.form;
      const before = job.kind === "create" ? "" : job.kind === "merge" ? (job.tia?.[suffix] ?? "") : st ? ((await baseBundle(root, stemOf(st), st.files).catch(() => ({}) as Record<string, string>))[suffix] ?? "") : "";
      planned({ address: job.address, path: primaryPath, action: job.kind, before, after: job.bundle[suffix] ?? "" });
      imported.push(job.address);
      if (job.kind !== "update" || interfaceOf(job.form, before) === undefined || interfaceOf(job.form, before) !== interfaceOf(job.form, job.bundle[suffix])) withCallers.push(job.address);
      continue;
    }
    opts.onPhase?.("sending", primaryPath);
    const stage = await stageForImport(root, job.form, job.bundle);
    // TIA Portal exports no block it holds uncompiled: the bridge then checks start values against the text it last
    // exported, when that one was checked itself (taken while the block compiled)
    if (st && job.kind !== "create" && st.form === job.form && BASE_CHECKED_FORMS.has(job.form) && !st.warnings.some((w) => w === "INCONSISTENT" || w === "START_VALUES_UNCHECKED")) {
      const base = (await baseBundle(root, stemOf(st), st.files).catch(() => ({}) as Record<string, string>))["." + job.form];
      if (base !== undefined) await writeFile(stage.primary + ".rung-base", base);
    }
    // the operation's id: the bridge keeps a receipt when TIA Portal commits it (see sendsOf)
    const opId = randomUUID();
    if (st) {
      // the files this send was made from, kept until the import's outcome is recorded (see ObjectState.sending)
      const blobs = new BlobStore(root);
      const sending: StateFile[] = [];
      for (const [suffix, text] of Object.entries(job.local ?? job.bundle)) sending.push({ path: job.stem + suffix, role: suffix === "." + job.form ? "primary" : "companion" + suffix, hash: await blobs.put(text) });
      // a send whose outcome the last pass never recorded stays known: TIA Portal may have that one
      const sent = sendsOf(st).slice(0, 8);
      state.upsert({ ...st, sending, sendingOp: opId, sent: sent.length ? sent : undefined });
      await state.flush();
    }
    if (job.kind === "create" && !st) {
      // written down before TIA Portal creates it: an interrupted pass then knows the object came from this file,
      // and with what was sent, what someone may have changed in TIA Portal since
      const blobs = new BlobStore(root);
      const sending: StateFile[] = [];
      for (const [suffix, text] of Object.entries(job.bundle)) sending.push({ path: job.stem + suffix, role: suffix === "." + job.form ? "primary" : "companion" + suffix, hash: await blobs.put(text) });
      state.upsert({ address: job.address, path: primaryPath, form: job.form, fileHash: bundleHash(job.captured), files: job.captured, tiaFingerprint: "absent", baseId: "", readOnly: false, warnings: [], status: "importing", sending, sendingOp: opId });
      await state.flush();
    }
    let result;
    try {
      result = await bridge.importObject(job.address, job.form, stage.primary, job.expected, opId);
    } catch (e) {
      if (!(e instanceof BridgeError)) throw e;
      if (e.code === "OUTCOME_UNKNOWN") {
        // with what was sent (sending, or the new file of a create): rung resolve then lets the next pass tell
        state.upsert({
          ...(state.get(job.address) ?? { address: job.address, path: primaryPath, form: job.form, fileHash: "", files: [], tiaFingerprint: "absent", baseId: "", readOnly: false, warnings: [] }),
          status: "recoveryRequired",
        });
        await checkpoint();
        throw e;
      }
      if (FATAL_BRIDGE_CODES.has(e.code)) {
        await checkpoint();
        throw e;
      }
      failed.add(job.address);
      if (REFUSALS.has(e.code)) opts.refused?.set(job.address, { key, code: e.code, message: e.message });
      if (e.code === "STALE_REVISION") warn(job.address, e.code, "TIA Portal changed meanwhile; merging on the next pass");
      else {
        // TIA Portal names the line of a source it could not read as "Row 000010": the line of the file sent,
        // except that it counts an SCL code block's rows from 0 (DB, UDT and STL sources from 1)
        const row = e.code === "IMPORT_FAILED" ? /\bRow (\d+)\b/.exec(e.message) : null;
        const line = row ? Number(row[1]) + (job.form === "scl" ? 1 : 0) : 0;
        diag({ address: job.address, path: primaryPath, severity: "error", code: e.code, message: e.message, ...(line > 0 ? { line } : {}) });
      }
      // what was sent stays known: an error can come after TIA Portal took the import (another Openness client
      // replaced the block before the answer was read). After a stale refusal the listing's fingerprint is no proof
      // (the bridge may keep one by modification dates): the next pass exports TIA Portal's version and merges.
      if (st) {
        const cur = state.get(job.address) ?? st;
        const stale = e.code === "STALE_REVISION" && !cur.tiaFingerprint.startsWith("stale:");
        state.upsert({ ...cur, status: "fileDirty", ...(stale ? { tiaFingerprint: `stale:${cur.tiaFingerprint}` } : {}) });
      } else state.remove(job.address); // refused: still just a new file
      continue;
    } finally {
      await rm(stage.dir, { recursive: true, force: true });
    }
    opts.refused?.delete(job.address);
    // what it lost is written down before anything else can fail (publication, identification, a later import): the
    // report of this pass, or of the next one if this one is interrupted, says it
    if (result.sourceWarnings?.length) {
      state.addLosses(opId, job.address, result.sourceWarnings);
      await state.flush();
    }
    // Canonical rewrite: replace the imported files with TIA's form unless they were edited meanwhile.
    const staged = await mapStaged(root, result, null, job.stem);
    const pub = await planPublication(root, job.captured, staged.files);
    let next = await buildState(root, job.address, staged, false, now());
    // TIA Portal generates a block from a source anew, and an interface change gives it a new identity: the one
    // asked now lets a rename in TIA Portal before the next pass still be recognised
    const id = bridge.identify ? (await bridge.identify([job.address]).catch((e) => { if (e instanceof BridgeError && FATAL_BRIDGE_CODES.has(e.code)) throw e; return undefined; }))?.[job.address] : undefined;
    if (id) next.tiaId = id;
    if (pub.localEdit && next.form !== job.form) {
      // TIA Portal answered in a new form, but the file changed meanwhile: the state keeps the file's form, with
      // what was sent as its base, so the next pass sends the newer edit and then takes the new form
      next = { ...next, path: primaryPath, form: job.form, files: job.captured, fileHash: bundleHash(job.captured) };
    }
    if (pub.localEdit) warn(job.address, "EDITED_DURING_IMPORT", "the file changed while it was imported; the newer edit is sent on the next pass");
    else if (pub.targets.length || pub.removes.length) {
      const opId = randomUUID();
      await publishBundle(root, { opId, address: job.address, targets: pub.targets, removes: pub.removes, nextState: next }, { keepJournal: true });
      pendingOps.push(opId);
    }
    state.upsert(next);
    if (job.kind === "create") report.created++;
    else if (job.kind === "merge") report.merged++;
    else report.imported++;
    // a new block comes back in TIA Portal's own layout: the file on disk is not what was written
    for (const message of result.startValueChanges ?? []) warn(job.address, "START_VALUE_CHANGED", message, next.path);
    for (const message of result.startValueWarnings ?? []) warn(job.address, "START_VALUES", message, next.path);
    for (const code of result.warnings ?? []) if (IMPORT_HINTS[code]) warn(job.address, code, IMPORT_HINTS[code], next.path);
    const relaid = job.kind === "create" && !pub.localEdit && pub.targets.length > 0;
    report.changes!.push({ path: primaryPath, action: job.kind === "update" ? "import" : job.kind, ...(relaid ? { relaid } : {}) });
    imported.push(job.address);
    if (result.compile) compiledByImport.set(job.address, result.compile);
    // its instance DBs and callers compile again only when what they see of it changed, or rung cannot tell
    const before = job.kind === "update" && st ? (await baseBundle(root, stemOf(st), st.files).catch(() => ({}) as Record<string, string>))["." + job.form] : undefined;
    const was = interfaceOf(job.form, before);
    // a DB is the exception: TIA Portal marks its users inconsistent after any import of it, a start value too
    if (!result.compile || job.form === "db" || failedBefore.has(job.address) || was === undefined || was !== interfaceOf(job.form, job.bundle["." + job.form])) withCallers.push(job.address);
  }
  await checkpoint();

  if (plan) {
    // what would be compiled: the imported objects (by their imports) and, where they need it, their users
    if (imported.length && cfg.sync.compile !== "none") plan.compile = cfg.sync.compile === "all" ? ["(the whole PLC)"] : [...new Set([...imported, ...(await withUsers(root, state, withCallers)).addresses])];
    report.plan = plan;
    return report;
  }

  // Compile what was imported and turn compiler messages into diagnostics.
  /** Everything this pass compiled: its old compile messages are answered by this one's. */
  const compiled = new Set(imported);
  /** PLCs compiled whole (sync.compile = "all"): every old compile message of theirs is answered. */
  const compiledPlcs = new Set<string>();
  if (imported.length && cfg.sync.compile !== "none") {
    const byDevice = new Map<string, string[]>();
    for (const a of imported) {
      const d = parseAddress(a).device;
      byDevice.set(d, [...(byDevice.get(d) ?? []), a]);
    }
    for (const [device, addrs] of byDevice) {
      try {
        let raw: CompileMessage[];
        if (cfg.sync.compile === "all") {
          opts.onPhase?.("compiling", device);
          raw = await bridge.compile(device, []);
          compiledPlcs.add(device);
        } else {
          // the import compiled the object itself already; what is left is its users, where they need it
          const own = addrs.filter((a) => compiledByImport.has(a));
          const order = new Map(imported.map((a, i) => [a, i]));
          const changed = addrs.filter((a) => withCallers.includes(a));
          const lastChange = Math.max(-1, ...changed.map((a) => order.get(a)!));
          // a user imported before the last interface change of the pass compiled against the old interface: again
          // A quick TIA pass has no consistency inventory. Include the users it knows from the workspace.
          const affected = await withUsers(root, state, quick && /^V\d+$/.test(inv.info.tiaVersion) ? addrs : changed);
          const scope = new Set(affected.addresses.filter((a) => !compiledByImport.has(a) || order.get(a)! < lastChange));
          let dbUsers = affected.dbUsers;
          // V20 can leave a caller uncompiled after a body-only import with the same interface.
          const entries = inv.items.filter((item) => item.address.device === device).map((item) => item.entry);
          const consistent = new Set(entries.filter((e) => e.isConsistent === true && !isReadOnlyEntry(e) && !scope.has(e.address) && !compiled.has(e.address)).map((e) => e.address));
          if (consistent.size) {
            const known = Object.fromEntries(entries.flatMap((e) => e.revisionKey && e.revisionAt
              ? [[e.address, { key: e.revisionKey, fingerprint: e.fingerprint, at: e.revisionAt, libraryType: e.libraryType }]] : []));
            const invalidated = new Set((await bridge.listObjects(device, known))
              .filter((e) => e.isConsistent === false && consistent.has(e.address) && !isReadOnlyEntry(e)).map((e) => e.address));
            if (invalidated.size) {
              const users = await withUsers(root, state, addrs);
              for (const address of users.addresses) if (invalidated.has(address)) scope.add(address);
              dbUsers = users.dbUsers;
            }
          }
          // A caller imported after the UDT may still have compiled against the DB's old interface.
          for (const [db, users] of dbUsers) {
            if (!scope.has(db)) continue;
            for (const user of users) {
              scope.delete(user);
              scope.add(user);
            }
          }
          // each object keeps the messages of the last compile that saw it: FB_Motor's import compiles its caller's
          // old text, the caller's own import a moment later compiles its new one (a renamed parameter in both)
          if (scope.size) opts.onPhase?.("compiling", "what uses the changed blocks");
          const events = [...own.map((a) => compiledByImport.get(a)!), ...(scope.size ? [await bridge.compile(device, [...scope])] : [])];
          // only a compile that ran answers the old messages (one TIA Portal refused keeps them)
          for (const a of scope) compiled.add(a);
          const covers = events.map((msgs, i) => new Set([...(i < own.length ? [own[i]!] : scope), ...msgs.flatMap((m) => (m.address ? [m.address] : []))]));
          const last = new Map<string, number>();
          covers.forEach((c, i) => c.forEach((a) => last.set(a, i)));
          raw = events.flatMap((msgs, i) => msgs.filter((m) => !m.address || last.get(m.address) === i));
        }
        const msgs = await placeCompileMessages(root, (a) => state.get(a)?.path, raw, (f) => readFile(f, "utf8"));
        for (const m of msgs) {
          // "No block was compiled. All blocks are up-to-date." says nothing about any file
          if (m.severity === "info" && /^No block was compiled/i.test(m.description)) continue;
          const target = m.address ?? `plc:${device}`;
          const path = (target && state.get(target)?.path) || "";
          const revision = target ? state.get(target)?.tiaFingerprint : undefined;
          const fileHash = target ? state.get(target)?.fileHash : undefined;
          diag({ address: target, path, severity: m.severity, code: "COMPILE", message: m.description, ...(m.line ? { line: m.line } : {}), ...(m.section === "body" && m.bodyLine ? { tiaLine: m.bodyLine } : {}), ...(m.column ? { column: m.column } : {}), ...(revision ? { revision } : {}), ...(fileHash ? { fileHash } : {}) });
        }
      } catch (e) {
        if (!(e instanceof BridgeError)) throw e;
        warn(`plc:${device}`, "COMPILE_FAILED", e.message);
      }
    }
  }

  if (imported.length && cfg.sync.compile !== "none") report.compiled = [...compiled];
  if (compiledPlcs.size) report.compiledPlcs = [...compiledPlcs];
  for (const w of await stillNamingOld(root, state, recognized)) warn(w.address, "OLD_NAME", w.message, w.path);
  // every loss not told yet, this pass's and an interrupted one's; marked as told only once the report that carries
  // it is handed back (lossesTold), not here: a retry or a watch pass may still combine this report with another
  for (const l of state.pendingLosses()) for (const message of l.messages) warn(l.address, "SOURCE_LOSS", message);
  // the inventory was taken before this pass compiled: what it compiled answers for itself (with errors if any)
  for (let i = report.diagnostics.length - 1; i >= 0; i--) {
    const d = report.diagnostics[i]!;
    if (d.code === "INCONSISTENT" && (compiled.has(d.address) || ofPlcs(d.address, compiledPlcs))) report.diagnostics.splice(i, 1);
    // an object new or renamed in this pass got its file after the inventory
    else if (d.code === "INCONSISTENT" && !d.path) report.diagnostics[i] = { ...d, path: state.get(d.address)?.path ?? "" };
  }
  await writeDiagnostics(
    root,
    report.diagnostics,
    (d) => {
      if (!d.address || compiled.has(d.address) || ofPlcs(d.address, compiledPlcs)) return false;
      const now = state.get(d.address);
      return !!now && (d.fileHash ? now.fileHash === d.fileHash : !d.revision || now.tiaFingerprint === d.revision);
    },
    (d) => !!quick && d.code !== "COMPILE" && (!items.has(d.address) || (d.code === "INCONSISTENT" && !compiled.has(d.address))),
  );
  await state.flush();
  return report;
}

/** Deletes an object in TIA after the user deleted its files and confirmed. */
/**
 * TIA Portal's version of one object as rung last had it, back in its files (a deleted file too); the person's
 * version is kept in .rung/recovery. Offline: the next pass brings anything newer from TIA Portal.
 */
export async function restoreFile(root: string, state: StateStore, path: string): Promise<{ copy?: string; wasDeleted?: boolean }> {
  const st = state.byPath(path);
  if (!st) throw new WorkspaceError("NOT_MIRRORED", `${path} is not a file rung mirrors (rung status lists them)`);
  if (st.status === "conflicted") throw new WorkspaceError("BAD_ARGUMENT", `${path} is in conflict: rung resolve ${shellPath(st.path)} --theirs takes TIA Portal's version`);
  const opId = randomUUID();
  const recoveryDir = join(root, ".rung", "recovery", "restore-" + opId);
  const blobs = new BlobStore(root);
  let kept = false;
  let wasDeleted = false;
  for (const f of st.files) {
    const now = await diskHash(root, f.path, f.hash);
    if (now === f.hash) continue;
    if (now !== "absent") kept = true;
    else wasDeleted = true;
    await replaceGuarded(rel2abs(root, f.path), await blobs.get(f.hash), { expectedHash: now, recoveryDir, force: true });
  }
  state.upsert({ ...st, status: st.status === "pendingDelete" || st.status === "fileDirty" ? "synced" : st.status, notSent: undefined });
  await state.flush();
  return { ...(kept ? { copy: relative(root, recoveryDir).split(sep).join("/") } : {}), ...(wasDeleted ? { wasDeleted } : {}) };
}

/** An object whose files are gone here and whose block is this new file's under another name: a rename by hand. */
async function renamedBy(root: string, state: StateStore, address: string, text: string): Promise<ObjectState | undefined> {
  const { name, device } = parseAddress(address);
  const blobs = new BlobStore(root);
  // the block's own name in every form a rename touches ("Old", Old in the header, #Old for an FC's return value)
  // stands for one placeholder; trailing blanks and line endings do not count
  const lines = (s: string, own: string) => {
    const word = new RegExp(`("|#|\\b)${own.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}("|\\b)`, "gi");
    return normalizeText(s).replace(/[ \t]+$/gm, "").replace(word, "\u0000").split("\n").filter((l) => l.trim());
  };
  const mine = lines(text, name);
  for (const st of state.all()) {
    const primary = st.files.find((f) => f.role === "primary") ?? st.files[0];
    if (!primary || st.readOnly || parseAddress(st.address).device !== device || (st.status !== "pendingDelete" && (st.status !== "synced" || existsSync(rel2abs(root, primary.path))))) continue;
    const old = parseAddress(st.address).name;
    if (old.toLowerCase() === name.toLowerCase()) continue;
    const before = await blobs.get(primary.hash).then((b) => b.toString("utf8"), () => undefined);
    if (!before) continue;
    // the same block, give or take a small edit made with the rename: lines on one side only, few of them
    const theirs = lines(before, old);
    const left = new Map<string, number>();
    for (const l of theirs) left.set(l, (left.get(l) ?? 0) + 1);
    let differ = 0;
    for (const l of mine) {
      const n = left.get(l) ?? 0;
      if (n) left.set(l, n - 1);
      else differ++;
    }
    for (const n of left.values()) differ += n;
    if (differ <= Math.max(2, Math.floor(Math.max(theirs.length, mine.length) / 10)) && Math.min(theirs.length, mine.length) >= 3) return st;
  }
  return undefined;
}

/** A PLC's default tag table, which TIA Portal never deletes (its name follows TIA's language). */
function isDefaultTagTable(address: string): boolean {
  const a = parseAddress(address);
  return a.kind === "tagtable" && !a.unit && /^(default tag table|standard-variablentabelle|table des variables standard|tabella delle variabili standard|tabla de variables estándar)$/i.test(a.name);
}

export async function confirmDelete(
  root: string,
  bridge: { deleteObject(address: string, expectedTiaRevision: string, operationId: string): Promise<unknown> },
  state: StateStore,
  address: string,
  opts: { force?: boolean } = {},
): Promise<{ users: string[] }> {
  const st = state.get(address);
  const gone = !!st && (await Promise.all(st.files.map((f) => diskHash(root, f.path)))).every((h) => h === "absent");
  // a file deleted since the last pass is a pending delete as well: rung status lists it so
  if (!st || (st.status !== "pendingDelete" && !(st.status === "synced" && gone))) throw new WorkspaceError("NOTHING_PENDING", `${address} has no pending delete (rung status lists them)`);
  if (!gone) throw new WorkspaceError("LOCAL_CHANGES", `${address} has files again; delete not confirmed`);
  const { name } = parseAddress(address);
  if (isDefaultTagTable(address))
    throw new WorkspaceError("NOT_DELETABLE", `TIA Portal never deletes a PLC's default tag table; restore ${st.path} (git checkout -- "${st.path}", or rung pull)`);
  // what still names it stops compiling: say so first, and only --force deletes it anyway
  const users = (await withUsers(root, state, [address])).addresses.filter((a) => a !== address);
  if (users.length && !opts.force)
    throw new WorkspaceError("IN_USE", `${name} is used by ${users.map((a) => state.get(a)?.path ?? a).join(", ")}; they will not compile without it. rung confirm-delete ${shellPath(st.path)} --force deletes it anyway`);
  await bridge.deleteObject(address, st.tiaFingerprint, randomUUID());
  const tomb = tombstoneOf(st, {});
  if (tomb) await recordTombstone(root, tomb).catch(() => undefined);
  state.remove(address);
  await state.flush();
  return { users };
}

function missingConflictFile(error: NodeJS.ErrnoException): null {
  if (error.code !== "ENOENT") throw error;
  return null;
}

/**
 * Resolves a conflict recorded by syncOnce:
 *  - "theirs": the TIA version replaces the workspace file (the workspace version is kept in .rung/recovery);
 *  - "ours" / "merged": the current workspace file is the resolution and is imported on the next pass
 *    against exactly the TIA revision the conflict was computed from.
 */
export async function resolveConflict(root: string, state: StateStore, path: string, mode: "ours" | "theirs" | "merged"): Promise<void> {
  const st = state.byPath(path);
  if (!st || (st.status !== "conflicted" && st.status !== "recoveryRequired")) throw new WorkspaceError("NOTHING_PENDING", `${path} is not in conflict (rung status lists conflicts)`);
  const recoveryDir = join(root, ".rung", "recovery", "resolve-" + randomUUID());
  if (st.status === "recoveryRequired") return resolveUnknownImport(root, state, st, mode, recoveryDir);
  const tiaFiles = st.conflict?.tiaFiles ?? st.files;
  const tiaFingerprint = st.conflict?.tiaFingerprint ?? st.tiaFingerprint;
  if (st.conflict?.deletedInTia) {
    // the object no longer exists in TIA Portal
    if (mode === "theirs") {
      // accept the delete: the edited files go to recovery, nothing is lost
      for (const f of st.files) {
        const from = rel2abs(root, f.path);
        if (!existsSync(from)) continue;
        await mkdir(join(recoveryDir, dirname(f.path)), { recursive: true });
        await rename(from, join(recoveryDir, f.path));
      }
    }
    // ours / merged: forget the old object; the next pass sees a new file and creates it in TIA
    state.remove(st.address);
    await state.flush();
    return;
  }
  // TIA Portal's side came in another form (a tag table that became .tags.st)
  const tiaForm = st.conflict?.tiaForm;
  let resolved: ObjectState;
  if (mode === "theirs") {
    const blobs = new BlobStore(root);
    for (const f of tiaFiles)
      await replaceGuarded(rel2abs(root, f.path), await blobs.get(f.hash), { expectedHash: await diskHash(root, f.path), recoveryDir, force: true });
    if (tiaForm)
      // the files of the old form go to recovery: TIA's version replaces them
      for (const f of st.files) {
        const from = rel2abs(root, f.path);
        if (tiaFiles.some((t) => t.path === f.path) || !existsSync(from)) continue;
        await mkdir(join(recoveryDir, dirname(f.path)), { recursive: true });
        await rename(from, join(recoveryDir, f.path));
      }
    resolved = { ...st, files: tiaFiles, fileHash: bundleHash(tiaFiles), path: tiaFiles.find((f) => f.role === "primary")?.path ?? st.path, ...(tiaForm ? { form: tiaForm } : {}), tiaFingerprint, status: "synced", conflict: undefined };
  } else if (tiaForm) {
    // ours / merged across a form change: the person's file (its form) is sent against TIA's current version;
    // TIA's answer then brings the new form. The .tia helper files show TIA's side meanwhile.
    resolved = { ...st, tiaFingerprint, status: "fileDirty", conflict: undefined };
  } else {
    const markers = /^(?:<<<<<<< file|\|{7} base|=======|>>>>>>> tia)[ \t]*\r?$/m;
    for (const f of tiaFiles) {
      const primary = await readFile(rel2abs(root, f.path), "utf8").catch(missingConflictFile) ?? "";
      const merged = await readFile(rel2abs(root, f.path + ".conflict"), "utf8").catch(missingConflictFile);
      if (mode === "merged" && merged !== null && !markers.test(merged)) {
        // the user merged inside the .conflict file; it becomes the file (the old one is kept for recovery)
        await replaceGuarded(rel2abs(root, f.path), Buffer.from(merged, "utf8"), { expectedHash: await diskHash(root, f.path), recoveryDir, force: true });
      } else if (markers.test(primary)) {
        throw new WorkspaceError("CONFLICT_MARKERS", `${f.path} still contains conflict markers${merged !== null ? ` (so does ${f.path}.conflict)` : ""}`);
      } else if (
        mode === "merged" &&
        (st.conflict?.local?.[f.path] !== undefined ? (await diskHash(root, f.path)) === st.conflict.local[f.path] : merged !== null && normalizeText(primary) === normalizeText(fileSide(merged)))
      ) {
        // nothing was merged: the file is as it was when the conflict came (an older state: still only its own
        // side). Taken as it is, TIA Portal's side would be lost
        const detail = merged === null
          ? `${f.path} still matches your side of the conflict: merge into ${f.path}`
          : `${f.path}.conflict still contains conflict markers: merge it there, or merge into ${f.path} and delete ${f.path}.conflict`;
        throw new WorkspaceError(
          "CONFLICT_MARKERS",
          `${detail}; rung resolve ${f.path} --ours keeps your file; rung resolve ${f.path} --theirs takes TIA Portal's`,
        );
      }
    }
    // Base = the TIA version the conflict saw: the next pass sees "file modified, TIA unchanged" and imports.
    resolved = { ...st, files: tiaFiles, fileHash: bundleHash(tiaFiles), tiaFingerprint, status: "fileDirty", conflict: undefined };
  }
  // the helper files go to .rung/recovery instead of being deleted: nothing a person typed is lost
  for (const f of tiaFiles)
    for (const suffix of CONFLICT_SUFFIXES) {
      const from = rel2abs(root, f.path + suffix);
      if (!existsSync(from)) continue;
      await mkdir(join(recoveryDir, dirname(f.path)), { recursive: true });
      await rename(from, join(recoveryDir, f.path + suffix));
    }
  state.upsert(resolved);
  await state.flush();
}

/**
 * An import that timed out: TIA Portal may or may not have it, so nothing is assumed. "ours" hands the file back
 * to the next pass, which compares it with TIA Portal again (the TIA revision is marked stale): sent again when
 * TIA Portal does not have it, merged or a conflict when it does. "theirs" puts back the version from before the
 * import (the file goes to .rung/recovery) and the next pass brings TIA Portal's.
 */
async function resolveUnknownImport(root: string, state: StateStore, st: ObjectState, mode: "ours" | "theirs" | "merged", recoveryDir: string): Promise<void> {
  const create = st.tiaFingerprint === "absent";
  if (mode === "theirs") {
    const blobs = new BlobStore(root);
    for (const f of st.files) {
      const from = rel2abs(root, f.path);
      if (!existsSync(from)) continue;
      if (create) {
        await mkdir(join(recoveryDir, dirname(f.path)), { recursive: true });
        await rename(from, join(recoveryDir, f.path));
      } else await replaceGuarded(from, await blobs.get(f.hash), { expectedHash: await diskHash(root, f.path), recoveryDir, force: true });
    }
    if (create) state.remove(st.address);
    else state.upsert({ ...st, status: "synced", tiaFingerprint: `stale:${st.tiaFingerprint}`, sending: undefined, sendingOp: undefined, sent: undefined });
  } else if (create) {
    // as a create Ctrl+C interrupted: finished from TIA Portal's side if it has the object, else created again
    state.upsert({ ...st, status: "importing" });
  } else state.upsert({ ...st, status: "fileDirty", tiaFingerprint: `stale:${st.tiaFingerprint}` });
  await state.flush();
}

/** The workspace's side of a .conflict file: the common lines and the lines between <<<<<<< file and the next marker. */
function fileSide(conflict: string): string {
  const out: string[] = [];
  let part: "common" | "file" | "other" = "common";
  for (const line of conflict.replace(/\r\n/g, "\n").split("\n")) {
    if (line === "<<<<<<< file") part = "file";
    else if ((line === "||||||| base" || line === "=======") && part === "file") part = "other";
    else if (line === ">>>>>>> tia") part = "common";
    else if (part !== "other") out.push(line);
  }
  return out.join("\n");
}

const utf8 = new TextDecoder("utf-8", { fatal: true });
function isUtf8(bytes: Uint8Array): boolean {
  try {
    utf8.decode(bytes);
    return true;
  } catch {
    return false;
  }
}
