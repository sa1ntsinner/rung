// SPDX-License-Identifier: MIT
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const json = file => JSON.parse(readFileSync(file, "utf8"));

export function bundledPackages(root, metafile) {
  const packages = new Map();
  for (const { inputs } of Object.values(metafile.outputs)) {
    for (const [file, { bytesInOutput }] of Object.entries(inputs)) {
      if (!bytesInOutput) continue;
      const path = file.replaceAll("\\", "/");
      const modules = path.lastIndexOf("node_modules/");
      const match = /^node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(path.slice(modules));
      if (!match || match[1].startsWith("@rung/")) continue;
      const dir = resolve(root, path.slice(0, modules + match[0].length - 1));
      if (!packages.has(dir)) packages.set(dir, json(join(dir, "package.json")));
    }
  }
  return packages;
}

export function writeReleaseSbom(root, out, stage, version, tiaVersions, includeVsix) {
  const components = new Map();
  const add = (ecosystem, name, version, license) => {
    const purl = `pkg:${ecosystem}/${name.split("/").map(encodeURIComponent).join("/")}@${encodeURIComponent(version)}`;
    components.set(purl, {
      type: "library", name, version, purl,
      ...(license && { licenses: [{ expression: license }] }),
    });
  };
  const npmBundle = (dir, file) => {
    for (const pkg of bundledPackages(dir, json(file)).values()) {
      add("npm", pkg.name, pkg.version, pkg.license);
    }
  };
  npmBundle(root, join(out, "rung.meta.json"));
  if (includeVsix) {
    const editor = join(root, "editors", "vscode");
    npmBundle(editor, join(editor, "out/extension.meta.json"));
    npmBundle(editor, join(editor, "out/webview/bundle.meta.json"));
    const codicons = json(join(editor, "node_modules/@vscode/codicons/package.json"));
    add("npm", codicons.name, codicons.version, codicons.license);
  }

  for (const tia of tiaVersions) {
    const assets = json(join(root, "bridge/src", `Rung.Bridge.${tia}`, "obj/project.assets.json"));
    for (const [id, entry] of Object.entries(assets.targets["net48/win-x64"] ?? assets.targets.net48)) {
      const files = Object.keys({ ...entry.runtime, ...entry.native, ...entry.runtimeTargets });
      if (entry.type === "package" && files.some(file => existsSync(join(stage, "bridge", basename(file))))) {
        add("nuget", ...id.split("/"));
      }
    }
  }
  // The self-contained host embeds its runtime assets. Its build manifest also lists those absent from publish/.
  const deps = json(join(root, "bridge/src/Rung.Online/bin/Release/net10.0/win-x64/rung-online.deps.json"));
  for (const [id, entry] of Object.entries(deps.targets[deps.runtimeTarget.name])) {
    const { type } = deps.libraries[id];
    if ((type === "package" || type === "runtimepack") && (entry.runtime || entry.native)) {
      const [name, version] = id.replace(/^runtimepack\./, "").split("/");
      const license = {
        "BouncyCastle.Cryptography": "MIT",
        "zlib.net-mutliplatform": "BSD-3-Clause",
      }[name] ?? (name.startsWith("Microsoft.") ? "MIT" : undefined);
      add("nuget", name, version, license);
    }
  }
  const { upstream, driverSha256 } = json(join(stage, "source/S7CommPlusDriver/MANIFEST.json"));
  const driver = {
    type: "library", name: "S7CommPlusDriver", version: upstream,
    description: "Vendored fork at the upstream revision, with rung changes.",
    licenses: [{ expression: "LGPL-3.0-or-later" }],
    hashes: [{ alg: "SHA-256", content: driverSha256 }],
  };
  const file = join(out, `rung-${version}.cdx.json`);
  const bom = {
    $schema: "http://cyclonedx.org/schema/bom-1.6.schema.json",
    bomFormat: "CycloneDX", specVersion: "1.6", version: 1,
    metadata: { component: { type: "application", name: "rung", version } },
    components: [...Array.from(components.keys()).sort().map(key => components.get(key)), driver],
  };
  writeFileSync(file, JSON.stringify(bom, null, 2) + "\n");
  return file;
}
