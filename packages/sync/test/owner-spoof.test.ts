// SPDX-License-Identifier: BUSL-1.1
// .rung/owner.json comes with the folder: a cloned or unzipped workspace can carry one that names any pipe. A client
// only ever connects to the pipe rung derives from the workspace path, never to the one the file names.
import { expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OwnerClient, OwnerServer } from "../src/owner.js";

it("never connects to a pipe that a planted owner.json names", async () => {
  const root = mkdtempSync(join(tmpdir(), "rung-owner-spoof-"));
  const pipe = process.platform === "win32" ? `\\\\.\\pipe\\rung-spoof-${process.pid}-${Date.now()}` : join(root, "spoof.sock");
  let connections = 0;
  const attacker = createServer((s) => { connections++; s.destroy(); });
  await new Promise<void>((r) => attacker.listen(pipe, () => r()));
  try {
    mkdirSync(join(root, ".rung"));
    // pid 4 (Windows System) answers EPERM, which counts as alive; this test's own pid is alive everywhere
    writeFileSync(join(root, ".rung", "owner.json"), JSON.stringify({ protocol: 1, pid: process.pid, pipe, token: "t", startedAt: 0 }));
    expect(await OwnerClient.connect(root)).toBeNull();
    expect(connections).toBe(0);
  } finally {
    await new Promise<void>((r) => attacker.close(() => r()));
  }
});

it("still connects to the owner that really serves the workspace", async () => {
  const root = mkdtempSync(join(tmpdir(), "rung-owner-real-"));
  const server = await OwnerServer.start(root, { who: async () => "owner" });
  try {
    const client = await OwnerClient.connect(root);
    expect(await client!.request("who")).toBe("owner");
    client!.close();
  } finally {
    await server.close();
  }
});
