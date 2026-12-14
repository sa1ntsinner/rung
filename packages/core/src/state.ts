// SPDX-License-Identifier: BUSL-1.1
import { randomBytes, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { existsSync } from "node:fs";
import { link, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "./atomic.js";
import { WorkspaceError } from "./errors.js";
import { isContained } from "./layout.js";

export type ObjectStatus =
  | "synced"
  | "conflicted"
  | "pending"
  | "fileDirty"
  | "tiaDirty"
  | "bothDirty"
  | "importing"
  | "exporting"
  | "merging"
  | "pendingDelete"
  | "recoveryRequired";

export interface StateFile {
  path: string;
  role: string;
  hash: string;
}

export interface ObjectState {
  address: string;
  /** Workspace-relative path of the primary file. */
  path: string;
  form: string;
  /** Bundle hash over role/hash pairs of all files. */
  fileHash: string;
  files: StateFile[];
  tiaFingerprint: string;
  /** Hash of the immutable base bundle manifest in .rung/base/. */
  baseId: string;
  expectedFileHash?: string;
  expectedTiaFingerprint?: string;
  readOnly: boolean;
  warnings: string[];
  status: ObjectStatus;
  /** Why the last attempt left this edit in the workspace. */
  notSent?: { code: string; message: string };
  /** Epoch ms of the last verification by export + hash (weak revisions). */
  verifiedAt?: number;
  /** TIA Portal's lasting identity of the object (ObjectIdentifierProvider, V20 and later): the same after a rename there. */
  tiaId?: string;
  /** Set while status is "conflicted": the TIA revision and files the conflict was computed against. */
  /** deletedInTia: the object is gone from TIA Portal while the file was edited (resolve --ours recreates it). */
  /** tiaForm: the form TIA Portal's side came in, when it is not the file's (a tag table that became .tags.st). */
  /**
   * `local`: hash of each workspace file (by path) when its .conflict file was written; resolve --merged refuses
   * while the file is still exactly that (nothing merged into it).
   */
  conflict?: { tiaFingerprint: string; tiaFiles: StateFile[]; tiaForm?: string; deletedInTia?: true; local?: Record<string, string> };
  /**
   * Set while an import runs: the workspace files the import was made from (blob hashes; for a merge, the file
   * side, not the merged text). A pass that was interrupted leaves it behind, and the next pass tells from it
   * whether TIA Portal already has the edit: then these files are the base the file was edited from since.
   */
  sending?: StateFile[];
  /** The import operation `sending` went with: the bridge keeps a receipt of each one TIA Portal committed. */
  sendingOp?: string;
  /**
   * Earlier sends whose outcome was never recorded either (several passes interrupted in a row), newest first,
   * with their operations: TIA Portal may have any one of them, and with receipts rung knows which it took.
   */
  sent?: { files: StateFile[]; op?: string }[];
}

/**
 * What an import operation lost (SOURCE_LOSS warnings), kept by operation apart from the object's state, which a
 * pass replaces as it goes: written the moment the bridge says it, reported until a finished sync report carried it,
 * and then remembered as told, so a receipt asked again does not say it twice.
 */
export interface PendingLoss {
  address: string;
  messages: string[];
  /** Epoch ms of the report that told it; unset while it is still to be told. */
  reported?: number;
}

export interface Binding {
  projectPath: string;
  tiaVersion: string;
  devices: string[];
}

interface StateDoc {
  format: 1;
  workspaceId: string;
  binding: Binding;
  objects: Record<string, ObjectState>;
  losses?: Record<string, PendingLoss>;
}

interface LockInfo {
  host: string;
  pid: number;
  nonce: string;
  startedAt?: number;
}

const STATE_FORMAT = 1;

function sameBinding(a: Binding, b: Binding): boolean {
  return (
    a.projectPath.replace(/\//g, "\\").toLowerCase() === b.projectPath.replace(/\//g, "\\").toLowerCase() &&
    a.tiaVersion === b.tiaVersion &&
    JSON.stringify([...a.devices].sort()) === JSON.stringify([...b.devices].sort())
  );
}

/** What differs between the stored binding and rung.toml, in words. */
function bindingDifference(stored: Binding, wanted: Binding): string {
  if (stored.projectPath.replace(/\//g, "\\").toLowerCase() !== wanted.projectPath.replace(/\//g, "\\").toLowerCase())
    return `the workspace state belongs to ${stored.projectPath}, rung.toml names ${wanted.projectPath}`;
  if (stored.tiaVersion !== wanted.tiaVersion) return `the workspace state was made with TIA Portal ${stored.tiaVersion}, rung.toml says ${wanted.tiaVersion}`;
  const list = (d: string[]) => (d.length ? d.join(", ") : "all PLCs");
  return `the workspace state mirrors ${list(stored.devices)}, rung.toml lists ${list(wanted.devices)}`;
}

function sortedJson(value: unknown): string {
  return JSON.stringify(
    value,
    (_k, v) =>
      v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
        : v,
    2,
  ) + "\n";
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Single-writer workspace state (.rung/state.json), rewritten atomically.
 * Holding a StateStore means holding .rung/lock.
 */
export class StateStore {
  private objects = new Map<string, ObjectState>();
  private paths = new Map<string, string>();
  private losses = new Map<string, PendingLoss>();
  private dirty = false;
  private closed = false;

  private constructor(
    readonly root: string,
    readonly workspaceId: string,
    readonly binding: Binding,
    private readonly lockNonce: string,
  ) {}

  static rungDir(root: string) {
    return join(root, ".rung");
  }

  /** binding = null reuses the stored binding (read-mostly commands such as status). */
  static async open(root: string, binding: Binding | null, opts: { rebind?: boolean } = {}): Promise<StateStore> {
    const dir = StateStore.rungDir(root);
    await mkdir(dir, { recursive: true });
    // .rung/ can come with the repository: one that is a link or junction out of the workspace would have rung write
    // its state, blobs and recovery copies (and sweep its staging folders) somewhere else
    if (!(await isContained(root, dir))) throw new WorkspaceError("PATH_ESCAPE", `${dir} leads out of the workspace (a link or junction). Remove it; rung makes its own .rung folder.`);
    const nonce = await StateStore.acquireLock(dir);
    try {
      let doc: StateDoc | undefined;
      try {
        doc = JSON.parse(await readFile(join(dir, "state.json"), "utf8")) as StateDoc;
        // Only ENOENT is a fresh clone. Never replace a damaged state with an empty one.
        if (!doc || (doc.format === STATE_FORMAT && (
          typeof doc.workspaceId !== "string" || typeof doc.binding?.projectPath !== "string" ||
          typeof doc.binding.tiaVersion !== "string" || !Array.isArray(doc.binding.devices) ||
          !doc.binding.devices.every(d => typeof d === "string") ||
          !doc.objects || typeof doc.objects !== "object" || Array.isArray(doc.objects) ||
          Object.values(doc.objects).some(o => typeof o?.address !== "string" || typeof o.path !== "string" || !Array.isArray(o.files))
        ))) throw new Error("invalid workspace state");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT")
          throw new WorkspaceError(
            "STATE_FORMAT",
            `${join(dir, "state.json")} is unreadable (${e instanceof Error ? e.message : String(e)}). Rename it to state.json.bad and run rung pull: files that match TIA Portal are taken over, edited ones are kept and reported`,
          );
      }
      if (doc && doc.format !== STATE_FORMAT)
        throw new WorkspaceError(
          "STATE_FORMAT",
          doc.format > STATE_FORMAT ? `a newer rung wrote ${join(dir, "state.json")} (format ${doc.format}); update rung to work in this workspace` : `state format ${doc.format} is not supported`,
        );
      // a clone of a workspace has its rung.toml but not the machine state, which stays out of git
      if (!doc && !binding) throw new WorkspaceError("NOT_A_WORKSPACE", existsSync(join(root, "rung.toml")) ? `${root} has no local state yet (a fresh clone?): run rung pull` : `${root} has no rung state; run rung init`);
      if (doc && binding && !opts.rebind && !sameBinding(doc.binding, binding))
        throw new WorkspaceError("BINDING_MISMATCH", `${bindingDifference(doc.binding, binding)}; rung init --rebind binds the workspace anew`);
      const store = new StateStore(root, doc?.workspaceId ?? randomUUID(), binding ?? doc!.binding, nonce);
      for (const o of Object.values(doc?.objects ?? {})) store.put(o);
      if (doc?.losses && typeof doc.losses === "object" && !Array.isArray(doc.losses))
        for (const [op, l] of Object.entries(doc.losses)) if (typeof l?.address === "string" && Array.isArray(l.messages)) store.losses.set(op, l);
      store.dirty = !doc || !!opts.rebind;
      return store;
    } catch (e) {
      await StateStore.releaseLock(dir, nonce);
      throw e;
    }
  }

  private static async acquireLock(dir: string): Promise<string> {
    const lock = join(dir, "lock");
    const mine: LockInfo = { host: hostname(), pid: process.pid, nonce: randomBytes(8).toString("hex"), startedAt: Date.now() };
    for (let attempt = 0; attempt < 3; attempt++) {
      // Write the complete lock record first, then publish it with an exclusive link: a lock file is never empty.
      const tmp = `${lock}.new-${mine.nonce}`;
      await writeFile(tmp, JSON.stringify(mine));
      try {
        await link(tmp, lock);
        return mine.nonce;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      } finally {
        await unlink(tmp).catch(() => {});
      }
      let owner: LockInfo | undefined;
      let ageMs = 0;
      try {
        ageMs = Date.now() - (await stat(lock)).mtimeMs;
        owner = JSON.parse(await readFile(lock, "utf8")) as LockInfo;
      } catch {
        owner = undefined;
      }
      // Unreadable lock (left by an older rung that crashed mid-write) counts as stale once it is clearly old.
      const knownOwner = owner && typeof owner.host === "string" && owner.host && Number.isInteger(owner.pid) && owner.pid > 0 ? owner : undefined;
      const stale = knownOwner ? knownOwner.host === hostname() && knownOwner.pid !== process.pid && !alive(knownOwner.pid) : ageMs > 30_000;
      if (!stale) throw new WorkspaceError("STATE_LOCKED", `workspace is in use by ${knownOwner ? `${knownOwner.host} pid ${knownOwner.pid}` : "another process"}`);
      // Only one recoverer wins the rename; verify it moved the lock we inspected before discarding it.
      const moved = `${lock}.stale-${mine.nonce}`;
      try {
        await rename(lock, moved);
      } catch {
        continue; // someone else recovered it first
      }
      let check: LockInfo | undefined;
      try {
        check = JSON.parse(await readFile(moved, "utf8")) as LockInfo;
      } catch {
        check = undefined;
      }
      if ((check?.nonce ?? undefined) !== (owner?.nonce ?? undefined)) {
        // We grabbed a fresh lock taken by another recoverer: give it back untouched.
        await link(moved, lock).catch(() => {});
        await unlink(moved).catch(() => {});
        throw new WorkspaceError("STATE_LOCKED", "workspace lock changed during recovery");
      }
      await unlink(moved).catch(() => {});
    }
    throw new WorkspaceError("STATE_LOCKED", "could not acquire workspace lock");
  }

  private static async releaseLock(dir: string, nonce: string) {
    const lock = join(dir, "lock");
    try {
      const owner = JSON.parse(await readFile(lock, "utf8")) as LockInfo;
      if (owner.nonce === nonce) await unlink(lock);
    } catch {
      /* already gone */
    }
  }

  private put(o: ObjectState) {
    const prev = this.objects.get(o.address);
    if (prev) this.paths.delete(prev.path);
    const copy = structuredClone(o);
    this.objects.set(o.address, copy);
    this.paths.set(copy.path, copy.address);
  }

  get(address: string): ObjectState | undefined {
    const o = this.objects.get(address);
    return o && structuredClone(o);
  }

  byPath(path: string): ObjectState | undefined {
    const a = this.paths.get(path);
    return a === undefined ? undefined : this.get(a);
  }

  upsert(o: ObjectState): void {
    this.assertOpen();
    // TIA Portal's identity belongs to the address until it is removed: a state built anew (an import, an export) keeps it
    const prev = this.objects.get(o.address);
    if (prev?.tiaId && o.tiaId === undefined) o = { ...o, tiaId: prev.tiaId };
    this.put(o);
    this.dirty = true;
  }

  remove(address: string): void {
    this.assertOpen();
    const prev = this.objects.get(address);
    if (!prev) return;
    this.objects.delete(address);
    this.paths.delete(prev.path);
    this.dirty = true;
  }

  /**
   * Notes what an import operation lost. Once per operation: one already noted (told or not) is not noted again.
   * Not undone by a transaction: what TIA Portal holds now does not go back with the state.
   */
  addLosses(op: string, address: string, messages: readonly string[]): void {
    this.assertOpen();
    if (!messages.length || this.losses.has(op)) return;
    // told long ago: the bridge sweeps its receipts after 30 days, so nobody asks for these again
    const old = Date.now() - 31 * 24 * 3600_000;
    for (const [k, l] of this.losses) if (l.reported !== undefined && l.reported < old) this.losses.delete(k);
    this.losses.set(op, { address, messages: [...messages] });
    this.dirty = true;
  }

  /** Whether this operation's losses are noted already, told or not. */
  knowsLosses(op: string): boolean {
    return this.losses.has(op);
  }

  /** The losses not told yet, by operation. */
  pendingLosses(): (PendingLoss & { op: string })[] {
    return [...this.losses].filter(([, l]) => l.reported === undefined).map(([op, l]) => ({ op, ...structuredClone(l) }));
  }

  /** These operations' losses were in a report that was handed back. */
  async lossesReported(ops: readonly string[], at = Date.now()): Promise<void> {
    this.assertOpen();
    const marked: PendingLoss[] = [];
    for (const op of ops) {
      const l = this.losses.get(op);
      if (l && l.reported === undefined) {
        l.reported = at;
        marked.push(l);
        this.dirty = true;
      }
    }
    try {
      await this.flush();
    } catch (e) {
      // No report reached the caller. A retry or close must still see these as pending.
      for (const loss of marked) delete loss.reported;
      throw e;
    }
  }

  all(): ObjectState[] {
    return [...this.objects.keys()].sort().map((a) => this.get(a)!);
  }

  transaction<T>(fn: () => T): T {
    const snapObjects = structuredClone(this.objects);
    const snapPaths = new Map(this.paths);
    const snapDirty = this.dirty;
    try {
      return fn();
    } catch (e) {
      this.objects = snapObjects;
      this.paths = snapPaths;
      this.dirty = snapDirty;
      throw e;
    }
  }

  async flush(force = false): Promise<void> {
    if (!this.dirty && !force) return;
    const objects: Record<string, ObjectState> = {};
    for (const a of [...this.objects.keys()].sort()) objects[a] = this.objects.get(a)!;
    const doc: StateDoc = { format: STATE_FORMAT, workspaceId: this.workspaceId, binding: this.binding, objects, ...(this.losses.size ? { losses: Object.fromEntries(this.losses) } : {}) };
    await writeFileAtomic(join(StateStore.rungDir(this.root), "state.json"), sortedJson(doc));
    this.dirty = false;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    try {
      await this.flush();
    } finally {
      this.closed = true;
      await StateStore.releaseLock(StateStore.rungDir(this.root), this.lockNonce);
    }
  }

  /** Release the lock without writing: state.json stays as it was, whatever changed in memory. */
  async discard(): Promise<void> {
    this.dirty = false;
    await this.close();
  }

  private assertOpen() {
    if (this.closed) throw new Error("StateStore is closed");
  }
}
