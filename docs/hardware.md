<!-- SPDX-License-Identifier: MIT -->
# Hardware settings

`rung hardware` reads the device configuration of the project, shows what you want to change and changes it in TIA Portal. It works with TIA Portal V19, V20 and V21. It edits the offline project only: nothing goes to a PLC until you download.

Two other places hold hardware too. `rung views` writes the whole configuration as read-only YAML, and `plc/<PLC>/hardware/network.yaml` holds the IP addresses and PROFINET device names, which you edit and sync like any other file ([quickstart](quickstart.md#4-work-two-way)).

## Read the configuration

```powershell
rung hardware                              # a summary: devices, modules, positions, firmware, addresses
rung hardware --json > hardware.snapshot.json   # the full tree and its revision
```

The summary says when TIA Portal returned less than the whole tree. It does not tell you whether a configuration is valid; compile the hardware for that (`rung compile --hw`).

## Change a setting

Write a patch with the revision from the snapshot and the value you see now and the one you want:

```yaml
version: 1
expectedRevision: "<revision from the snapshot>"
changes:
  - device: PLC_1
    positions: [1]
    typeIdentifier: "<the module's TypeIdentifier from the snapshot>"
    field: Comment
    before: "<current comment>"
    after: "New comment"
```

The same patch as JSON works too. `positions` is the path of `PositionNumber`s from the station down to the module, as the snapshot shows them; an empty list is the station itself.

```powershell
rung hardware --file hardware.patch.yaml --json          # preview: what would change
rung hardware --file hardware.patch.yaml --apply --json  # change it in TIA Portal
```

What you can change:

- Any attribute the snapshot marks `ReadWrite` whose value is text, `true`/`false`, a whole number or an enumeration: `Name`, `Comment`, `ClockMemoryByte`, `CycleMaximumCycleTime`, `TransmissionRateAndDuplex` and so on. Write the value as the snapshot shows it; an enumeration by its member name (`TP100MbpsFullDuplex`).
- An IP address of an interface: name the interface's node with `node`, for example `{ device: PLC_1, positions: [1, 33024], node: X2, field: Address, before: 192.168.253.1, after: 192.168.253.2 }`. A built-in interface has no `typeIdentifier`; leave it out.

What identifies a module (`TypeIdentifier`, `PositionNumber`, `OrderNumber`, `FirmwareVersion`, `IsBuiltIn`, `Container`) cannot be changed: plug a different module instead (below). Dates, certificates and lists are refused.

Some settings bring others with them. Turning on `ClockMemoryByte` makes TIA Portal add `ClockMemoryByteAddress`; the result lists such attributes under `related`. When TIA Portal changes an unrelated setting along with yours (a fixed port speed switches `PortMonitoring` on), rung undoes the whole change and names that setting. To accept it, add it to the patch with the value it gets.

## Plug or remove a module

A version 2 patch adds or deletes one module, and nothing else:

```yaml
version: 2
expectedRevision: "<revision from the snapshot>"
module:
  action: create            # or delete, with a fresh snapshot
  device: PLC_1
  parentPositions: [0]
  parentTypeIdentifier: "OrderNumber:6ES7 590-1***0-0AA0"
  typeIdentifier: "OrderNumber:6ES7 521-1BH00-0AB0/V1.0"
  position: 2
  name: DI_Stage4
```

Preview and apply it with the same commands. Any catalogue identifier (`OrderNumber:`, `GSD:`, `System:`) works where TIA Portal says the module can be plugged. A name has 1 to 64 letters, digits or underscores. The CPU and built-in modules cannot be deleted.

## What rung checks

- Apply needs `rung writes on` and `sync.import = "auto"` in `rung.toml`.
- The revision, the type of each module and every `before` value must still match the project. If someone changed the hardware since your snapshot, take a new one.
- The change runs in a TIA Portal transaction. Afterwards rung compares the whole configuration with what you asked for; anything else that changed makes it roll back. If the rollback itself does not restore the configuration, the result says `RESTORATION FAILED`.
- After apply, `sync.save` decides whether the project is saved (`after-import`) or left open with unsaved changes (`never`). The result has `saved`; a failed save says `SAVE_FAILED`.
- A patch file is at most 1 MiB with 256 changes.

Plugging modules has been tried on a signal module of an S7-1500 rack; other stations and catalogue modules may hold surprises. Compile the hardware after any change.
