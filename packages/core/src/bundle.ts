// SPDX-License-Identifier: BUSL-1.1
// Content-addressed base blobs and a journal that makes multi-file publication recoverable.
import { mkdir, readdir, readFile, stat, unlink, writeFile, rename } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { normalizeText, replaceGuarded, sha256, writeFileAtomic } from "./atomic.js";
import { WorkspaceError } from "./errors.js";
import { isContained } from "./layout.js";
import type { ObjectState } from "./state.js";

export function bundleHash(files: readonly { role: string; hash: string }[]): string {
  return sha256(
    files
      .map((f) => `${f.role}\t${f.hash}`)
      .sort()
      .join("\n"),
  );
}

export class BlobStore {
  readonly dir: string;
  constructor(private readonly root: string) {
    this.dir = join(root, ".rung", "base");
  }
  private async path(hash: string): Promise<string> {
    const path = join(this.dir, hash.slice(0, 2), hash);
    if (!/^[a-f0-9]{64}$/.test(hash) || !(await isContained(this.root, path)))
      throw new WorkspaceError("PATH_ESCAPE", `${path} is not a workspace blob`);
    return path;
  }
  async put(data: string | Uint8Array): Promise<string> {
    const h = sha256(data);
    const p = await this.path(h);
    try {
      await stat(p);
    } catch {
      await writeFileAtomic(p, data);
    }
    return h;
  }
  async get(hash: string): Promise<Buffer> {
    return readFile(await this.path(hash));
  }
}

export interface PublishTarget {
  /** Workspace-relative POSIX path. */
  path: string;
  /** Blob hash of the new content. */
  hash: string;
  /** Hash the file must have now, or "absent". */
  prevHash: string | "absent";
}

export interface PublishIntent {
  opId: string;
  address: string;
  targets: PublishTarget[];
  removes: { path: string; prevHash: string }[];
  nextState: ObjectState;
}

async function checkPath(root: string, path: string): Promise<void> {
  if (!(await isContained(root, path))) throw new WorkspaceError("PATH_ESCAPE", `${path} resolves outside the workspace`);
}

// An interrupted publication can resume after the user replaced a folder with a junction.
async function checkPublication(root: string, intent: PublishIntent): Promise<void> {
  await checkPath(root, join(root, ".rung", "recovery", intent.opId));
  for (const t of intent.targets) await checkPath(root, abs(root, t.path));
  for (const r of intent.removes) {
    await checkPath(root, abs(root, r.path));
    await checkPath(root, join(root, ".rung", "trash", intent.opId, r.path));
  }
}

export class Journal {
  readonly dir: string;
  constructor(private readonly root: string) {
    this.dir = join(root, ".rung", "journal");
  }
  private async path(opId: string): Promise<string> {
    const file = join(this.dir, `${opId}.json`);
    await checkPath(this.root, file);
    return file;
  }
  async write(intent: PublishIntent): Promise<void> {
    await writeFileAtomic(await this.path(intent.opId), JSON.stringify(intent));
  }
  async done(opId: string): Promise<void> {
    await unlink(await this.path(opId)).catch(() => {});
  }
  async pending(): Promise<PublishIntent[]> {
    await checkPath(this.root, this.dir);
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return [];
    }
    const out: PublishIntent[] = [];
    for (const n of names.filter((n) => n.endsWith(".json")).sort())
      out.push(JSON.parse(await readFile(await this.path(n.slice(0, -5)), "utf8")) as PublishIntent);
    return out;
  }
}

/** The file's hash; `like` when it holds that text with other line endings, a BOM or no final newline (git's autocrlf). */
async function currentHash(abs: string, like?: string): Promise<string | "absent"> {
  let bytes: Buffer;
  try {
    bytes = await readFile(abs);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    throw e;
  }
  const hash = sha256(bytes);
  return like && hash !== like && sha256(normalizeText(bytes.toString("utf8"))) === like ? like : hash;
}

const abs = (root: string, rel: string) => join(root, ...rel.split("/"));

/** True if the directory lists exactly this spelling (case-insensitive filesystems also answer for other casings). */
async function exactName(p: string): Promise<boolean> {
  try {
    return (await readdir(dirname(p))).includes(basename(p));
  } catch {
    return false;
  }
}
/**
 * Key under which the filesystem sees the same file: case-insensitive and normalizing on
 * Windows and macOS (default volumes), exact on Linux.
 */
export const pathKey = (p: string) => (process.platform === "linux" ? p : p.normalize("NFC").toLowerCase());
const fold = pathKey;

async function apply(root: string, intent: PublishIntent, force: boolean): Promise<void> {
  const blobs = new BlobStore(root);
  const recoveryDir = join(root, ".rung", "recovery", intent.opId);
  for (const t of intent.targets) {
    const path = abs(root, t.path);
    const blob = await blobs.get(t.hash);
    // the file keeps the BOM it has (TIA Portal's copy gets one in staging only); a new file gets none
    const hadBom = await readFile(path).then((b) => b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf, () => false);
    const bytes = hadBom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), blob]) : blob;
    if (await currentHash(path) === sha256(bytes) && await exactName(path)) continue;
    await replaceGuarded(path, bytes, { expectedHash: t.prevHash, recoveryDir, force });
  }
  const targetKeys = new Set(intent.targets.map((t) => fold(t.path)));
  for (const r of intent.removes) {
    // A case-only rename (Motor.scl → MOTOR.scl) is the same file on Windows/macOS: never trash the new one.
    if (targetKeys.has(fold(r.path))) continue;
    const p = abs(root, r.path);
    const now = await currentHash(p, r.prevHash);
    if (now === "absent") continue;
    if (now !== r.prevHash && !force) throw new WorkspaceError("LOCAL_CHANGES", `${r.path} changed locally; not removed`);
    const dest = join(root, ".rung", "trash", intent.opId, ...r.path.split("/"));
    await mkdir(dirname(dest), { recursive: true });
    await rename(p, dest);
  }
}

/**
 * Publish all files of one object. Every target is checked against its expected
 * previous hash before anything is written; the intent is journaled so a crash in
 * the middle is rolled forward by recoverJournal().
 */
export async function publishBundle(root: string, intent: PublishIntent, opts: { force?: boolean; keepJournal?: boolean } = {}): Promise<PublishIntent> {
  await checkPublication(root, intent);
  if (!opts.force) {
    for (const t of intent.targets) {
      const now = await currentHash(abs(root, t.path), t.prevHash);
      if (now !== t.prevHash && now !== t.hash && await currentHash(abs(root, t.path), t.hash) !== t.hash)
        throw new WorkspaceError("LOCAL_CHANGES", `${t.path} changed locally; not overwritten`);
    }
    const targetKeys = new Set(intent.targets.map((t) => fold(t.path)));
    for (const r of intent.removes) {
      if (targetKeys.has(fold(r.path))) continue;
      const now = await currentHash(abs(root, r.path), r.prevHash);
      if (now !== "absent" && now !== r.prevHash) throw new WorkspaceError("LOCAL_CHANGES", `${r.path} changed locally; not removed`);
    }
  }
  const journal = new Journal(root);
  await journal.write(intent);
  await apply(root, intent, !!opts.force);
  // Callers that record nextState in a state file flushed later keep the journal entry until that flush.
  if (!opts.keepJournal) await journal.done(intent.opId);
  return intent;
}

/** Puts back the file a dropped write-back had moved aside (its preimage), if it did. */
async function restorePreimage(root: string, opId: string, t: PublishTarget): Promise<void> {
  if (t.prevHash === "absent") return;
  const dir = join(root, ".rung", "recovery", opId);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  for (const n of names)
    if ((await currentHash(join(dir, n), t.prevHash)) === t.prevHash) {
      await mkdir(dirname(abs(root, t.path)), { recursive: true });
      await rename(join(dir, n), abs(root, t.path));
      return;
    }
}

/** A retained preimage of `prevHash` for this operation proves an "absent" target is mid-publication, not foreign. */
async function hasPreimage(root: string, opId: string, prevHash: string): Promise<boolean> {
  const dir = join(root, ".rung", "recovery", opId);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return false;
  }
  for (const n of names) if ((await currentHash(join(dir, n), prevHash)) === prevHash) return true;
  return false;
}

export interface RecoveryReport {
  /** Intents that are now fully published; the caller must record nextState. */
  completed: ObjectState[];
  /** Objects whose write-back could not be finished; journal entry kept. */
  recoveryRequired: string[];
  /** Objects whose files were edited after an interrupted write-back: dropped, the files and the state kept. */
  dropped: string[];
}

export async function recoverJournal(root: string): Promise<RecoveryReport> {
  const journal = new Journal(root);
  const report: RecoveryReport = { completed: [], recoveryRequired: [], dropped: [] };
  for (const intent of await journal.pending()) {
    await checkPublication(root, intent);
    let consistent = true;
    for (const t of intent.targets) {
      const now = await currentHash(abs(root, t.path), t.prevHash);
      if (now === t.hash || now === t.prevHash || await currentHash(abs(root, t.path), t.hash) === t.hash) continue;
      if (now === "absent" && (await hasPreimage(root, intent.opId, t.prevHash))) continue;
      consistent = false;
    }
    // a file it was to remove, edited since, is the person's too
    const targetKeys = new Set(intent.targets.map((t) => fold(t.path)));
    for (const r of intent.removes) {
      if (targetKeys.has(fold(r.path))) continue;
      const now = await currentHash(abs(root, r.path), r.prevHash);
      if (now !== "absent" && now !== r.prevHash) consistent = false;
    }
    if (!consistent) {
      // A file was edited after the write-back stopped. The person's files stay and the write-back is dropped;
      // the state stays as it was, so the next pass compares the files with TIA Portal again (a merge, or a
      // conflict where both changed the same lines). A file the write-back had moved aside comes back.
      for (const t of intent.targets) if ((await currentHash(abs(root, t.path))) === "absent") await restorePreimage(root, intent.opId, t);
      await journal.done(intent.opId);
      report.dropped.push(intent.address);
      continue;
    }
    try {
      await apply(root, intent, false);
      await journal.done(intent.opId);
      report.completed.push(intent.nextState);
    } catch (e) {
      if (!(e instanceof WorkspaceError)) throw e;
      report.recoveryRequired.push(intent.address);
    }
  }
  return report;
}

/** Record a note next to retained recovery material (human-readable). */
export async function writeRecoveryNote(root: string, opId: string, text: string): Promise<void> {
  const p = join(root, ".rung", "recovery", opId, "README.txt");
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, text);
}
