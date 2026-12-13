// SPDX-License-Identifier: MIT
// Builds the Windows release archive: rung.exe + bridge + editor packages + licences.
//   node tools/release/package.mjs [--skip-build]
// Output: dist/release/ contains the Windows archive, npm tarball, CycloneDX SBOM and SHA256SUMS.txt. The programs are not code-signed: the checksums
// on the release page are how a download is checked. Publishing is a manual step.
import { execFileSync, execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { stageOnline, auditOnlineRelease } from "./online.mjs";
import { installedTiaVersions, stageBridges } from "./bridges.mjs";
import { stagePlugin } from "./plugin.mjs";
import { packageVsix, walk } from "./vsix.mjs";
import { writeReleaseSbom } from "./sbom.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const out = join(root, "dist", "release");
const version = JSON.parse(readFileSync(join(root, "packages", "cli", "package.json"), "utf8")).version;
const stage = join(out, `rung-${version}-win-x64`);
const run = (cmd, cwd = root) => execSync(cmd, { cwd, stdio: "inherit" });
// V20 remains required; also build/package adapters for other installed Openness APIs.
const tiaVersions = installedTiaVersions(process.env.ProgramFiles ?? "C:\\Program Files");

if (!process.argv.includes("--skip-build")) {
  run("pnpm build");
  run(`"${process.execPath}" tools/release/bundle.mjs`);
  run(`"${process.execPath}" tools/release/sea.mjs`);
  for (const version of tiaVersions) run(`dotnet build bridge/src/Rung.Bridge.${version} -c Release`);
  run("dotnet publish bridge/src/Rung.Online -c Release -r win-x64 --self-contained true");
}

await rm(stage, { recursive: true, force: true });
mkdirSync(join(stage, "bridge"), { recursive: true });
cpSync(join(out, "rung.exe"), join(stage, "rung.exe"));
// the same CLI for any OS with Node.js 22+: CI runners on Linux run the language server checks and rung test with it
cpSync(join(out, "rung.cjs"), join(stage, "rung.cjs"));
stageBridges(root, stage, tiaVersions);
stageOnline(root, stage, join(root, "bridge", "src", "Rung.Online", "bin", "Release", "net10.0", "win-x64", "publish"));
// the CODESYS bridge is a script that runs inside CODESYS (rung codesys-bridge starts it)
mkdirSync(join(stage, "bridge", "codesys"), { recursive: true });
cpSync(join(root, "bridge", "codesys", "rung_bridge_codesys.py"), join(stage, "bridge", "codesys", "rung_bridge_codesys.py"));
cpSync(join(root, "agents", "AGENTS.template.md"), join(stage, "AGENTS.template.md"));
// rung setup openness uses it to register the bridge in the Openness whitelist
cpSync(join(root, "tools", "openness", "Register-OpennessWhitelist.ps1"), join(stage, "tools", "Register-OpennessWhitelist.ps1"));
cpSync(join(root, "LICENSE"), join(stage, "LICENSE.txt"));
cpSync(join(root, "LICENSES"), join(stage, "LICENSES"), { recursive: true });
cpSync(join(out, "THIRD_PARTY_NOTICES.txt"), join(stage, "THIRD_PARTY_NOTICES.txt"));
writeFileSync(
  join(stage, "THIRD_PARTY_NOTICES.txt"),
  readFileSync(join(stage, "THIRD_PARTY_NOTICES.txt"), "utf8") +
    "\nThe bridge folder contains Microsoft .NET libraries (System.Text.Json and dependencies, MIT licence, https://github.com/dotnet/runtime).\n" +
    "rung.exe embeds the Node.js runtime (MIT licence, https://github.com/nodejs/node/blob/main/LICENSE).\n" +
    "Siemens TIA Portal Openness libraries are NOT included; rung uses the ones installed with TIA Portal.\n",
);
writeFileSync(join(stage, "THIRD_PARTY_NOTICES.txt"), readFileSync(join(stage, "THIRD_PARTY_NOTICES.txt"), "utf8") +
  "\nS7CommPlusDriver (upstream 5c84e77, modified): LGPL-3.0-or-later. Corresponding source and replacement/debugging permission: source/S7CommPlusDriver/REPLACEMENT.md. GNU LGPL and GPL texts: LICENSES/.\n" +
  "BouncyCastle.Cryptography 2.7.0: MIT, LICENSES/BouncyCastle-MIT.txt.\n" +
  "zlib.net-mutliplatform 1.1.0: BSD-3-Clause, Copyright 2006-2007 ComponentAce, 2022-2025 Sjofn LLC, LICENSES/zlib.net-BSD-3-Clause.txt.\n" +
  "Microsoft .NET 10 runtime and Microsoft.Extensions.*: MIT; runtime source https://github.com/dotnet/runtime; dependency source https://github.com/dotnet/dotnet.\n");
stagePlugin(root, stage, version);
writeFileSync(
  join(stage, "README.txt"),
  `rung ${version}: PLC code in your editor, with TIA Portal or CODESYS kept in step\n\n1. Put this folder somewhere permanent and add it to PATH.\n2. Run rung check: it lists what is installed and what is missing (for TIA Portal: your Windows user in the group "Siemens TIA Openness").\n3. In an empty folder: rung init --project <your project>, rung pull, rung watch.\n4. Editors and agents: rung setup (asks first; rung setup --dry-run shows what it would change).\n\nrung.cjs is the same CLI for any OS with Node.js 22 or newer (node rung.cjs test on a Linux CI runner).\n\nLicence: see LICENSE.txt (core BUSL-1.1, free for individuals, education, non-commercial open source and organizations of up to three people; editor, grammar and file format MIT).\n`,
);

// Audit: no Siemens binaries may ever be redistributed.
const siemens = walk(stage).filter((f) => /siemens.*\.(dll|exe|so|dylib)$/i.test(relative(stage, f)));
if (siemens.length) throw new Error(`Siemens files in the release: ${siemens.join(", ")}`);
auditOnlineRelease(stage);

const vsix = await packageVsix(root, stage, version, !process.argv.includes("--skip-build"));
const pluginRuntime = join("agents", "claude-plugin", "bin", "runtime");
if (existsSync(vsix)) {
  cpSync(vsix, join(stage, "editors", "rung-scl.vsix"));
  cpSync(vsix, join(out, "rung-scl.vsix"));
}

// npm: @rung-plc/cli is the same folder without rung.exe and the editor packages, for Linux and macOS (the language
// server, rung test, the bridge over ssh) and for CI. npm links bin entries straight to the file there, so it needs a #!.
const npmStage = join(out, "npm");
await rm(npmStage, { recursive: true, force: true });
cpSync(stage, npmStage, { recursive: true, filter: (src) => !["rung.exe", "editors", "README.txt", pluginRuntime].includes(relative(stage, src)) });
writeFileSync(join(npmStage, "rung.cjs"), "#!/usr/bin/env node\n" + readFileSync(join(stage, "rung.cjs"), "utf8"));
writeFileSync(
  join(npmStage, "package.json"),
  JSON.stringify(
    {
      name: "@rung-plc/cli",
      version,
      description: "Check and test Siemens SCL offline from the command line and sync project files with TIA Portal.",
      license: "SEE LICENSE IN LICENSE.txt",
      homepage: "https://sa1ntsinner.github.io/rung/",
      repository: { type: "git", url: "git+https://github.com/sa1ntsinner/rung.git" },
      bugs: "https://github.com/sa1ntsinner/rung/issues",
      bin: { rung: "rung.cjs" },
      engines: { node: ">=22" },
      keywords: ["plc", "tia-portal", "siemens", "simatic", "scl", "s7-1500", "codesys", "structured-text", "iec-61131-3", "language-server", "mcp"],
    },
    null,
    2,
  ) + "\n",
);
writeFileSync(
  join(npmStage, "README.md"),
  `# rung

Check Siemens SCL, run PLC unit tests offline, and mirror TIA Portal projects as files you can review in Git. The CLI needs Node.js 22 or later.

## Check and test SCL files

From a folder of \`.scl\` files, run the checker and the folder’s YAML tests.

\`\`\`sh
npx -y @rung-plc/cli lint
npx -y @rung-plc/cli test
\`\`\`

These commands work on Windows, Linux and macOS without TIA Portal, a PLC or PLCSIM. Try them in the [conveyor example](https://github.com/sa1ntsinner/rung/tree/main/examples/conveyor).

## Mirror a TIA Portal project

Use Windows with your own licensed TIA Portal V18–V21 and Openness. Run \`npx -y @rung-plc/cli check\` to check your setup, then follow the [command-line quickstart](https://github.com/sa1ntsinner/rung/blob/main/docs/quickstart.md#3-mirror-a-project) to pull the project files into a folder.

## More workflows

- [Language server and editor setup](https://github.com/sa1ntsinner/rung/blob/main/docs/editors/README.md) for VS Code, Zed and Neovim.
- [Sync through a Windows PC over SSH](https://github.com/sa1ntsinner/rung/blob/main/docs/remote.md).
- [CODESYS](https://github.com/sa1ntsinner/rung/blob/main/docs/codesys.md), [TwinCAT](https://github.com/sa1ntsinner/rung/blob/main/docs/editors/README.md#twincat-3-and-plain-iec-61131-3-st), and [coding agents](https://github.com/sa1ntsinner/rung/tree/main/docs/agents).

Licence: the core is BUSL-1.1, free for individuals, education, non-commercial open source and organizations of up to three people. See LICENSE.txt. Not affiliated with Siemens AG.
`,
);
const [{ filename: packed }] = JSON.parse(execSync(`npm pack --json --pack-destination "${out}"`, { cwd: npmStage, encoding: "utf8" }));
const tarball = join(out, packed);

const zip = join(out, `rung-${version}-win-x64.zip`);
await rm(zip, { force: true });
// Windows ships bsdtar (zip-capable); GNU tar from Git is not.
const tar = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
execFileSync(tar, ["-a", "-c", "-f", zip, "-C", out, `rung-${version}-win-x64`], { stdio: "inherit" });
const sbom = writeReleaseSbom(root, out, stage, version, tiaVersions, existsSync(vsix));
// what the release page lists, in the format of sha256sum (Get-FileHash on Windows shows the same hex)
const sums = [zip, join(out, "rung.cjs"), join(out, "rung.exe"), join(stage, "editors", "rung-scl.vsix"), tarball, sbom]
  .filter((f) => existsSync(f))
  .map((f) => `${createHash("sha256").update(readFileSync(f)).digest("hex")}  ${f.split(/[\\/]/).pop()}`);
writeFileSync(join(out, "SHA256SUMS.txt"), sums.join("\n") + "\n");
console.log(`release: ${relative(root, zip)} (${(statSync(zip).size / 1024 / 1024).toFixed(1)} MiB), ${walk(stage).length} files, Siemens audit clean; ${relative(root, sbom)} and SHA256SUMS.txt`);
