// SPDX-License-Identifier: MIT
// .rung/owner.json comes with the folder, also in Restricted Mode: the extension connects only to the pipe rung
// derives from the workspace path, never to one the file names (another program's, or \\host\pipe\… on the network).
import { expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
vi.mock("vscode", () => ({
  EventEmitter: class {
    event = () => ({ dispose() {} });
    fire() {}
    dispose() {}
  },
}));
import { OwnerEvents } from "../src/ownerEvents";

it("never connects to a pipe that a planted owner.json names", async () => {
  const root = mkdtempSync(join(tmpdir(), "rung-owner-events-"));
  const pipe = process.platform === "win32" ? `\\\\.\\pipe\\rung-spoof-ext-${process.pid}-${Date.now()}` : join(root, "spoof.sock");
  let connections = 0;
  const attacker = createServer((s) => { connections++; s.destroy(); });
  await new Promise<void>((r) => attacker.listen(pipe, () => r()));
  mkdirSync(join(root, ".rung"));
  writeFileSync(join(root, ".rung", "owner.json"), JSON.stringify({ protocol: 1, pid: process.pid, pipe, token: "t", startedAt: 1 }));
  const ws = { root, owner: { pid: process.pid, startedAt: 1 }, onDidChange: () => ({ dispose() {} }) };
  const events = new OwnerEvents(ws as never);
  try {
    await new Promise((r) => setTimeout(r, 300));
    expect(connections).toBe(0);
  } finally {
    events.dispose();
    await new Promise<void>((r) => attacker.close(() => r()));
  }
});

it("derives the pipe from the long path, like rung watch, when the folder is given by its 8.3 short name", async () => {
  if (process.platform !== "win32") return;
  const { execFileSync } = await import("node:child_process");
  const { realpath } = await import("node:fs/promises");
  const long = mkdtempSync(join(tmpdir(), "rungownerlongname-"));
  const short = execFileSync("cmd", ["/d", "/c", `for %I in (${long}) do @echo %~sI`], { encoding: "utf8" }).trim();
  if (!short || short.toLowerCase() === long.toLowerCase()) return; // 8.3 names off on this volume
  const { ownerPipe } = await import("../src/ownerEvents");
  const { createHash } = await import("node:crypto");
  const expected = "\\\\.\\pipe\\rung-" + createHash("sha256").update((await realpath(long)).toLowerCase()).digest("hex").slice(0, 16);
  expect(ownerPipe(short)).toBe(expected);
});

it("derives the same pipe as rung watch, and still follows the real owner", async () => {
  const { OwnerServer } = await import("@rung/sync");
  const { ownerPipe } = await import("../src/ownerEvents");
  const root = mkdtempSync(join(tmpdir(), "rung-owner-events-real-"));
  let asked = 0;
  const server = await OwnerServer.start(root, { status: async () => (asked++, {}) });
  expect(ownerPipe(root)).toBe(server.info.pipe);
  const events = new OwnerEvents({ root, owner: { pid: process.pid, startedAt: server.info.startedAt }, onDidChange: () => ({ dispose() {} }) } as never);
  try {
    await vi.waitFor(() => expect(asked).toBe(1));
  } finally {
    events.dispose();
    await server.close();
  }
});
