// SPDX-License-Identifier: MIT
// A test run never touches the person's clipboard: under the e2e suites the extension keeps copied text in memory.
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const system = vi.hoisted(() => ({ writeText: vi.fn(async () => {}), readText: vi.fn(async () => "theirs") }));
vi.mock("vscode", () => ({ env: { clipboard: system } }));
import { clipboard } from "../src/clipboard";

afterEach(() => vi.unstubAllEnvs());

describe("clipboard", () => {
  it("stays in memory under the e2e suites", async () => {
    vi.stubEnv("RUNG_E2E_SUITE", "fake");
    await clipboard.writeText("report");
    expect(await clipboard.readText()).toBe("report");
    expect(system.writeText).not.toHaveBeenCalled();
    expect(system.readText).not.toHaveBeenCalled();
  });

  it("is the system clipboard otherwise", async () => {
    vi.stubEnv("RUNG_E2E_SUITE", "");
    await clipboard.writeText("report");
    expect(system.writeText).toHaveBeenCalledWith("report");
  });

  it("only src/clipboard.ts reaches the system clipboard", () => {
    const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)]));
    const src = join(__dirname, "..", "src");
    const users = files(src).filter((f) => f.endsWith(".ts") && readFileSync(f, "utf8").includes("env.clipboard"));
    expect(users.map((f) => f.slice(src.length + 1).replace(/\\/g, "/"))).toEqual(["clipboard.ts"]);
  });
});
