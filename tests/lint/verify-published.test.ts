// SPDX-License-Identifier: MIT
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { verifyPublished } from "../../tools/release/verify-published.mjs";

const version = "0.3.7";
const releaseUrl = "https://api.github.com/repos/sa1ntsinner/rung/releases/tags/v0.3.7";
const sumsUrl = "https://github.com/sa1ntsinner/rung/releases/download/v0.3.7/SHA256SUMS.txt";
const marketplaceUrl = "https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery";
const openVsxUrl = "https://open-vsx.org/api/sa1ntsinner/rung-scl";
const npmUrl = "https://registry.npmjs.org/@rung-plc/cli";
const siteUrl = "https://sa1ntsinner.github.io/rung/";
// Recorded public responses, with unrelated fields and page markup removed.
const recorded = JSON.parse(readFileSync(new URL("../fixtures/release-0.3.7.json", import.meta.url), "utf8"));

async function check(responses = structuredClone(recorded)) {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === marketplaceUrl) {
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body)).filters[0].criteria).toEqual([{ filterType: 7, value: "sa1ntsinner.rung-scl" }]);
    }
    const body = responses[url];
    if (body === undefined) throw new Error(`Unexpected request for ${url}`);
    if (typeof body === "number") return new Response(null, { status: body });
    return new Response(typeof body === "string" ? body : JSON.stringify(body));
  });
  const lines: string[] = [];
  const code = await verifyPublished(version, fetch, (line: string) => lines.push(line));
  return { code, lines, fetch };
}

describe("published release", () => {
  it("reports all five channels from the recorded public responses", async () => {
    const { code, lines, fetch } = await check();
    expect(code).toBe(0);
    expect(lines).toEqual([
      "GitHub: v0.3.7 (5 asset checksums match)",
      "VS Code Marketplace: 0.3.7",
      "Open VSX: 0.3.7",
      "npm: 0.3.7",
      "Site: 0.3.7",
    ]);
    expect(fetch).toHaveBeenCalledTimes(6);
  });

  it("reports old channels and an unavailable endpoint in the same run", async () => {
    const responses = structuredClone(recorded);
    responses[marketplaceUrl].results[0].extensions[0].versions[0].version = "0.3.5";
    responses[openVsxUrl] = 503;
    responses[npmUrl]["dist-tags"].latest = "0.3.5";
    responses[siteUrl] = `<p>New in ${version}</p>` + responses[siteUrl].replace(version, "0.3.5");
    const { code, lines } = await check(responses);
    expect(code).toBe(1);
    expect(lines.slice(1)).toEqual([
      "VS Code Marketplace: FAIL — expected 0.3.7, found 0.3.5",
      "Open VSX: FAIL — HTTP 503",
      "npm: FAIL — expected 0.3.7, found 0.3.5",
      "Site: FAIL — expected 0.3.7, found 0.3.5",
    ]);
  });

  it.each([
    ["missing asset", (responses: typeof recorded) => {
      responses[releaseUrl].assets = responses[releaseUrl].assets.filter((asset: { name: string }) => asset.name !== "rung-scl.vsix");
    }, "missing uploaded asset rung-scl.vsix"],
    ["bad asset digest", (responses: typeof recorded) => {
      responses[releaseUrl].assets.find((asset: { name: string }) => asset.name === "rung.exe").digest = `sha256:${"a".repeat(64)}`;
    }, "checksum mismatch for rung.exe"],
    ["bad manifest digest", (responses: typeof recorded) => {
      responses[sumsUrl] += "\n";
    }, "checksum mismatch for SHA256SUMS.txt"],
  ])("exits 1 for a %s on GitHub", async (_name, change, error) => {
    const responses = structuredClone(recorded);
    change(responses);
    const { code, lines } = await check(responses);
    expect(code).toBe(1);
    expect(lines).toHaveLength(5);
    expect(lines[0]).toBe(`GitHub: FAIL — ${error}`);
  });

  it("rejects invalid CLI input before making requests", () => {
    const path = fileURLToPath(new URL("../../tools/release/verify-published.mjs", import.meta.url));
    const result = spawnSync(process.execPath, [path, "0.3.7/extra"], { encoding: "utf8" });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Usage:");
  });
});
