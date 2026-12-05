// SPDX-License-Identifier: MIT
// Builds rung.exe (Node single executable application) from dist/release/rung.cjs.
import { execFileSync } from "node:child_process";
import { copyFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const out = join(root, "dist", "release");
const exe = join(out, process.platform === "win32" ? "rung.exe" : "rung");
// paths relative to dist/release: the blob keeps main's path as given, and it must not name the builder's folder
writeFileSync(join(out, "sea-config.json"), JSON.stringify({ main: "rung.cjs", output: "sea-prep.blob", disableExperimentalSEAWarning: true, useCodeCache: false }));
execFileSync(process.execPath, ["--experimental-sea-config", "sea-config.json"], { cwd: out, stdio: "inherit" });
copyFileSync(process.execPath, exe);
const postject = join(root, "node_modules", "postject", "dist", "cli.js");
execFileSync(process.execPath, [postject, exe, "NODE_SEA_BLOB", join(out, "sea-prep.blob"), "--sentinel-fuse", "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2", "--overwrite"], { stdio: "inherit" });
console.log(`built ${exe} (not code-signed; the release publishes its checksum)`);
