import { defineConfig } from "vitest/config";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// every run in a temp folder of its own (tests/temp-isolation.test.ts says why); its workers and the programs
// they start inherit it. Under its long name: a CI runner hands out an 8.3 one (RUNNER~1), and tests compare paths
const runTemp = realpathSync.native(process.env.RUNG_TEST_TEMP ?? mkdtempSync(join(tmpdir(), "rung-tests-")));
Object.assign(process.env, { RUNG_TEST_TEMP: runTemp, TEMP: runTemp, TMP: runTemp, TMPDIR: runTemp });

const src = (p: string) => fileURLToPath(new URL(`./packages/${p}/src/index.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@rung/core": src("core"),
      "@rung/bridge-client": src("bridge-client"),
      "@rung/sync": src("sync"),
      "@rung/cli": src("cli"),
      // before @rung/lsp, which would match it as a prefix
      "@rung/lsp/server": fileURLToPath(new URL("./packages/lsp/src/server.ts", import.meta.url)),
      "@rung/lsp": src("lsp"),
      "@rung/graph": src("graph"),
      "@rung/mcp": src("mcp"),
      "@rung/live": src("live"),
      "@rung/sim": src("sim"),
    },
  },
  test: {
    env: { TEMP: runTemp, TMP: runTemp, TMPDIR: runTemp },
    globalSetup: ["./tests/temp-setup.ts"],
    include: ["packages/*/test/**/*.test.ts", "editors/vscode/test/**/*.test.ts", "tests/**/*.test.ts"],
    testTimeout: 20000,
    // live e2e suites share one TIA Portal instance: run their files one after another
    fileParallelism: process.env.RUNG_E2E !== "1",
    // type-only tests (the extension's copy of a server model stays identical) run through the type checker
    typecheck: { enabled: true, include: ["**/*-compat.test.ts"], tsconfig: "./tsconfig.typecheck.json" },
  },
});
