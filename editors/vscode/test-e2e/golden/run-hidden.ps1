# SPDX-License-Identifier: MIT
# -Launcher: a script that starts -Exe with -Args, -Env and -WorkDir on a desktop nobody sees and prints its PID.
param([Parameter(Mandatory)][string]$Launcher, [string]$Runner = 'run.mjs', [int]$Minutes = 8)
$ErrorActionPreference = 'Stop'

$root = (Resolve-Path (Join-Path $PSScriptRoot '../../../..')).Path
$logDir = Join-Path $root 'dist'
New-Item -ItemType Directory -Force $logDir | Out-Null
$logFile = Join-Path $logDir "golden-$([guid]::NewGuid()).log"
$childEnv = @{
  RUNG_GOLDEN_HIDDEN = '1'
  RUNG_GOLDEN_NODE = (Get-Command node.exe -CommandType Application).Source
  RUNG_GOLDEN_RUNNER = (Join-Path $PSScriptRoot $Runner)
  RUNG_GOLDEN_LOG = $logFile
}
try {
  $childPid = & $Launcher -Exe (Join-Path $env:SystemRoot 'System32/cmd.exe') `
    -Args '/d /s /v:off /c ""%RUNG_GOLDEN_NODE%" "%RUNG_GOLDEN_RUNNER%" > "%RUNG_GOLDEN_LOG%" 2>&1"' `
    -Env $childEnv -WorkDir $root
  $child = Get-Process -Id $childPid
  # Hold the handle so ExitCode remains available after the hidden process exits.
  $null = $child.Handle
  if (!$child.WaitForExit($Minutes * 60000)) {
    & (Join-Path $env:SystemRoot 'System32/taskkill.exe') /PID $child.Id /T /F | Out-Null
    throw "The packaged VS Code check timed out after $Minutes minutes"
  }
  $code = $child.ExitCode
} finally {
  if (Test-Path -LiteralPath $logFile) {
    Get-Content -LiteralPath $logFile -Encoding UTF8
    Remove-Item -LiteralPath $logFile
  }
}
exit $code
