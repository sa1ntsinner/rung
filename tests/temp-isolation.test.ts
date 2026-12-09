// SPDX-License-Identifier: BUSL-1.1
// Tests make thousands of temp folders (git repos, workspaces). In the shared system temp folder they piled up by
// the ten thousand and other suites ran beside them; git then failed now and then on files it had just written
// there. Each run gets its own temp folder, removed when the run ends.
import { describe, it, expect } from "vitest";
import { tmpdir } from "node:os";
import { basename } from "node:path";
import { spawnSync } from "node:child_process";

describe("the test run's temp folder", () => {
  it("is the run's own, for this process and for the programs it starts", () => {
    expect(basename(tmpdir())).toMatch(/^rung-tests-/);
    const child = spawnSync(process.execPath, ["-e", "process.stdout.write(require('node:os').tmpdir())"], { encoding: "utf8", windowsHide: true });
    expect(child.stdout).toBe(tmpdir());
  });
});
