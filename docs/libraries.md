<!-- SPDX-License-Identifier: MIT -->
# Project library

`rung library` works with the types and master copies of the project library: it lists them, exports and imports a type version as TIA Portal's own library files, releases a version, updates an instance to a new version and makes master copies. Each change has a preview first and applies only with the revision from that preview.

TIA Portal versions: export, import and release of type versions need V20 or V21 (V19's Openness has no API for library files, and rung says so). Master copies work in V19, V20 and V21.

All of these change the offline project. None of them downloads.

## List and export

```powershell
rung library --json
$typeGuid = Read-Host 'Type GUID'
$versionGuid = Read-Host 'Version GUID'
rung library --type-guid $typeGuid --version-guid $versionGuid --export ./Motor-1.0.0 --json
```

The list shows each type with its versions, their GUIDs and states. Export writes one version as `type.xml` and `type.libinfo` into a new folder, byte for byte as TIA Portal produced them; an existing folder is refused.

## Import a type version

```powershell
rung library --file Type.libinfo --json                       # read the package, without TIA Portal
rung library --file Type.libinfo --preview --device PLC_1 --json
```

A package is one released version of an FB or FC in LAD or SCL, or of a PLC data type, as TIA Portal V20 or V21 exports it (`Type.libinfo` next to `Type.xml`). It may depend on up to 16 other released library versions; those must already be in the target project's library at that version, so import a data type before the blocks that use it.

The preview checks the package and the project: a type, version or block of the same name already there is a refusal. Apply needs `rung writes on` and `sync.import = "auto"`, and the two revisions from the preview. It runs in a TIA Portal transaction and keeps the result only when exactly one new type and its block appeared; otherwise it rolls back.

```powershell
$revision = Read-Host 'Reviewed project revision'
$packageRevision = Read-Host 'Reviewed package revision'
rung library --file Type.libinfo --apply --device PLC_1 --expected-revision $revision --expected-package-revision $packageRevision --json
```

TIA Portal gives the imported version a new GUID and puts it *in work*: V20 numbers it 0.0.1, V21 keeps the package's number. Release it yourself when it is ready (below). Import never updates instances.

Refused: protected blocks, blocks in a namespace, software units as a target, packages over 4 MiB, and formats other than the one above.

## Release a version

```powershell
rung compile --plc PLC_1
$typeGuid = Read-Host 'Type GUID'
$versionGuid = Read-Host 'In-work version GUID'
$author = Read-Host 'Author'
rung library --release --type-guid $typeGuid --version-guid $versionGuid --number 1.0.0 --author $author --comment "Reviewed" --preview --json
$revision = Read-Host 'Reviewed project revision'
rung library --release --type-guid $typeGuid --version-guid $versionGuid --number 1.0.0 --author $author --comment "Reviewed" --apply --expected-revision $revision --json
```

Release takes one in-work version of an LAD or SCL FB or FC with its one compiled test instance, or of a PLC data type. What it uses must be released already. Compile first: TIA Portal does not compile inside a transaction. Before it commits, rung checks that the released block is the one you tested and that nothing else in the project changed. The result names the new released version's GUID.

## Update an instance to a new version

```powershell
$typeGuid = Read-Host 'Type GUID'
$versionGuid = Read-Host 'Default version GUID'
rung library --update --device PLC_1 --type-guid $typeGuid --version-guid $versionGuid --preview --json
$revision = Read-Host 'Reviewed project revision'
rung library --update --device PLC_1 --type-guid $typeGuid --version-guid $versionGuid --apply --expected-revision $revision --json
rung compile --plc PLC_1
```

This covers the simple case: one LAD FB used once in the PLC, with one instance DB, moving to the library's default version, where the two versions hold the same code and start values (they differ only in TIA Portal's internal IDs). Anything broader (unused definitions, several instances, uses across PLCs) is refused, because TIA Portal's own update can delete unused instances or merge aliases. Do those updates in TIA Portal.

## Master copies

```powershell
rung library --master-copy "Motor template" --from Motor --device PLC_1 --preview --json
$revision = Read-Host 'Reviewed project revision'
rung library --master-copy "Motor template" --from Motor --device PLC_1 --apply --expected-revision $revision --json
```

With `--from`, a block of the PLC becomes a master copy of that name. Without it, the master copy becomes a new block in the PLC; TIA Portal names it (`Motor_1` when `Motor` is taken), and the result says which name it got. Apply needs writes on and `sync.import = "auto"`, and rolls back unless exactly that one object appeared.

To create a block from the copy, leave out `--from Motor` in both commands
and use the revision from that preview.

When a step fails, rung rolls the transaction back and checks that the library, the blocks and the hardware are as before. If they are not, the result says `RESTORATION FAILED`.
