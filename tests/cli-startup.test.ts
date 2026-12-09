// SPDX-License-Identifier: MIT
// What every rung command loads before it runs: the release bundle (tools/release/bundle.mjs) evaluates what bin.ts
// imports statically at startup. The MCP SDK with its schemas and the LSP protocol libraries are for rung mcp and
// rung lsp only: elsewhere they are a dynamic import, which the bundle evaluates when the command asks for it.
import { describe, expect, it } from "vitest";
import { build } from "esbuild";
import { resolve } from "node:path";

describe("rung's startup", () => {
  it("loads the MCP and LSP libraries only for rung mcp and rung lsp", { timeout: 60_000 }, async () => {
    const r = await build({
      entryPoints: [resolve("packages/cli/src/bin.ts")],
      bundle: true,
      platform: "node",
      format: "cjs",
      write: false,
      metafile: true,
      outfile: "rung.cjs",
      logLevel: "silent",
    });
    const inputs = r.metafile.inputs;
    const entry = Object.keys(inputs).find((k) => k.replace(/\\/g, "/").endsWith("packages/cli/src/bin.ts"))!;
    // every module reachable from bin.ts without a dynamic import
    const eager = new Set([entry]);
    for (const file of eager) for (const i of inputs[file]?.imports ?? []) if (i.kind !== "dynamic-import" && !i.external) eager.add(i.path);
    const loaded = (lib: RegExp) => [...eager].map((f) => f.replace(/\\/g, "/")).filter((f) => lib.test(f));
    expect(loaded(/node_modules\/(\.pnpm\/[^/]+\/node_modules\/)?(@modelcontextprotocol|zod|ajv)\//)).toEqual([]);
    expect(loaded(/node_modules\/(\.pnpm\/[^/]+\/node_modules\/)?vscode-(languageserver|jsonrpc)\//)).toEqual([]);
    expect(loaded(/packages\/(mcp\/|lsp\/dist\/server\.js)/)).toEqual([]);
    // and the commands still reach them
    expect(Object.keys(inputs).some((f) => /@modelcontextprotocol/.test(f))).toBe(true);
    expect(Object.keys(inputs).some((f) => /vscode-languageserver/.test(f))).toBe(true);
  });
});
