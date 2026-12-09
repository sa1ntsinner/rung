// SPDX-License-Identifier: MIT
// rung.nvim's headless checks (editors/neovim/tests), where Neovim is installed and the CLI is built. CI sets
// RUNG_REQUIRE_NVIM=1, NVIM_DAP and NEOTEST_DEPS: there a missing Neovim or plugin fails instead of skipping.
import { describe, it, expect, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { generateProject, writeWorkspace } from "../../packages/lsp/test/workflows/gen.js";

const plugin = fileURLToPath(new URL("../../editors/neovim", import.meta.url));
const cli = fileURLToPath(new URL("../../packages/cli/dist/index.js", import.meta.url));
const nvim = spawnSync("nvim", ["--version"], { encoding: "utf8" });
// rung.nvim needs Neovim 0.11+ (`nvim -l` came in 0.9): an older one, as Ubuntu 22.04 ships 0.6, would hang the run
const [major = 0, minor = 0] = (/NVIM v(\d+)\.(\d+)/.exec(nvim.stdout ?? "") ?? []).slice(1).map(Number);
const required = process.env.RUNG_REQUIRE_NVIM === "1";
const ready = required || (nvim.status === 0 && (major > 0 || minor >= 11) && existsSync(cli));

const run = (script: string, env: Record<string, string> = {}) => {
  const r = spawnSync("nvim", ["--headless", "--clean", "-l", script], { cwd: plugin, encoding: "utf8", timeout: 240_000, env: { ...process.env, ...env } });
  return { out: `${r.stdout}${r.stderr}${r.error ? String(r.error) : ""}`, status: r.status };
};

const grammar = fileURLToPath(new URL("../../grammars/tree-sitter-scl", import.meta.url));
const treeSitter = existsSync(join(grammar, "node_modules", "tree-sitter-cli"));
let built: string | undefined;
/** The SCL parser, built once from the grammar into a temporary folder. */
const parser = () => {
  if (built) return built;
  const file = join(mkdtempSync(join(tmpdir(), "rung-nvim-parser-")), process.platform === "win32" ? "scl.dll" : "scl.so");
  const r = spawnSync("npx", ["tree-sitter", "build", "-o", file], { cwd: grammar, encoding: "utf8", shell: process.platform === "win32", timeout: 240_000 });
  if (!existsSync(file)) throw new Error(`tree-sitter build: ${r.stdout}${r.stderr}`);
  return (built = file);
};
afterAll(async () => {
  if (built) await rm(dirname(built), { recursive: true, force: true });
});

describe.skipIf(!ready)("rung.nvim", () => {
  it("passes its smoke test: commands, tests, coverage, recorded expectations", () => {
    const r = run("tests/smoke.lua");
    expect(r.out).toContain("all passed");
    expect(r.status).toBe(0);
  }, 300_000);

  it("requests language-server results without blocking and rejects stale replies", () => {
    const r = run("tests/lsp.lua");
    expect(r.out).toContain("all passed");
    expect(r.status).toBe(0);
  });

  // the language server in a real session: every feature, umlauts and Cyrillic in positions, an edit that changes
  // another file's problems, a crash and the restart, then a generated project of 2,000+ objects
  it("drives a language-server session, a crash and a big workspace", async () => {
    const big = mkdtempSync(join(tmpdir(), "rung-nvim-big "));
    try {
      writeWorkspace(big, generateProject(5, 650));
      const r = run("tests/session.lua", { RUNG_BIG_WS: big, ...(treeSitter ? { RUNG_SCL_PARSER: parser() } : {}) });
      expect(r.out.split(/\r?\n/).filter((l) => l.startsWith("FAIL"))).toEqual([]);
      expect(r.out).toContain("all passed");
      expect(r.out).toContain("ok   big: another file's problem");
      expect(r.status).toBe(0);
    } finally {
      await rm(big, { recursive: true, force: true });
    }
  }, 300_000);

  it("streams a watch table", () => {
    const r = run("tests/watch-table.lua");
    expect(r.out).not.toMatch(/FAIL|Error/);
    expect(r.status).toBe(0);
  }, 60_000);

  // the queries on a parser built from the grammar: tree-sitter's CLI comes with `npm install` in the grammar's folder
  it.skipIf(!treeSitter && !required)("highlights SCL names as the queries mean them, in Neovim and Zed", () => {
    const r = run("tests/highlights.lua", { RUNG_SCL_PARSER: parser() });
    expect(r.out).toContain("all passed");
    expect(r.status).toBe(0);
  }, 300_000);

  // these need plugins next to rung.nvim: CI clones them at pinned versions
  for (const [script, env] of [["tests/dap.lua", "NVIM_DAP"], ["tests/neotest.lua", "NEOTEST_DEPS"]] as const) {
    it.skipIf(!process.env[env] && !required)(`passes ${script}`, () => {
      const r = run(script);
      expect(r.out).toContain("all passed");
      expect(r.status).toBe(0);
    }, 300_000);
  }
});
