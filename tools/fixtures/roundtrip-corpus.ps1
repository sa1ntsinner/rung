# SPDX-License-Identifier: MIT
<#
.SYNOPSIS
  Checks native V20 exports before and after rung sync on generated offline projects.
.DESCRIPTION
  Run in 64-bit Windows PowerShell 5.1 after building the CLI and V20 bridge.
  The corpus contains one subfolder per project, each with a UTF-8 case.json:
    {"sources":["Type.udt","Data.db","Logic.scl","Interlock.xml"],
     "edit":{"block":"Logic","before":"#Value := 12345;","after":"#Value := 12346;",
             "oldLiteral":"12345","newLiteral":"12346"},
     "tags":[{"name":"Ready","type":"Bool","address":"%M0.0","comment":"Ready to start"}]}
  List sources in dependency order. XML inputs are SimaticML blocks. The body edit
  must change one integer literal. With "form":"s7dcl" in edit, the edited block is a LAD or FBD
  block from an XML source that rung mirrors as SIMATIC SD, and before/after are SD text. With "copy":"Name", the
  pulled file of the edit block (which must declare its number) is copied to Name before the edit: rung sync --preview
  and rung sync must refuse it as NUMBER_TAKEN and TIA Portal must stay unchanged. The script creates one CPU per case and
  retains projects, workspaces, exports and logs under the Windows temp directory.
  The native comparison covers flat program blocks, system instance DBs, user types,
  tag tables and watch tables. Hardware, force tables and project-level artifacts
  are outside this source corpus.
  ValidateOnly checks case metadata and the byte comparison without starting Portal.
  Otherwise pass -LockPath: the script creates that file while TIA Portal runs and fails if it exists.
#>
[CmdletBinding(DefaultParameterSetName = 'Corpus')]
param(
    [Parameter(Mandatory, ParameterSetName = 'Corpus')][string]$Corpus,
    [string]$OpennessDir = 'C:/Program Files/Siemens/Automation/Portal V20/PublicAPI/V20',
    [Parameter(ParameterSetName = 'Corpus')][string]$TaskName = 'roundtrip-corpus',
    [Parameter(ParameterSetName = 'Corpus')][switch]$ValidateOnly,
    [Parameter(ParameterSetName = 'Corpus')][string]$LockPath,
    [Parameter(Mandatory, ParameterSetName = 'Snapshot')][int]$PortalId,
    [Parameter(Mandatory, ParameterSetName = 'Snapshot')][string]$ProjectPath,
    [Parameter(Mandatory, ParameterSetName = 'Snapshot')][string]$SnapshotDir,
    [Parameter(Mandatory, ParameterSetName = 'Snapshot')][string]$SnapshotBlock
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$bridge = Join-Path $root 'bridge/src/Rung.Bridge.V20/bin/Release/net48/rung-bridge-v20.exe'
$utf8 = New-Object Text.UTF8Encoding($false, $true)

function Replace-One([string]$Text, [string]$Before, [string]$After) {
    $start = $Text.IndexOf($Before, [StringComparison]::Ordinal)
    if ($start -lt 0 -or $Text.IndexOf($Before, $start + $Before.Length, [StringComparison]::Ordinal) -ge 0) {
        throw "Expected one occurrence of '$Before'."
    }
    return $Text.Remove($start, $Before.Length).Insert($start, $After)
}

function Get-EditForm($Edit) { if ($Edit.form) { $Edit.form } else { 'scl' } }

function Test-XmlEdit([string]$Before, [string]$After, $Edit) {
    $pattern = '(<ConstantValue\b[^>]*>)' + [regex]::Escape($Edit.oldLiteral) + '(</ConstantValue>)'
    foreach ($match in [regex]::Matches($Before, $pattern)) {
        $offset = $match.Index + $match.Groups[1].Length
        $expected = $Before.Remove($offset, $Edit.oldLiteral.Length).Insert($offset, $Edit.newLiteral)
        if ([string]::Equals($expected, $After, [StringComparison]::Ordinal)) { return $true }
    }
    return $false
}

function Assert-Snapshots($Before, $After, [string]$EditedKey = '', $Edit = $null) {
    $problems = @(foreach ($key in $Before.Keys) {
        if (!$After.Contains($key)) { "missing $key"; continue }
        if ($key -ceq $EditedKey) {
            # Strict UTF-8 decoding preserves BOM and line endings.
            if (!(Test-XmlEdit ($utf8.GetString([IO.File]::ReadAllBytes($Before[$key]))) ($utf8.GetString([IO.File]::ReadAllBytes($After[$key]))) $Edit)) {
                "unexpected bytes in $key"
            }
        } elseif ((Get-FileHash -LiteralPath $Before[$key]).Hash -cne (Get-FileHash -LiteralPath $After[$key]).Hash) {
            "changed $key"
        }
    })
    $problems += @(foreach ($key in $After.Keys) { if (!$Before.Contains($key)) { "added $key" } })
    if ($EditedKey -and !$Before.Contains($EditedKey)) { $problems += "missing edit target $EditedKey" }
    if ($problems.Count) { throw ($problems -join ', ') }
}

function Format-CompileMessages($Messages) {
    foreach ($message in $Messages) {
        if ($message.Description) { "$($message.State) $($message.Path): $($message.Description)" }
        Format-CompileMessages $message.Messages
    }
}

function Assert-DoctorReport([string]$Json) {
    $report = ConvertFrom-Json -InputObject $Json
    $tested = @($report | Where-Object { !$_.skipped })
    if (!$tested.Count) { throw 'Doctor round-tripped no objects.' }
    if ($tested | Where-Object { !$_.pass1Equal -or $_.error }) {
        throw 'Doctor did not reach a first-pass fixed point. See doctor-report.json.'
    }
    return "pass ($($tested.Count) tested, $($report.Count - $tested.Count) skipped)"
}

function Read-Cases([string]$Corpus) {
    $corpusDir = (Get-Item -LiteralPath $Corpus).FullName
    foreach ($folder in Get-ChildItem -LiteralPath $corpusDir -Directory | Sort-Object Name) {
        $manifest = Join-Path $folder.FullName 'case.json'
        if (!(Test-Path -LiteralPath $manifest -PathType Leaf)) { continue }
        $case = Get-Content -LiteralPath $manifest -Encoding UTF8 -Raw | ConvertFrom-Json
        if (!$case.sources -or $case.edit.block -cnotmatch '^[\p{L}_][\p{L}\p{Nd}_]*$' -or
            $case.edit.block -match '^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$' -or
            $case.edit.oldLiteral -cnotmatch '^\d+$' -or $case.edit.newLiteral -cnotmatch '^\d+$' -or
            $case.edit.oldLiteral -eq $case.edit.newLiteral -or
            ($case.edit.form -and $case.edit.form -cnotin @('scl', 's7dcl')) -or
            ($case.copy -and ($case.copy -cnotmatch '^[\p{L}_][\p{L}\p{Nd}_]*$' -or $case.copy -eq $case.edit.block)) -or
            !$case.edit.before -or !$case.edit.after -or
            (Replace-One $case.edit.before $case.edit.oldLiteral $case.edit.newLiteral) -cne $case.edit.after) {
            throw "Invalid source list or body edit in $manifest"
        }
        foreach ($source in $case.sources) {
            if ($source -match '[/\\:]' -or $source -notmatch '\.(scl|db|udt|xml)$' -or
                !(Test-Path -LiteralPath (Join-Path $folder.FullName $source) -PathType Leaf)) {
                throw "Invalid source '$source' in $manifest"
            }
        }
        [pscustomobject]@{ Folder = $folder; Spec = $case }
    }
}

function Test-Cases($Cases) {
    $diagnostic = [pscustomobject]@{ Messages = @([pscustomobject]@{ State = 'Error'; Path = 'FB'; Description = 'Invalid operand' }) }
    if ((Format-CompileMessages $diagnostic) -cne 'Error FB: Invalid operand') { throw 'Compiler message formatting failed its self-check.' }
    if ((Assert-DoctorReport '[{"pass1Equal":true},{"skipped":"read-only"}]') -cne 'pass (1 tested, 1 skipped)') {
        throw 'Doctor report counting failed its self-check.'
    }
    foreach ($case in $cases) {
        $edit = $case.Spec.edit
        if ((Get-EditForm $edit) -eq 's7dcl') {
            $name = '<Name>' + [Security.SecurityElement]::Escape($edit.block) + '</Name>'
            $target = @($case.Spec.sources | Where-Object { $_ -like '*.xml' } | ForEach-Object {
                [IO.File]::ReadAllText((Join-Path $case.Folder.FullName $_), $utf8)
            } | Where-Object { $_.Contains($name) -and $_ -match '<ProgrammingLanguage>(LAD|FBD)</ProgrammingLanguage>' })
            if ($target.Count -ne 1) { throw "Expected one LAD or FBD SimaticML file declaring $($edit.block) in $($case.Folder.Name)." }
        } else {
            $scl = @($case.Spec.sources | Where-Object { $_ -like '*.scl' } | ForEach-Object {
                [IO.File]::ReadAllText((Join-Path $case.Folder.FullName $_), $utf8)
            })
            $header = '(?im)^\s*(?:FUNCTION(?:_BLOCK)?|ORGANIZATION_BLOCK)\s+"?' + [regex]::Escape($edit.block) + '"?(?=\s|:)'
            $target = @($scl | Where-Object { $_ -match $header })
            if ($target.Count -ne 1) { throw "Expected one SCL file declaring $($edit.block) in $($case.Folder.Name)." }
            $null = Replace-One $target[0] $edit.before $edit.after
        }
        $fragment = "<ConstantValue UId=`"2`">$($edit.oldLiteral)</ConstantValue>"
        $expected = "<ConstantValue UId=`"2`">$($edit.newLiteral)</ConstantValue>"
        if (!(Test-XmlEdit "$fragment$fragment" "$fragment$expected" $edit) -or
            (Test-XmlEdit "$fragment$fragment" "$expected$expected" $edit) -or
            (Test-XmlEdit $fragment "$expected<!-- comment changed -->" $edit) -or
            (Test-XmlEdit "<!-- comment -->$fragment" "<!-- com$([char]0x00ad)ment -->$expected" $edit)) {
            throw 'Native edit comparison failed its self-check.'
        }
        $sample = Join-Path $case.Folder.FullName $case.Spec.sources[0]
        Assert-Snapshots ([ordered]@{ original = $sample }) ([ordered]@{ original = $sample })
        $difference = $null
        try { Assert-Snapshots ([ordered]@{ original = $sample }) ([ordered]@{ added = $sample }) }
        catch { $difference = $_.Exception.Message }
        if ($difference -cne 'missing original, added added') { throw 'Inventory comparison failed its self-check.' }
        Write-Output "$($case.Folder.Name): $($case.Spec.sources.Count) sources"
    }
    Write-Output "Validated $($cases.Count) corpus manifests. Portal was not started."
}

function Check-Registration([string]$Path) {
    $file = Get-Item -LiteralPath $Path
    $key = "HKLM:/SOFTWARE/Siemens/Automation/Openness/20.0/Whitelist/$($file.Name)/Entry"
    $entry = Get-ItemProperty -LiteralPath $key -ErrorAction SilentlyContinue
    $stamp = $file.LastWriteTimeUtc.ToString('yyyy/MM/dd HH:mm:ss.fff', [Globalization.CultureInfo]::InvariantCulture)
    $hash = [Convert]::ToBase64String([byte[]]([regex]::Matches((Get-FileHash -LiteralPath $Path).Hash, '..') |
        ForEach-Object { [Convert]::ToByte($_.Value, 16) }))
    if (!$entry -or ($entry.Path -ne $file.FullName -and $entry.Path -ne $file.DirectoryName) -or
        $entry.FileHash -cne $hash -or $entry.DateModified -cne $stamp) {
        "Stale or missing V20 Openness registration for $Path"
    }
}

function Get-EngineeringService($Object, [type]$Type) {
    $method = [Siemens.Engineering.IEngineeringServiceProvider].GetMethod('GetService').MakeGenericMethod($Type)
    return $method.Invoke($Object, $null)
}

function Get-PlcSoftware($Device) {
    $plc = $Device.DeviceItems | ForEach-Object {
        (Get-EngineeringService $_ ([Siemens.Engineering.HW.Features.SoftwareContainer])).Software
    } | Where-Object { $_ -is [Siemens.Engineering.SW.PlcSoftware] } | Select-Object -First 1
    if (!$plc) { throw 'No PLC software on the device.' }
    return $plc
}

function Import-Sources($Plc, $Case, [string]$RunDir) {
    if ($Case.Spec.tags) {
        $table = $Plc.TagTableGroup.TagTables.Create('Corpus tags')
        foreach ($spec in $Case.Spec.tags) {
            $tag = $table.Tags.Create($spec.name, $spec.type, $spec.address)
            if ($spec.comment) { $tag.Comment.Items[0].Text = $spec.comment }
        }
    }
    foreach ($source in $Case.Spec.sources) {
        $file = New-Object IO.FileInfo((Join-Path $Case.Folder.FullName $source))
        if ($file.Extension -eq '.xml') {
            $null = $Plc.BlockGroup.Blocks.Import($file, [Siemens.Engineering.ImportOptions]::Override)
        } else {
            $staged = Join-Path $RunDir ("import" + $file.Extension)
            $text = [IO.File]::ReadAllText($file.FullName, $utf8) -replace "`r?`n", "`r`n"
            [IO.File]::WriteAllText($staged, $text, (New-Object Text.UTF8Encoding($true)))
            $external = $Plc.ExternalSourceGroup.ExternalSources.CreateFromFile('corpus', $staged)
            try { $null = $external.GenerateBlocksFromSource([Siemens.Engineering.SW.ExternalSources.GenerateBlockOption]::None) }
            finally { $external.Delete() }
        }
    }
}

function Save-Snapshot($Plc, [string]$Dir, [string]$EditedBlock) {
    $null = New-Item -ItemType Directory -Path $Dir
    $files = [Collections.Specialized.OrderedDictionary]::new([StringComparer]::Ordinal)
    foreach ($collection in @(
        @{ Kind = 'blocks'; Items = $Plc.BlockGroup.Blocks },
        @{ Kind = 'blocks/system'; Items = @(foreach ($group in $Plc.BlockGroup.SystemBlockGroups) {
            $group.Blocks | Where-Object { $_ -is [Siemens.Engineering.SW.Blocks.InstanceDB] }
        }) },
        @{ Kind = 'types'; Items = $Plc.TypeGroup.Types },
        @{ Kind = 'tags'; Items = $Plc.TagTableGroup.TagTables },
        @{ Kind = 'watch'; Items = $Plc.WatchAndForceTableGroup.WatchTables }
    )) {
        foreach ($object in $collection.Items) {
            $key = "$($collection.Kind)/$($object.Name)"
            $file = New-Object IO.FileInfo((Join-Path $Dir "$($files.Count).xml"))
            $object.Export($file, [Siemens.Engineering.ExportOptions]::None, [Siemens.Engineering.DocumentInfoOptions]::None)
            $files.Add($key, $file.FullName)
        }
    }
    $block = $Plc.BlockGroup.Blocks.Find($EditedBlock)
    if (!$block) { throw "Missing block $EditedBlock." }
    if ([string]$block.ProgrammingLanguage -ceq 'SCL') {
        $source = New-Object IO.FileInfo((Join-Path $Dir 'edited.scl'))
        $Plc.ExternalSourceGroup.GenerateSource([Siemens.Engineering.SW.ExternalSources.IGenerateSource[]]@($block), $source,
            [Siemens.Engineering.SW.ExternalSources.GenerateOptions]::None)
    } else {
        $sd = $block.ExportAsDocuments((New-Object IO.DirectoryInfo($Dir)), 'edited')
        if ("$($sd.State)" -cne 'Success') { throw "SIMATIC SD export of $EditedBlock failed." }
    }
    $files | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $Dir 'index.json') -Encoding UTF8
    return $files
}

function Save-HostedSnapshot([int]$PortalId, [string]$ProjectPath, [string]$Dir, [string]$EditedBlock) {
    $process = [Siemens.Engineering.TiaPortal]::GetProcesses() | Where-Object { $_.Id -eq $PortalId }
    if (!$process -or $process.ProjectPath.FullName -ne $ProjectPath) { throw 'The fixture host no longer has the corpus project open.' }
    $portal = $process.Attach()
    try {
        $project = $portal.Projects | Select-Object -First 1
        return Save-Snapshot (Get-PlcSoftware ($project.Devices.Find('PLC_1'))) $Dir $EditedBlock
    } finally { $portal.Dispose() }
}

function Invoke-Snapshot([int]$PortalId, [string]$ProjectPath, [string]$Dir, [string]$EditedBlock) {
    & $powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $PSCommandPath -OpennessDir $OpennessDir `
        -PortalId $PortalId -ProjectPath $ProjectPath -SnapshotDir $Dir -SnapshotBlock $EditedBlock
    if ($LASTEXITCODE) { throw "Native snapshot exited $LASTEXITCODE at $Dir." }
    $index = Get-Content -LiteralPath (Join-Path $Dir 'index.json') -Raw | ConvertFrom-Json
    $files = [Collections.Specialized.OrderedDictionary]::new([StringComparer]::Ordinal)
    foreach ($property in $index.PSObject.Properties) { $files.Add($property.Name, $property.Value) }
    return $files
}

function Invoke-Rung([string]$Workspace, [string]$Label, [string[]]$Arguments, [int[]]$Allowed = @(0)) {
    # Watch the real client requests, including attempted writes that the bridge refuses.
    $runner = @'
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const [root, cwd, label, bridge, ...args] = process.argv.slice(2);
const load = (file) => import(pathToFileURL(join(root, file)).href);
const { BridgeClient } = await load("packages/bridge-client/dist/index.js");
const { main } = await load("packages/cli/dist/main.js");
const requests = [];
const request = BridgeClient.prototype.request;
BridgeClient.prototype.request = function (method, params, timeout) {
  const count = this.sentMethods.length;
  const pending = request.call(this, method, params, timeout);
  if (this.sentMethods.length > count) {
    const { address, addresses, device, dir } = params;
    requests.push({ method, address, addresses, device, dir });
  }
  return pending;
};
let stdout = "", stderr = "";
try {
  process.exitCode = await main(args, {
    cwd,
    env: { ...process.env, RUNG_BRIDGE: bridge, RUNG_BRIDGE_ARGS: '["--transient"]' },
    stdout: (text) => { stdout += text; },
    stderr: (text) => { stderr += text; },
  });
} finally {
  writeFileSync(join(cwd, label + ".stdout"), stdout);
  writeFileSync(join(cwd, label + ".stderr"), stderr);
  writeFileSync(join(cwd, label + ".requests.json"), JSON.stringify(requests, null, 2));
}
'@
    $runner | & node --input-type=module - $root $Workspace $Label $bridge @Arguments
    if ($LASTEXITCODE -notin $Allowed) { throw "rung $Label exited $LASTEXITCODE. See $Workspace/$Label.stderr and $Label.stdout." }
    return @(Get-Content -LiteralPath (Join-Path $Workspace "$Label.requests.json") -Raw | ConvertFrom-Json)
}

function Sync-Writes($Requests) {
    $Requests | Where-Object method -NotIn @(
        'bridge.hello', 'project.info', 'objects.list', 'objects.export', 'objects.identify', 'objects.receipts'
    )
}

function Assert-EditRequests($Requests, [string]$Address, [string]$BackupDir) {
    $imports = @($Requests | Where-Object method -CEQ 'objects.import')
    if ($imports.Count -ne 1 -or $imports[0].address -cne $Address) {
        throw "Expected exactly one import for $Address."
    }
    foreach ($request in $Requests) {
        if ($request.method -ceq 'objects.import') { continue }
        if ($request.method -ceq 'project.archive' -and $request.dir -ceq $BackupDir) { continue }
        if ($request.method -ceq 'plc.compile' -and $request.device -ceq 'PLC_1' -and $request.addresses.Count) { continue }
        throw "Unexpected edit RPC $($request.method)."
    }
}

$snapshot = $PSCmdlet.ParameterSetName -eq 'Snapshot'
if (!$snapshot) {
    $cases = @(Read-Cases $Corpus)
    if (!$cases.Count) { throw "No case.json files in subfolders of $Corpus" }
    if ($ValidateOnly) { Test-Cases $cases; return }
    if (!$LockPath) { throw 'Pass -LockPath: a file that marks TIA Portal on this PC as in use, created and removed by this script.' }
}
if ($PSVersionTable.PSEdition -ne 'Desktop' -or ![Environment]::Is64BitProcess) {
    throw 'Run this script with 64-bit Windows PowerShell 5.1.'
}
if ($snapshot) {
    try { Add-Type -Path (Join-Path $OpennessDir 'Siemens.Engineering.dll') }
    catch [System.Reflection.ReflectionTypeLoadException] { $null = [Siemens.Engineering.TiaPortal] }
    $null = Save-HostedSnapshot $PortalId $ProjectPath $SnapshotDir $SnapshotBlock
    return
}

$issues = @(
    Check-Registration (Get-Process -Id $PID).Path
    Check-Registration $bridge
)
if ($issues.Count) {
    $cases | ForEach-Object { [pscustomobject]@{ Project = $_.Folder.Name; Pull = 'blocked'; NoOp = '-'; Copy = '-'; Edit = '-'; Doctor = '-' } } |
        Format-Table -AutoSize
    throw ($issues -join [Environment]::NewLine)
}
if (!(Test-Path -LiteralPath (Join-Path $root 'packages/cli/dist/main.js') -PathType Leaf)) { throw 'Build the CLI first.' }
try { Add-Type -Path (Join-Path $OpennessDir 'Siemens.Engineering.dll') }
catch [System.Reflection.ReflectionTypeLoadException] {
    # V20 reports optional engineering types that are unavailable in PowerShell.
    $null = [Siemens.Engineering.TiaPortal]
}
$LockPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($LockPath)
$lock = [IO.File]::Open($LockPath, 'CreateNew', 'Write', 'Read')
$powershell = (Get-Process -Id $PID).Path
$hostScript = Join-Path $PSScriptRoot 'Start-FixtureHost.ps1'
$started = $false
$rows = @()
try {
    $owner = [Text.Encoding]::UTF8.GetBytes("$TaskName PID=$PID")
    $lock.Write($owner, 0, $owner.Length)
    $lock.Flush()
    if (Get-Process -Name 'Siemens.Automation.Portal', '*PLCSIM*' -ErrorAction SilentlyContinue) {
        throw 'TIA Portal or PLCSIM is already running.'
    }
    # TIA limits archive paths to 143 characters even when the corpus lives in a deep directory.
    $run = (New-Item -ItemType Directory -Path (Join-Path $env:TEMP ('rt-' + [guid]::NewGuid().ToString('N').Substring(0, 8)))).FullName
    Write-Host "Evidence: $run"
    $env:RUNG_RECEIPTS_DIR = Join-Path $run 'receipts'
    $env:RUNG_KEEPER_DIR = Join-Path $run 'keepers'

    foreach ($case in $cases) {
        $row = [pscustomobject]@{ Project = $case.Folder.Name; Pull = '-'; NoOp = '-'; Copy = '-'; Edit = '-'; Doctor = '-' }
        $rows += $row
        $dir = (New-Item -ItemType Directory -Path (Join-Path $run $case.Folder.Name)).FullName
        $workspace = (New-Item -ItemType Directory -Path (Join-Path $dir 'workspace')).FullName
        $stage = 'Pull'
        $tia = $null
        $tiaProcess = $null
        $fixtureHost = $null
        try {
            $started = $true
            $tia = New-Object Siemens.Engineering.TiaPortal([Siemens.Engineering.TiaPortalMode]::WithoutUserInterface)
            $tiaProcess = Get-Process -Id $tia.GetCurrentProcess().Id
            $project = $tia.Projects.Create((New-Object IO.DirectoryInfo($dir)), 'Project')
            [IO.File]::WriteAllText((Join-Path $dir 'Project/.rung-fixture'), 'rung-fixture-v1')
            $cpu = $tia.HardwareCatalog.Find('6ES7 516-3AN02-0AB0') | Where-Object TypeIdentifier -Like 'OrderNumber:6ES7 516-3AN02-0AB0/*' |
                Sort-Object { [version](($_.TypeIdentifier -split '/V')[-1]) } | Select-Object -Last 1
            if (!$cpu) { throw 'V20 catalog has no CPU 1516-3 PN/DP.' }
            $device = $project.Devices.CreateWithItem($cpu.TypeIdentifier, 'PLC_1', 'PLC_1')
            $plc = Get-PlcSoftware $device
            Import-Sources $plc $case $dir
            $compile = (Get-EngineeringService $plc ([Siemens.Engineering.Compiler.ICompilable])).Compile()
            Format-CompileMessages $compile.Messages | Set-Content -LiteralPath (Join-Path $dir 'compile.txt') -Encoding UTF8
            if ($compile.ErrorCount) { throw "Initial software compile reported $($compile.ErrorCount) errors." }
            $project.Save()
            $project.Close()
            $tia.Dispose()
            $tia = $null
            if (!$tiaProcess.WaitForExit(60000)) { throw "TIA Portal PID $($tiaProcess.Id) did not exit after provisioning." }

            # Use a fresh fixture copy and let each snapshot client exit before rung writes through Openness.
            $fixtureDir = (New-Item -ItemType Directory -Path (Join-Path $env:TEMP ('rt-' + [guid]::NewGuid().ToString('N').Substring(0, 8)))).FullName
            Copy-Item -LiteralPath (Join-Path $dir 'Project') -Destination $fixtureDir -Recurse
            $projectPath = Join-Path $fixtureDir 'Project/Project.ap20'
            $ready = Join-Path $fixtureDir 'Project/.rung-host.ready'
            $fixtureHost = Start-Process $powershell -ArgumentList "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$hostScript`" -FixtureDir `"$fixtureDir`" -Name Project -OpennessDir `"$OpennessDir`"" `
                -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $dir 'host.out') -RedirectStandardError (Join-Path $dir 'host.err')
            for ($i = 0; $i -lt 180 -and !(Test-Path -LiteralPath $ready) -and !$fixtureHost.HasExited; $i++) {
                Start-Sleep -Seconds 1
            }
            if (!(Test-Path -LiteralPath $ready)) { throw "Fixture host failed. See $dir/host.err." }
            $tiaProcess = Get-Process -Id ([int](Get-Content -LiteralPath $ready))
            $edit = $case.Spec.edit
            $before = Invoke-Snapshot $tiaProcess.Id $projectPath (Join-Path $dir 'before') $edit.block
            $null = Invoke-Rung $workspace init @('init', '--project', $projectPath, '--writes')
            $backups = (New-Item -ItemType Directory -Path (Join-Path $dir 'backups')).FullName
            $config = Join-Path $workspace 'rung.toml'
            $backupSetting = 'backup = "daily"'
            $backupDirSetting = $backups | ConvertTo-Json -Compress
            $configText = Replace-One ([IO.File]::ReadAllText($config)) $backupSetting "$backupSetting`nbackupDir = $backupDirSetting"
            [IO.File]::WriteAllText($config, $configText, $utf8)
            $null = Invoke-Rung $workspace pull @('pull')
            $row.Pull = "pass ($($before.Count))"

            $stage = 'NoOp'
            $writes = @(Sync-Writes (Invoke-Rung $workspace no-op @('sync', '--json')))
            $afterNoOp = Invoke-Snapshot $tiaProcess.Id $projectPath (Join-Path $dir 'after-no-op') $edit.block
            Assert-Snapshots $before $afterNoOp
            if ($writes.Count) { throw "No-op sync sent $($writes.method -join ', ')." }
            $row.NoOp = 'pass'

            $form = Get-EditForm $edit
            if ($case.Spec.copy) {
                # a copied file that declares the block's number: TIA Portal would take it (seen live on V20), rung must not send it
                $stage = 'Copy'
                $copies = @(foreach ($file in Get-ChildItem -LiteralPath (Join-Path $workspace 'plc/PLC_1/blocks') -Filter "$($edit.block).*") {
                    $target = Join-Path $file.DirectoryName ($case.Spec.copy + $file.Name.Substring($edit.block.Length))
                    [IO.File]::WriteAllText($target, [IO.File]::ReadAllText($file.FullName).Replace("`"$($edit.block)`"", "`"$($case.Spec.copy)`"").Replace("<Name>$($edit.block)</Name>", "<Name>$($case.Spec.copy)</Name>"), $utf8)
                    $target
                })
                if ([IO.File]::ReadAllText((Join-Path $workspace "plc/PLC_1/blocks/$($case.Spec.copy).$form")) -notmatch 'S7_BlockNumber|<Number>') {
                    throw "The pulled $form of $($edit.block) declares no block number to copy."
                }
                $null = Invoke-Rung $workspace copy-preview @('sync', '--preview')
                $preview = [IO.File]::ReadAllText((Join-Path $workspace 'copy-preview.stdout'))
                if ($preview -notmatch "NUMBER_TAKEN" -or $preview -notmatch "is $($edit.block) in TIA Portal") { throw "rung sync --preview did not name the taken number. See $workspace/copy-preview.stdout." }
                $writes = @(Sync-Writes (Invoke-Rung $workspace copy @('sync', '--json') @(0, 2)) | Where-Object method -CNE 'project.archive')
                if ($writes.Count) { throw "The sync sent $($writes.method -join ', ') for a copy with a taken number." }
                $refusal = (Get-Content -LiteralPath (Join-Path $workspace 'copy.stdout') -Raw | ConvertFrom-Json).diagnostics | Where-Object code -CEQ 'NUMBER_TAKEN'
                if (!$refusal) { throw "rung sync did not report NUMBER_TAKEN. See $workspace/copy.stdout." }
                Assert-Snapshots $before (Invoke-Snapshot $tiaProcess.Id $projectPath (Join-Path $dir 'after-copy') $edit.block)
                $copies | ForEach-Object { Remove-Item -LiteralPath $_ }
                $row.Copy = 'pass'
            }

            $stage = 'Edit'
            $source = Join-Path $workspace "plc/PLC_1/blocks/$($edit.block).$form"
            $address = "plc:PLC_1/blocks/$($edit.block)"
            [IO.File]::WriteAllText($source, (Replace-One ([IO.File]::ReadAllText($source)) $edit.before $edit.after), $utf8)
            $writes = @(Sync-Writes (Invoke-Rung $workspace edit @('sync', '--json')))
            $afterEdit = Invoke-Snapshot $tiaProcess.Id $projectPath (Join-Path $dir 'after-edit') $edit.block
            # named first: a changed block number is the one change of a block's XML outside the edit to call out
            $numberBefore = [regex]::Match([IO.File]::ReadAllText($before["blocks/$($edit.block)"]), '<Number>(\d+)</Number>').Groups[1].Value
            $numberAfter = [regex]::Match([IO.File]::ReadAllText($afterEdit["blocks/$($edit.block)"]), '<Number>(\d+)</Number>').Groups[1].Value
            if ($numberBefore -cne $numberAfter) { throw "The edit changed the number of $($edit.block) from $numberBefore to $numberAfter." }
            Assert-Snapshots $before $afterEdit "blocks/$($edit.block)" $edit
            $beforeScl = $utf8.GetString([IO.File]::ReadAllBytes((Join-Path $dir "before/edited.$form")))
            $afterScl = $utf8.GetString([IO.File]::ReadAllBytes((Join-Path $dir "after-edit/edited.$form")))
            $expectedScl = Replace-One $beforeScl $edit.before $edit.after
            if (![string]::Equals($expectedScl, $afterScl, [StringComparison]::Ordinal)) {
                throw "Native $form export changed outside the selected edit."
            }
            Assert-EditRequests $writes $address $backups
            $row.Edit = 'pass'

            $stage = 'Doctor'
            $null = Invoke-Rung $workspace doctor @('doctor', '--fixture')
            $doctor = Assert-DoctorReport (Get-Content -LiteralPath (Join-Path $workspace '.rung/doctor-report.json') -Raw)
            $afterDoctor = Invoke-Snapshot $tiaProcess.Id $projectPath (Join-Path $dir 'after-doctor') $edit.block
            Assert-Snapshots $afterEdit $afterDoctor
            $row.Doctor = $doctor
        } catch {
            $row.$stage = 'fail'
            Write-Warning "$($case.Folder.Name) / ${stage}: $($_.Exception.Message)"
            $_ | Out-String | Set-Content -LiteralPath (Join-Path $dir 'failure.txt') -Encoding UTF8
        } finally {
            if ($fixtureHost) {
                & $hostScript -FixtureDir $fixtureDir -Name Project -Stop
                if (!$fixtureHost.WaitForExit(60000)) { throw "Fixture host PID $($fixtureHost.Id) did not exit." }
            }
            if ($tia) { $tia.Dispose() }
            if ($tiaProcess -and !$tiaProcess.WaitForExit(60000)) { throw "TIA Portal PID $($tiaProcess.Id) did not exit." }
            if (Get-Process -Name 'Siemens.Automation.Portal' -ErrorAction SilentlyContinue) { throw 'TIA Portal is still running.' }
            $started = $false
        }
    }
} finally {
    $lock.Dispose()
    if (!$started) { Remove-Item -LiteralPath $LockPath }
    $rows | Format-Table -AutoSize
}
if ($rows | Where-Object { $_.Doctor -notlike 'pass*' }) { exit 1 }
