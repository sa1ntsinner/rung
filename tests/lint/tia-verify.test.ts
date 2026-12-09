// SPDX-License-Identifier: MIT
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it.skipIf(process.platform !== "win32").each([0, 7])("runs start values without a fixture host and returns exit %i", (code) => {
  const root = mkdtempSync(join(tmpdir(), "tia-verify-"));
  const scripts = join(root, "tools", "fixtures");
  const bin = join(root, "node_modules", ".bin");
  const lock = join(root, "TIA.lock");
  for (const dir of [scripts, bin, join(root, "RungFixture"), join(root, "RungStartValues")]) {
    mkdirSync(dir, { recursive: true });
  }
  copyFileSync("tools/fixtures/tia-verify.ps1", join(scripts, "tia-verify.ps1"));
  writeFileSync(join(scripts, "Start-FixtureHost.ps1"), `param($Name, [switch]$Stop)
$folder = Join-Path $env:RUNG_FIXTURE_DIR $Name
$ready = Join-Path $folder '.rung-host.ready'
if ($Stop) { Remove-Item $ready; return }
Set-Content $ready $PID
`);
  writeFileSync(join(bin, "vitest.cmd"), [
    "@echo off",
    'if /i not "%~nx2"=="start-values.e2e.test.ts" exit /b 0',
    'if exist "%RUNG_FIXTURE_DIR%\\RungStartValues\\.rung-host.ready" exit /b 23',
    `exit /b ${code}`,
  ].join("\r\n"));
  writeFileSync(join(bin, "dotnet.cmd"), "@exit /b 0\r\n");
  // Ignore any unrelated Portal on the machine. None of the stand-ins starts TIA.
  writeFileSync(join(root, "run.ps1"), `function Get-Process { param($Name) }
& .\\tools\\fixtures\\tia-verify.ps1 -FixtureDir . -LockPath TIA.lock
exit $LASTEXITCODE
`);
  const run = spawnSync("powershell.exe", ["-NoProfile", "-Command",
    "powershell.exe -NoProfile -ExecutionPolicy Bypass -File run.ps1 | Out-String; exit $LASTEXITCODE",
  ], {
    cwd: root, encoding: "utf8", windowsHide: true, timeout: 60_000,
    env: { ...process.env, PATH: `${bin};${process.env.PATH}` },
  });
  expect(run.status, run.stdout + run.stderr).toBe(code);
  expect(run.stdout).toContain(`Start values exit ${code}`);
  expect(existsSync(join(root, "RungFixture", ".rung-host.ready"))).toBe(false);
  expect(existsSync(lock)).toBe(false);
}, 65_000);
