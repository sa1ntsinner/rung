# Alarm texts, technology objects and the safety signature

These commands work like [hardware](hardware.md) and [libraries](libraries.md): export a file, edit it, preview the change, then apply it with the revisions from the preview. Name the PLC with `--device`. They change the offline project in TIA Portal V19, V20 and V21 and never download. Apply needs `rung writes on` and `sync.import = "auto"`.

In VS Code: **rung: Project Assets: Preview, Export and Safety** and **rung: Project Assets: Review and Apply**. A file that changed after the preview is refused.

## Alarm text lists

```powershell
rung alarms --device PLC_1 --export alarms.xlsx --json
```

Edit the workbook, then run:

```powershell
rung alarms --device PLC_1 --file alarms.xlsx --preview --json
$revision = Read-Host 'Reviewed project revision'
$artifactRevision = Read-Host 'Reviewed workbook SHA-256'
rung alarms --device PLC_1 --file alarms.xlsx --apply --expected-revision $revision --expected-artifact-revision $artifactRevision --json
```

The workbook is TIA Portal's own text list export, with the `TextList` and `TextListEntry` sheets. Keep its columns and IDs. You can:

- change the texts and comments in the project's active languages;
- add rows: new text lists (range `Decimal`) and new entries of a list. The preview marks them `added`. A PLC without text lists can start from a workbook exported from another project.

You cannot delete lists or entries, change a range or turn on a language. Workbooks with formulas, external links or rich text are refused before anything is imported. rung keeps the import only when TIA Portal reports it fully successful and the texts in the project are exactly the ones in the file.

## Technology objects

```powershell
rung technology --device PLC_1 --name PID_Tank --export pid.xml --json
```

Edit the XML, then run:

```powershell
rung technology --device PLC_1 --name PID_Tank --file pid.xml --preview --json
$revision = Read-Host 'Reviewed project revision'
$artifactRevision = Read-Host 'Reviewed XML SHA-256'
rung technology --device PLC_1 --name PID_Tank --file pid.xml --apply --expected-revision $revision --expected-artifact-revision $artifactRevision --json
rung compile --plc PLC_1
```

Export a compiled technology object, change the `StartValue` of the parameters you want (`Config.InputUpperLimit`, `Config.InvertControl`, nested members by their path) and leave the rest of the XML as it is. The preview lists each change. A parameter changes only when TIA Portal lets you write it and the value fits its type (Bool, integers, Real/LReal, String). Removing a start value, creating and deleting objects are refused. This has been tried on PID_Compact.

After the import TIA Portal marks the object inconsistent until it is compiled, and it cannot compile inside the import's transaction, so compile it yourself afterwards. These commands need a project with one PLC.

## Safety signature

```sh
rung safety --device PLC_1 --json
```

Reads the safety program's signature and system version from the offline project, when TIA Portal offers them. When it does not, the result says `unavailable`; it never reports an empty signature as valid. rung does not edit the safety program, compare signatures with the PLC or download safety.
