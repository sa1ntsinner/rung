// SPDX-License-Identifier: BUSL-1.1
import { describe, it, expect, vi } from "vitest";
import { link, open, rename } from "node:fs/promises";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, existsSync, openSync, closeSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileAtomic, sha256, normalizeText, replaceGuarded, StateStore, WorkspaceError } from "../src/index.js";

const dir = () => mkdtempSync(join(tmpdir(), "rung-atomic-"));

vi.mock("node:fs/promises", { spy: true });

describe("normalizeText", () => {
  it("strips BOM, converts CRLF and ensures one trailing LF", () => {
    expect(normalizeText("﻿a\r\nb")).toBe("a\nb\n");
    expect(normalizeText("a\n")).toBe("a\n");
    expect(normalizeText("")).toBe("");
  });
});

describe("sha256", () => {
  it("hashes strings as UTF-8 and bytes as-is", () => {
    expect(sha256("Ü")).toBe(sha256(Buffer.from("Ü", "utf8")));
    expect(sha256("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });
});

describe("writeFileAtomic", () => {
  it("allows another writer after a state checkpoint fails during close", async () => {
    const root = dir();
    const binding = { projectPath: "fixture.ap20", tiaVersion: "V20", devices: ["PLC_1"] };
    const first = await StateStore.open(root, binding);
    const failure = Object.assign(new Error("disk full"), { code: "ENOSPC" });
    vi.mocked(open).mockRejectedValueOnce(failure);
    await expect(first.close()).rejects.toBe(failure);
    const second = await StateStore.open(root, binding);
    await second.close();
  });

  it("keeps the previous file and removes an incomplete staging file when the disk fills", async () => {
    const d = dir();
    const p = join(d, "existing.txt");
    writeFileSync(p, "user work");
    const failure = Object.assign(new Error("disk full"), { code: "ENOSPC" });
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(open).mockImplementationOnce(async (path, flags) => {
      const handle = await actual.open(path, flags);
      await handle.writeFile("partial data");
      vi.spyOn(handle, "writeFile").mockRejectedValueOnce(failure);
      return handle;
    });
    await expect(writeFileAtomic(p, "new data")).rejects.toBe(failure);
    expect(readFileSync(p, "utf8")).toBe("user work");
    expect(readdirSync(d)).toEqual(["existing.txt"]);
  });

  it("creates parents and publishes complete content", async () => {
    const d = dir();
    const p = join(d, "a", "b", "big.txt");
    const big = "x".repeat(5 * 1024 * 1024);
    await writeFileAtomic(p, big);
    expect(readFileSync(p, "utf8")).toBe(big);
    expect(readdirSync(join(d, "a", "b"))).toEqual(["big.txt"]);
  });
  it("replaces existing content", async () => {
    const d = dir();
    const p = join(d, "f.txt");
    writeFileSync(p, "old");
    await writeFileAtomic(p, "new");
    expect(readFileSync(p, "utf8")).toBe("new");
  });
});

describe("replaceGuarded", () => {
  it("preserves an editor save when a filesystem cannot publish using a hard link", async () => {
    const d = dir();
    const p = join(d, "new.scl");
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error("hard links unsupported"), { code: "ENOTSUP" }));
    // The editor creates the file after the fallback's existence check, just before rename.
    const fallback = vi.mocked(rename).mockImplementationOnce(async (from, to) => {
      writeFileSync(p, "editor save");
      await actual.rename(from, to);
    });
    try {
      await expect(replaceGuarded(p, "rung version", { expectedHash: "absent", recoveryDir: join(d, "rec") })).rejects.toThrow(/hard links/);
      expect(existsSync(p)).toBe(false);
    } finally {
      fallback.mockReset();
    }
  });

  it("restores the original path and keeps its recovery copy when hard links are unavailable", async () => {
    const d = dir();
    const p = join(d, "existing.scl");
    const recoveryDir = join(d, "rec");
    writeFileSync(p, "user work");
    const failure = Object.assign(new Error("hard links unsupported"), { code: "ENOTSUP" });
    vi.mocked(link).mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);
    await expect(replaceGuarded(p, "project version", { expectedHash: sha256("user work"), recoveryDir })).rejects.toThrow(/hard links/);
    expect(readFileSync(p, "utf8")).toBe("user work");
    expect(readFileSync(join(recoveryDir, readdirSync(recoveryDir)[0]!), "utf8")).toBe("user work");
  });

  it("creates a missing file when absence is expected", async () => {
    const d = dir();
    const p = join(d, "x.scl");
    const r = await replaceGuarded(p, "A\n", { expectedHash: "absent", recoveryDir: join(d, "rec") });
    expect(readFileSync(p, "utf8")).toBe("A\n");
    expect(r.preimage).toBeUndefined();
  });

  it("refuses to overwrite a file that appeared unexpectedly", async () => {
    const d = dir();
    const p = join(d, "x.scl");
    writeFileSync(p, "user work");
    await expect(replaceGuarded(p, "A\n", { expectedHash: "absent", recoveryDir: join(d, "rec") })).rejects.toMatchObject({ code: "LOCAL_CHANGES" });
    expect(readFileSync(p, "utf8")).toBe("user work");
  });

  it("replaces when the current content matches and keeps the preimage", async () => {
    const d = dir();
    const p = join(d, "x.scl");
    writeFileSync(p, "old\n");
    const r = await replaceGuarded(p, "new\n", { expectedHash: sha256("old\n"), recoveryDir: join(d, "rec") });
    expect(readFileSync(p, "utf8")).toBe("new\n");
    expect(r.preimage && readFileSync(r.preimage, "utf8")).toBe("old\n");
  });

  it("keeps the mode and previous CRLF bytes at a long path with spaces and non-ASCII names", async () => {
    const root = dir();
    const d = join(root, "OneDrive - Rung Fixture", ...Array(4).fill("Überwachung und Diagnose".repeat(3)));
    mkdirSync(d, { recursive: true });
    const p = join(d, "Drehzahl.scl");
    const original = "// Drehzahl\r\n";
    writeFileSync(p, original);
    chmodSync(p, 0o444);
    const { preimage } = await replaceGuarded(p, "// Änderung\n", { expectedHash: sha256(normalizeText(original)), recoveryDir: join(root, "rec") });
    try {
      expect(readFileSync(p, "utf8")).toBe("// Änderung\n");
      expect(statSync(p).mode & 0o200).toBe(0);
      expect(readFileSync(preimage!, "utf8")).toBe(original);
    } finally {
      chmodSync(p, 0o644);
      if (preimage) chmodSync(preimage, 0o644);
    }
  });

  it("preserves a local edit instead of overwriting it", async () => {
    const d = dir();
    const p = join(d, "x.scl");
    writeFileSync(p, "edited by user\n");
    await expect(replaceGuarded(p, "new\n", { expectedHash: sha256("old\n"), recoveryDir: join(d, "rec") })).rejects.toBeInstanceOf(WorkspaceError);
    expect(readFileSync(p, "utf8")).toBe("edited by user\n");
  });

  it("force mode snapshots the local edit and then replaces", async () => {
    const d = dir();
    const p = join(d, "x.scl");
    writeFileSync(p, "edited by user\n");
    const r = await replaceGuarded(p, "new\n", { expectedHash: sha256("old\n"), recoveryDir: join(d, "rec"), force: true });
    expect(readFileSync(p, "utf8")).toBe("new\n");
    expect(readFileSync(r.preimage!, "utf8")).toBe("edited by user\n");
  });

  it("keeps late writes through a handle opened before the swap", async () => {
    const d = dir();
    const p = join(d, "x.scl");
    writeFileSync(p, "old\n");
    const fd = openSync(p, "r+");
    const r = await replaceGuarded(p, "new\n", { expectedHash: sha256("old\n"), recoveryDir: join(d, "rec") });
    writeSync(fd, "LATE", 0);
    closeSync(fd);
    expect(readFileSync(p, "utf8")).toBe("new\n");
    // the late write landed in the retained preimage, not in the published file, and is not lost
    expect(readFileSync(r.preimage!, "utf8").startsWith("LATE")).toBe(true);
    expect(existsSync(r.preimage!)).toBe(true);
  });
});
