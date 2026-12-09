# SPDX-License-Identifier: MIT
# Runs the V20 release suites against generated RungFixture and RungStartValues projects.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$FixtureDir,
    [Parameter(Mandatory)][string]$LockPath,
    [string]$TaskName = 'tia-verify'
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$FixtureDir = (Resolve-Path -LiteralPath $FixtureDir).Path
$LockPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($LockPath)
$powershell = Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe'
$hostScript = Join-Path $PSScriptRoot 'Start-FixtureHost.ps1'
$vitest = Join-Path $root 'node_modules/.bin/vitest.cmd'

function Invoke-Suite([string]$Name, [scriptblock]$Command) {
    # Native failures must reach the summary after both fixtures have run.
    $ErrorActionPreference = 'Continue'
    $PSNativeCommandUseErrorActionPreference = $false
    & $Command
    $code = $LASTEXITCODE
    Write-Host "$Name exit $code"
    if ($code -ne 0 -and $script:result -eq 0) { $script:result = $code }
}

$result = 0
$lock = [IO.File]::Open($LockPath, 'CreateNew', 'Write', 'Read')
$checkingPortal = $false
Push-Location $root
try {
    $owner = [Text.Encoding]::UTF8.GetBytes("$TaskName PID=$PID")
    $lock.Write($owner, 0, $owner.Length)
    $lock.Flush()
    if (Get-Process -Name 'Siemens.Automation.Portal' -ErrorAction SilentlyContinue) {
        throw 'Close the existing TIA Portal before running verification.'
    }
    $env:RUNG_FIXTURE_DIR = $FixtureDir
    $env:RUNG_BRIDGE = Join-Path $root 'bridge/src/Rung.Bridge.V20/bin/Release/net48/rung-bridge-v20.exe'
    $env:RUNG_NO_WHITELIST = '1'
    $env:RUNG_E2E = '1'
    foreach ($name in 'RungFixture', 'RungStartValues') {
        $target = Join-Path $FixtureDir $name
        $env:RUNG_PROJECT = Join-Path $target "$name.ap20"
        $ready = Join-Path $target '.rung-host.ready'
        if (Test-Path -LiteralPath $ready) { throw "Fixture already has a ready marker: $ready" }
        $fixtureHost = $null
        $checkingPortal = $true
        try {
            if ($name -eq 'RungFixture') {
                $hostErrors = Join-Path $target 'fixture-host.err'
                $fixtureHost = Start-Process $powershell -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$hostScript`" -Name $name" `
                    -WorkingDirectory $root -WindowStyle Hidden -PassThru -RedirectStandardError $hostErrors
                for ($i = 0; $i -lt 180 -and !(Test-Path -LiteralPath $ready) -and !$fixtureHost.HasExited; $i++) {
                    Start-Sleep -Seconds 1
                }
                if (!(Test-Path -LiteralPath $ready)) { throw "Fixture host failed: $name. See $hostErrors" }
                Invoke-Suite 'Pull, sync and LAD merge' { & $vitest run tests/e2e/pull.e2e.test.ts tests/e2e/sync.e2e.test.ts tests/e2e/lad-merge.e2e.test.ts --reporter=verbose }
                Invoke-Suite 'V20 integration' { & dotnet test bridge/tests/Rung.Bridge.V20.IntegrationTests --no-restore --filter Category=Tia --disable-build-servers -v normal }
            } else {
                # Scratch compile releases the project first so it can reuse a single headless Portal.
                $env:RUNG_START_VALUES_PROJECT = $env:RUNG_PROJECT
                Invoke-Suite 'Start values' { & $vitest run tests/e2e/start-values.e2e.test.ts --reporter=verbose }
            }
        } finally {
            if ($fixtureHost) {
                & $hostScript -Name $name -Stop
                if (!$fixtureHost.WaitForExit(60000)) { throw "Fixture host PID $($fixtureHost.Id) did not exit." }
            }
            for ($i = 0; $i -lt 60 -and (Get-Process -Name 'Siemens.Automation.Portal' -ErrorAction SilentlyContinue); $i++) {
                Start-Sleep -Seconds 1
            }
            if (Get-Process -Name 'Siemens.Automation.Portal' -ErrorAction SilentlyContinue) { throw 'TIA Portal did not exit.' }
            $checkingPortal = $false
        }
    }
} finally {
    Pop-Location
    $lock.Dispose()
    if (!$checkingPortal) { Remove-Item -LiteralPath $LockPath }
}
exit $result
