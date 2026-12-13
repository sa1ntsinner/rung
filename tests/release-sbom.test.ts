// SPDX-License-Identifier: BUSL-1.1
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";

it("inventories shipped npm and NuGet dependencies and the vendored driver's licence", async () => {
  const { writeReleaseSbom } = await import("../tools/release/sbom.mjs");
  const root = mkdtempSync(join(tmpdir(), "release-sbom-"));
  const out = join(root, "dist/release");
  const stage = join(out, "stage");
  const write = (file: string, value: unknown) => {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(value));
  };
  write("dist/release/rung.meta.json", { outputs: { "dist/release/rung.cjs": { inputs: {
    "node_modules/@scope/runtime/index.js": { bytesInOutput: 10 },
    "node_modules/build-only/index.js": { bytesInOutput: 0 },
  } } } });
  write("node_modules/@scope/runtime/package.json", { name: "@scope/runtime", version: "2.0.0", license: "MIT" });
  write("bridge/src/Rung.Bridge.V20/obj/project.assets.json", { targets: { net48: {
    "Runtime/2.0.0": { type: "package", runtime: { "lib/net48/Runtime.dll": {} } },
    "ReferenceAssemblies/1.0.0": { type: "package" },
  } } });
  write("dist/release/stage/bridge/Runtime.dll", null);
  write("dist/release/stage/source/S7CommPlusDriver/MANIFEST.json", { upstream: "5c84e77", driverSha256: "a".repeat(64) });
  write("bridge/src/Rung.Online/bin/Release/net10.0/win-x64/rung-online.deps.json", {
    runtimeTarget: { name: "win-x64" },
    targets: { "win-x64": {
      "BouncyCastle.Cryptography/2.7.0": { runtime: { "BouncyCastle.Cryptography.dll": {} } },
      "runtimepack.Microsoft.NETCore.App.Runtime.win-x64/10.0.15": { native: { "coreclr.dll": {} } },
    } },
    libraries: {
      "BouncyCastle.Cryptography/2.7.0": { type: "package" },
      "runtimepack.Microsoft.NETCore.App.Runtime.win-x64/10.0.15": { type: "runtimepack" },
    },
  });

  const file = writeReleaseSbom(root, out, stage, "0.3.7", ["V20"], false);
  const bom = JSON.parse(readFileSync(file, "utf8"));
  expect(file).toBe(join(out, "rung-0.3.7.cdx.json"));
  expect(bom).toMatchObject({ bomFormat: "CycloneDX", specVersion: "1.6" });
  expect(bom.components.map((component: { name: string }) => component.name).sort()).toEqual([
    "@scope/runtime", "BouncyCastle.Cryptography", "Microsoft.NETCore.App.Runtime.win-x64", "Runtime", "S7CommPlusDriver",
  ]);
  expect(bom.components).toContainEqual(expect.objectContaining({ purl: "pkg:npm/%40scope/runtime@2.0.0" }));
  expect(bom.components).toContainEqual(expect.objectContaining({ purl: "pkg:nuget/Runtime@2.0.0" }));
  expect(bom.components).toContainEqual(expect.objectContaining({
    name: "S7CommPlusDriver",
    version: "5c84e77",
    licenses: [{ expression: "LGPL-3.0-or-later" }],
    hashes: [{ alg: "SHA-256", content: "a".repeat(64) }],
  }));
});
