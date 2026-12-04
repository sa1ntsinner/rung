// SPDX-License-Identifier: BUSL-1.1
// A repository can carry symbolic links (git makes them on Linux and macOS, and on Windows in developer mode). A link
// named like a source file must not pull a file from outside the workspace into the index, where the editor, lint,
// rung test and the MCP tools would show it.
import { expect, it } from "vitest";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceIndex, sourceStamp } from "../src/workspace.js";

const SECRET = "FUNCTION secret_from_outside : Void\nBEGIN\nEND_FUNCTION\n";

function linked(layout: "rung" | "tree") {
  const base = mkdtempSync(join(tmpdir(), "rung-links-"));
  const outside = join(base, "outside.scl");
  writeFileSync(outside, SECRET);
  const root = join(base, "ws");
  const dir = layout === "rung" ? join(root, "plc", "PLC_1", "blocks") : join(root, "src");
  mkdirSync(dir, { recursive: true });
  if (layout === "rung") writeFileSync(join(root, "rung.toml"), 'format = 1\n[project]\npath = "p.ap20"\ntiaVersion = "V20"\n');
  writeFileSync(join(dir, "Own.scl"), 'FUNCTION "Own" : Void\nBEGIN\nEND_FUNCTION\n');
  try {
    symlinkSync(outside, join(dir, "Leak.scl"), "file");
  } catch {
    return undefined; // no right to make links here (Windows without developer mode)
  }
  return root;
}

it.each(["rung", "tree"] as const)("leaves a link out of the workspace unread (%s layout)", async (layout) => {
  const root = linked(layout);
  if (!root) return;
  const index = new WorkspaceIndex();
  await index.load(root);
  const texts = [...index.docs.values()].map((d) => d.text);
  expect(texts.some((t) => t.includes("secret_from_outside"))).toBe(false);
  expect([...index.docs.keys()].some((u) => u.endsWith("Own.scl"))).toBe(true);
  expect(await sourceStamp(root)).not.toContain("Leak.scl");
});
