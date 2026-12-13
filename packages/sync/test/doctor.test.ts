// SPDX-License-Identifier: BUSL-1.1
import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BridgeError, type ExportResult } from "@rung/bridge-client";
import { doctor, summarize } from "../src/index.js";
import { FakeBridge } from "./fake-bridge.js";

/** Fake whose import rewrites text the way TIA might (keyword casing, header normalization). */
class ImportingFake extends FakeBridge {
  transform: (s: string, round: number) => string = (s) => s;
  failImport = new Set<string>();
  noImport = new Set<string>();
  imports: { address: string; expected: string }[] = [];
  private rounds = new Map<string, number>();
  async importObject(address: string, _form: string, path: string, expected: string): Promise<ExportResult> {
    this.imports.push({ address, expected });
    if (this.failImport.has(address)) throw new BridgeError("IMPORT_FAILED", "compile error in source");
    if (this.noImport.has(address)) throw new BridgeError("UNSUPPORTED_OBJECT", "Cannot import form xml");
    const o = this.objects.get(address)!;
    const round = (this.rounds.get(address) ?? 0) + 1;
    this.rounds.set(address, round);
    const text = readFileSync(path, "utf8");
    this.edit(address, { ["." + o.form]: this.transform(text, round) });
    return { address, form: o.form, files: [], warnings: [], fingerprint: o.entry.fingerprint, bundleHash: "" };
  }
}

const root = () => mkdtempSync(join(tmpdir(), "rung-doctor-"));

describe("doctor", () => {
  it("reports a fixed point on the first pass", async () => {
    const b = new ImportingFake();
    b.add("plc:PLC_1/blocks/A", { content: "a := 1;\n" });
    const rows = await doctor(root(), b);
    expect(rows).toEqual([{ address: "plc:PLC_1/blocks/A", form: "scl", pass1Equal: true, pass2Equal: true }]);
  });

  it("recompiles a DB invalidated by round-tripping its UDT", async () => {
    const b = new ImportingFake();
    const db = "plc:PLC_1/blocks/Data";
    const caller = "plc:PLC_1/blocks/UseData";
    b.add(db, { form: "db", content: "DATA_BLOCK Data\n", isConsistent: true });
    b.add(caller, { isConsistent: true });
    b.add("plc:PLC_1/types/Layout", { kind: "type", form: "udt", content: "TYPE Layout\n", isConsistent: true });
    b.add("plc:PLC_1/blocks/Broken", { isConsistent: false });
    b.transform = (text) => {
      if (text.startsWith("TYPE")) b.objects.get(db)!.entry.isConsistent = false;
      return text;
    };
    const compile = vi.fn(async (_device: string, addresses: string[] = []) => {
      for (const address of addresses) b.objects.get(address)!.entry.isConsistent = true;
      if (addresses.includes(db)) b.objects.get(caller)!.entry.isConsistent = false;
      return [];
    });
    await doctor(root(), Object.assign(b, { compile }));
    expect(compile.mock.calls).toEqual([["PLC_1", [db]], ["PLC_1", [caller]]]);
    expect(b.objects.get(db)!.entry.isConsistent).toBe(true);
    expect(b.objects.get(caller)!.entry.isConsistent).toBe(true);
  });

  /** A LAD block mirrored as SIMATIC SD, which has no number in it; the SimaticML export shows the number. */
  function sdBlock(renumber: boolean) {
    const b = new ImportingFake();
    const address = "plc:PLC_1/blocks/Interlock";
    b.add(address, { form: "s7dcl", language: "LAD", content: "FUNCTION \"Interlock\" : Void\n", number: 10 });
    const exported = b.exportObject.bind(b);
    b.exportObject = async (address, form, dir) => {
      if (form !== "xml") return exported(address, form, dir);
      const path = join(dir, "obj.xml");
      writeFileSync(path, `<Number>${b.objects.get(address)!.entry.number}</Number>\n`);
      return { address, form: "xml", files: [{ path, role: "primary", sha256: "" }], warnings: [], fingerprint: "fp:x", bundleHash: "" };
    };
    // seen live on TIA Portal V20 before rung kept the number: the SD import gave FC10 the lowest free number
    if (renumber) b.transform = (text) => { b.objects.get(address)!.entry.number = 6; return text; };
    return { b, address };
  }

  it("round-trips an SD block in its SD form and checks that the import kept its number", async () => {
    const { b, address } = sdBlock(false);
    const [row] = await doctor(root(), b);
    expect(b.imports.map((i) => i.address)).toEqual([address]);
    expect(row).toEqual({ address, form: "s7dcl", pass1Equal: true, pass2Equal: true });
  });

  it("reports an SD block whose number the import changed", async () => {
    const { b, address } = sdBlock(true);
    const [row] = await doctor(root(), b);
    expect(row.pass1Equal).toBe(false);
    expect(row.error).toBe("the import changed the block number from 10 to 6");
  });

  it("skips export-only objects such as technology objects, and force tables as read-only", async () => {
    const b = new ImportingFake();
    b.add("plc:PLC_1/techobjects/Axis", { kind: "techobject", form: "xml", content: "<t/>\n" });
    b.noImport.add("plc:PLC_1/techobjects/Axis");
    b.add("plc:PLC_1/force/F", { kind: "forcetable", form: "xml", content: "<f/>\n" });
    const rows = await doctor(root(), b);
    expect(rows.find((r) => r.address.endsWith("/Axis"))).toMatchObject({ form: "xml", skipped: "no-import" });
    expect(rows.find((r) => r.address.endsWith("/F"))).toMatchObject({ skipped: "read-only" });
    expect(rows.every((r) => !r.error)).toBe(true);
  });

  it("reports an import that lost what its text cannot hold as a loss, not a fixed point", async () => {
    // review 126: the bridge said it reset ENO, the source came back the same, and doctor called it a fixed point
    const b = new ImportingFake();
    b.add("plc:PLC_1/blocks/A", { content: "a := 1;\n" });
    const imported = b.importObject.bind(b);
    b.importObject = async (...args: Parameters<ImportingFake["importObject"]>) => ({ ...(await imported(...args)), sourceWarnings: ["In A, TIA Portal's import of the SCL text lost automatic ENO was on and is now off"] });
    const [row] = await doctor(root(), b);
    expect(row!.pass1Equal).toBe(false);
    expect(row!.error).toMatch(/^SOURCE_LOSS: In A, .*automatic ENO was on and is now off/);
    expect(summarize([row!]).scl).toEqual({ pass1: 0, pass2: 0, never: 0, errors: 1 });
  });

  it("detects normalization that converges on the second pass", async () => {
    const b = new ImportingFake();
    b.add("plc:PLC_1/blocks/A", { content: "if x then y := 1; end_if;\n" });
    b.transform = (s) => s.replace(/\bif\b/g, "IF").replace(/\bthen\b/g, "THEN").replace(/\bend_if\b/g, "END_IF");
    const [row] = await doctor(root(), b);
    expect(row).toMatchObject({ pass1Equal: false, pass2Equal: true });
    expect(row!.diffSample).toContain("IF");
  });

  it("detects forms that never converge", async () => {
    const b = new ImportingFake();
    b.add("plc:PLC_1/blocks/A", { content: "x\n" });
    b.transform = (s, round) => s + `// round ${round}\n`;
    const [row] = await doctor(root(), b);
    expect(row).toMatchObject({ pass1Equal: false, pass2Equal: false });
  });

  it("passes the exact exported revision as the optimistic-concurrency token", async () => {
    const b = new ImportingFake();
    b.add("plc:PLC_1/blocks/A", { content: "x\n" });
    const fp = b.objects.get("plc:PLC_1/blocks/A")!.entry.fingerprint;
    await doctor(root(), b);
    expect(b.imports[0]!.expected).toBe(fp);
  });

  it("records errors per row and keeps going; skips read-only objects without importing", async () => {
    const b = new ImportingFake();
    b.add("plc:PLC_1/blocks/Bad", { content: "x\n" });
    b.add("plc:PLC_1/blocks/Good", { content: "y\n" });
    b.add("plc:PLC_1/blocks/Secret", { form: "protected.yaml", knowHowProtected: true, content: "r\n" });
    b.failImport.add("plc:PLC_1/blocks/Bad");
    const rows = await doctor(root(), b);
    expect(rows.find((r) => r.address.endsWith("/Bad"))!.error).toMatch(/IMPORT_FAILED/);
    expect(rows.find((r) => r.address.endsWith("/Good"))!.pass2Equal).toBe(true);
    expect(rows.find((r) => r.address.endsWith("/Secret"))!.skipped).toBe("read-only");
    expect(b.imports.map((i) => i.address)).not.toContain("plc:PLC_1/blocks/Secret");
  });

  it("summarizes per form and counts errors as failures", async () => {
    const s = summarize([
      { address: "a", form: "scl", pass1Equal: true, pass2Equal: true },
      { address: "b", form: "scl", pass1Equal: false, pass2Equal: true },
      { address: "c", form: "xml", pass1Equal: false, pass2Equal: false },
      { address: "d", form: "xml", pass1Equal: false, pass2Equal: false, error: "IMPORT_FAILED" },
    ]);
    expect(s).toEqual({ scl: { pass1: 1, pass2: 1, never: 0, errors: 0 }, xml: { pass1: 0, pass2: 0, never: 1, errors: 1 } });
  });
});
