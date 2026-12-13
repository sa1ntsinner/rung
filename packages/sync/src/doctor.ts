// SPDX-License-Identifier: BUSL-1.1
// rung doctor: measures whether export → import → export reaches a fixed point per object.
// It imports over objects, so it is only ever run against a generated fixture project.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { normalizeText } from "@rung/core";
import type { BridgeClient, ExportResult } from "@rung/bridge-client";
import { isReadOnlyEntry, STAGED_STEM, type BridgeLike } from "./pull.js";

export type DoctorBridge = BridgeLike & Pick<BridgeClient, "importObject"> & Partial<Pick<BridgeClient, "compile">>;

export interface DoctorRow {
  address: string;
  form: string;
  pass1Equal: boolean;
  pass2Equal: boolean;
  diffSample?: string;
  error?: string;
  skipped?: "read-only" | "unit" | "system" | "no-import";
}

interface Snapshot {
  result: ExportResult;
  primary: string;
  /** suffix → normalized text */
  files: Map<string, string>;
}

async function snapshot(bridge: DoctorBridge, address: string, dir: string, form: "auto" | "xml" = "auto"): Promise<Snapshot> {
  await mkdir(dir, { recursive: true });
  const result = await bridge.exportObject(address, form, dir);
  const files = new Map<string, string>();
  let primary = "";
  for (const f of result.files) {
    const suffix = basename(f.path).slice(STAGED_STEM.length);
    files.set(suffix, normalizeText(await readFile(f.path, "utf8")));
    if (f.role === "primary") primary = f.path;
  }
  return { result, primary, files };
}

function equal(a: Snapshot, b: Snapshot): boolean {
  if (a.files.size !== b.files.size) return false;
  for (const [k, v] of a.files) if (b.files.get(k) !== v) return false;
  return true;
}

/** First differing line pair, for the fact sheet. */
function diffSample(a: Snapshot, b: Snapshot): string {
  for (const [k, v] of a.files) {
    const w = b.files.get(k) ?? "";
    const la = v.split("\n");
    const lb = w.split("\n");
    for (let i = 0; i < Math.max(la.length, lb.length); i++)
      if (la[i] !== lb[i]) return `${k}:${i + 1}\n- ${la[i] ?? "<eof>"}\n+ ${lb[i] ?? "<eof>"}`;
  }
  return "(file set differs)";
}

export async function doctor(
  root: string,
  bridge: DoctorBridge,
  opts: { devices?: string[]; addresses?: string[]; onProgress?: (done: number, total: number, address: string) => void } = {},
): Promise<DoctorRow[]> {
  const work = join(root, ".rung", "doctor", randomUUID());
  const devices = opts.devices ?? (await bridge.projectInfo()).devices;
  const rows: DoctorRow[] = [];
  try {
    for (const device of devices) {
      const inventory = await bridge.listObjects(device);
      const entries = inventory.filter((e) => !opts.addresses || opts.addresses.includes(e.address));
      for (const [i, entry] of entries.entries()) {
        opts.onProgress?.(i + 1, entries.length, entry.address);
        const row: DoctorRow = { address: entry.address, form: "", pass1Equal: false, pass2Equal: false };
        rows.push(row);
        if (entry.unit) { row.skipped = "unit"; continue; }
        if (entry.isSystem) { row.skipped = "system"; continue; }
        if (isReadOnlyEntry(entry)) { row.skipped = "read-only"; continue; }
        const dir = join(work, String(rows.length));
        try {
          const a = await snapshot(bridge, entry.address, join(dir, "a"));
          row.form = a.result.form;
          // SIMATIC SD has no number for a block TIA numbers automatically: its SimaticML export shows whether
          // the import kept it
          const numberKept = async (pass: string) => {
            if (a.result.form !== "s7dcl" || entry.kind !== "block" || entry.number === undefined) return true;
            const native = await snapshot(bridge, entry.address, join(dir, "number-" + pass), "xml");
            const now = Number(/<Number>(\d+)<\/Number>/.exec([...native.files.values()].join("\n"))?.[1]);
            if (now === entry.number) return true;
            row.error = `the import changed the block number from ${entry.number} to ${now}`;
            return false;
          };
          // the import itself saying it lost something (SOURCE_LOSS) is no fixed point, whatever the text looks like
          const lost = (result: ExportResult) => {
            if (!result.sourceWarnings?.length) return false;
            row.error = `SOURCE_LOSS: ${result.sourceWarnings.join(" ")}`;
            return true;
          };
          if (lost(await bridge.importObject(entry.address, a.result.form, a.primary, a.result.fingerprint, randomUUID()))) continue;
          const b = await snapshot(bridge, entry.address, join(dir, "b"));
          if (!(await numberKept("b"))) continue;
          row.pass1Equal = equal(a, b);
          if (row.pass1Equal) {
            row.pass2Equal = true;
            continue;
          }
          row.diffSample = diffSample(a, b);
          if (lost(await bridge.importObject(entry.address, b.result.form, b.primary, b.result.fingerprint, randomUUID()))) continue;
          const c = await snapshot(bridge, entry.address, join(dir, "c"));
          row.pass2Equal = equal(b, c) && (await numberKept("c"));
        } catch (e) {
          const code = (e as { code?: string }).code;
          // watch/force tables and other export-only objects: nothing to round-trip
          if (code === "UNSUPPORTED_OBJECT" && !row.pass1Equal && row.form) { row.skipped = "no-import"; continue; }
          row.error = code ? `${code}: ${(e as Error).message}` : String(e);
        }
      }
      if (!bridge.compile) continue;
      // Reimporting a UDT can invalidate DBs that already passed their own round trip.
      const consistent = new Set(inventory.filter((e) => e.isConsistent === true).map((e) => e.address));
      if (!consistent.size) continue;
      const inconsistent = async () => (await bridge.listObjects(device))
        .filter((e) => e.isConsistent === false && consistent.has(e.address)).map((e) => e.address);
      const attempted = new Set<string>();
      for (let addresses = await inconsistent(); addresses.length; addresses = await inconsistent()) {
        // Compiling a DB against the new UDT can invalidate its callers in turn.
        const key = [...addresses].sort().join("\n");
        if (attempted.has(key) || attempted.size >= consistent.size) throw new Error(`Doctor left inconsistent objects: ${addresses.join(", ")}`);
        attempted.add(key);
        const error = (await bridge.compile(device, addresses)).find((m) => m.severity === "error");
        if (error) throw new Error(`Doctor could not recompile ${error.address ?? device}: ${error.description}`);
      }
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  return rows;
}

export type DoctorSummary = Record<string, { pass1: number; pass2: number; never: number; errors: number }>;

export function summarize(rows: readonly DoctorRow[]): DoctorSummary {
  const out: DoctorSummary = {};
  for (const r of rows) {
    if (r.skipped || !r.form) continue;
    const s = (out[r.form] ??= { pass1: 0, pass2: 0, never: 0, errors: 0 });
    if (r.error) s.errors++;
    else if (r.pass1Equal) s.pass1++;
    else if (r.pass2Equal) s.pass2++;
    else s.never++;
  }
  return out;
}
