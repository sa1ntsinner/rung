// SPDX-License-Identifier: MIT
// .rung/simulate.json may come with the folder: the editor only takes it for a simulator on this computer, so it
// never sends the simulator login to, or monitors, an address the folder chose.
import { expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
vi.mock("vscode", () => ({}));
import { runningSimulator } from "../src/liveAccess";

it("takes only a loopback simulator marker", () => {
  const root = mkdtempSync(join(tmpdir(), "rung-sim-ext-"));
  mkdirSync(join(root, ".rung"));
  const marker = (url: string) => writeFileSync(join(root, ".rung", "simulate.json"), JSON.stringify({ url, pid: process.pid }));
  for (const url of ["http://192.168.0.1", "https://plc.example", "http://10.1.2.3:8080"]) {
    marker(url);
    expect(runningSimulator(root)).toBeUndefined();
  }
  marker("http://127.0.0.2:8080");
  expect(runningSimulator(root)).toBe("http://127.0.0.2:8080");
});
