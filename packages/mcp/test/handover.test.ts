// SPDX-License-Identifier: BUSL-1.1
import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlobStore, sha256 } from "@rung/core";
import { changedFiles, handover, risks } from "../src/handover.js";

describe("download handover", () => {
  it("names what TIA Portal will ask for DB, UDT, interface and hardware changes", () => {
    const r = risks(["plc/PLC_1/blocks/DB_Recipe.db", "plc/PLC_1/types/UDT_Axis.udt", "plc/PLC_1/hardware/x.yaml"], ["FB_Valve"]);
    expect(r.join("\n")).toMatch(/reinit-db/);
    expect(r.join("\n")).toMatch(/UDT_Axis/);
    expect(r.join("\n")).toMatch(/FB_Valve.*stop-cpu/);
    expect(r.join("\n")).toMatch(/--hw/);
    expect(risks(["plc/PLC_1/blocks/FC_Scale.scl"])).toEqual([]);
  });

  it("lists uncommitted changes under plc/ from git and refuses to recommend a download with compile errors", async () => {
    const root = mkdtempSync(join(tmpdir(), "rung-handover-"));
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: root });
    git("init", "-q");
    mkdirSync(join(root, "plc", "PLC_1", "blocks"), { recursive: true });
    mkdirSync(join(root, ".rung"));
    writeFileSync(join(root, "plc", "PLC_1", "blocks", "FC_A.scl"), "a\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    writeFileSync(join(root, "plc", "PLC_1", "blocks", "FC_A.scl"), "b\n");
    writeFileSync(join(root, "plc", "PLC_1", "blocks", "DB_New.db"), "db\n");
    expect((await changedFiles(root))!.sort()).toEqual(["plc/PLC_1/blocks/DB_New.db", "plc/PLC_1/blocks/FC_A.scl"]);
    const md = await handover({ root, device: "PLC_1", compileErrors: [{ path: "plc/PLC_1/blocks/FC_A.scl", line: 3, message: "Tag #x not defined." }] });
    expect(md).toMatch(/1 compile error\(s\): do not download/);
    expect(md).toMatch(/DB_New\.db/);
    expect(readFileSync(join(root, ".rung", "download-request.md"), "utf8")).toBe(md);
  }, 60_000); // starts git: slow on a busy Windows runner

  it("measures against what TIA Portal has, not git, and says unknown where rung has no evidence", async () => {
    const root = mkdtempSync(join(tmpdir(), "rung-handover-"));
    mkdirSync(join(root, ".rung"));
    mkdirSync(join(root, "plc", "PLC_1", "blocks"), { recursive: true });
    const blobs = new BlobStore(root);
    const objects = await Promise.all(["FC_A.scl", "DB_Recipe.db"].map(async name => {
      const path = "plc/PLC_1/blocks/" + name;
      writeFileSync(join(root, path), "base\n");
      return { path, status: "synced", baseId: await blobs.put(JSON.stringify([{ path, role: "primary", hash: sha256("base\n") }])) };
    }));
    writeFileSync(join(root, objects[1]!.path), "edited after sync\n");
    const md = await handover({ root, device: "PLC_1", objects });
    expect(md).toMatch(/1 object\(s\) differ between the files and TIA Portal/);
    expect(md).toMatch(/- plc\/PLC_1\/blocks\/DB_Recipe\.db \(synced\)/);
    expect(md).toMatch(/reinit-db/); // its risks count although git shows no change
    expect(md).toMatch(/TIA Portal and the PLC\n\nUnknown: rung keeps no record of what the PLC runs/);
    expect(md).toMatch(/No source-bound compile record: current compile state is unknown/);
    expect(md).not.toMatch(/No compile errors/);
    expect(await handover({ root, device: "PLC_1" })).toMatch(/Unknown: nothing of this PLC is mirrored yet/);
    expect(await handover({ root, device: "PLC_1", objects, compileErrors: [] })).toMatch(/No compile errors in the last record.*does not prove/);
    writeFileSync(join(root, objects[1]!.path), "base\n");
    objects[1]!.status = "fileDirty";
    const reverted = await handover({ root, device: "PLC_1", objects });
    expect(reverted).not.toMatch(/object\(s\) differ/);
    expect(reverted).toMatch(/Files match the last base.*TIA Portal agreement is unknown/);
  });

  it("keeps the request inside the workspace even when .rung is a junction", async () => {
    const root = mkdtempSync(join(tmpdir(), "rung-handover-"));
    const outside = mkdtempSync(join(tmpdir(), "rung-outside-"));
    symlinkSync(outside, join(root, ".rung"), "junction");
    await handover({ root, device: "PLC_1" });
    expect(existsSync(join(outside, "download-request.md"))).toBe(false);
  });

  it("does not confirm agreement from a mirrored folder outside the workspace", async () => {
    const root = mkdtempSync(join(tmpdir(), "rung-handover-"));
    const outside = mkdtempSync(join(tmpdir(), "rung-outside-"));
    symlinkSync(outside, join(root, "plc"), "junction");
    writeFileSync(join(outside, "Pump.scl"), "base\n");
    const path = "plc/Pump.scl";
    const baseId = await new BlobStore(root).put(JSON.stringify([{ path, role: "primary", hash: sha256("base\n") }]));
    const md = await handover({ root, device: "PLC_1", objects: [{ path, status: "synced", baseId }] });
    expect(md).toContain("1 object(s) differ");
  });

  it("says so when the workspace is not a git repository", async () => {
    const root = mkdtempSync(join(tmpdir(), "rung-handover-"));
    expect(await changedFiles(root)).toBeNull();
  });
});
