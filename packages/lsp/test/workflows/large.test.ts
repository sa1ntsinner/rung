// SPDX-License-Identifier: BUSL-1.1
// A project of 2,000+ objects in the editor: the language server starts in reasonable time, answers while it
// idles, does not re-check the whole project over and over, and its first diagnostics agree with rung lint.
import { describe, it, expect } from "vitest";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateProject, writeWorkspace } from "./gen.js";
import { Editor, cliLint, sameDiags } from "./lsp-harness.js";

describe("a large project in the editor", () => {
  it("2,000+ objects: starts, idles quietly, and agrees with rung lint", { timeout: 300_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), "rung-large~1 "));
    const objects = generateProject(5, 650);
    expect(objects.length).toBeGreaterThan(2000);
    writeWorkspace(root, objects);
    for (const watch of [true, false]) {
      const t0 = Date.now();
      const ed = await Editor.open(root, { watch });
      const started = Date.now() - t0;
      try {
        expect(started, "start and first diagnostics").toBeLessThan(60_000);
        // idle: no file changes, so nothing to publish again
        let publishes = 0;
        ed.client.onNotification("textDocument/publishDiagnostics", () => publishes++);
        const idle = Date.now();
        await new Promise((r) => setTimeout(r, 5000));
        expect(publishes, `${publishes} diagnostics published in 5 s of idling (rung watch ${watch ? "running" : "not running"})`).toBe(0);
        const t1 = Date.now();
        expect(await ed.alive()).toBe(true);
        expect(Date.now() - t1, "a request while idle").toBeLessThan(2000);
        if (watch) {
          const lint = await cliLint(root);
          let checked = 0;
          for (const o of objects) {
            const got = ed.published.get(ed.uri(o.path).replace(/^file:\/\/\/([a-z])%3A/, (_, d: string) => `file:///${d.toUpperCase()}:`));
            if (!got) continue;
            checked++;
            expect(sameDiags(got, lint.get(o.path)), o.path).toBe(true);
          }
          expect(checked).toBe(objects.length);
        }
        void idle;
      } finally {
        await ed.close();
      }
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
});
