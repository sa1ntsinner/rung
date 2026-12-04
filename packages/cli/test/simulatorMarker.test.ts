// SPDX-License-Identifier: BUSL-1.1
import { expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runningSimulator } from "../src/simulate.js";

it("finds the workspace's running rung simulate by its marker, and ignores one whose process is gone", async () => {
  const root = mkdtempSync(join(tmpdir(), "rung-sim-"));
  expect(await runningSimulator(root)).toBeUndefined();
  mkdirSync(join(root, ".rung"));
  writeFileSync(join(root, ".rung", "simulate.json"), JSON.stringify({ url: "http://127.0.0.2:8080", pid: process.pid }));
  expect(await runningSimulator(root)).toEqual({ url: "http://127.0.0.2:8080" });
  writeFileSync(join(root, ".rung", "simulate.json"), JSON.stringify({ url: "http://127.0.0.2:8080", pid: 2 ** 30 }));
  expect(await runningSimulator(root)).toBeUndefined();
});

it("never takes a marker that points off this computer (it may come with the folder)", async () => {
  const root = mkdtempSync(join(tmpdir(), "rung-sim-"));
  mkdirSync(join(root, ".rung"));
  for (const url of ["http://192.168.0.1", "https://plc.example:443", "http://10.0.0.5:8080", "http://[fe80::1]:80"]) {
    writeFileSync(join(root, ".rung", "simulate.json"), JSON.stringify({ url, pid: process.pid }));
    expect(await runningSimulator(root)).toBeUndefined();
  }
  for (const url of ["http://127.0.0.2:8080", "http://localhost:8080", "http://[::1]:8080"]) {
    writeFileSync(join(root, ".rung", "simulate.json"), JSON.stringify({ url, pid: process.pid }));
    expect(await runningSimulator(root)).toEqual({ url });
  }
});
