// SPDX-License-Identifier: BUSL-1.1
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { oldNodeMessage } from "../src/nodeGuard.js";

describe("rung on an old Node.js", () => {
  it("says which Node.js it found and what to do, instead of a stack trace", () => {
    expect(oldNodeMessage({}, "18.20.8")).toBe("rung needs Node.js 22 or newer, and this is Node.js 18.20.8. Install a newer one from https://nodejs.org and run rung again.\n");
  });

  it("lets a Node.js that can run rung through", () => {
    expect(oldNodeMessage({ styleText: () => "" }, "22.13.0")).toBeUndefined();
  });

  it("is checked before anything else of rung loads", () => {
    const bin = readFileSync(new URL("../src/bin.ts", import.meta.url), "utf8");
    expect(bin.split("\n").find((l) => l.startsWith("import "))).toBe('import "./nodeGuard.js";');
  });
});
