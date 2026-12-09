# Compiling and downloading

rung compiles and downloads through TIA Portal Openness, the way TIA Portal does it: `rung compile`, `rung compare`, `rung download`. A download changes a running machine, so the rules are strict. Going online is in [Going online](online.md).

## Scratch compile

`rung compile --scratch` applies edited, mirrored program files to a disposable copy of the saved TIA project, compiles the selected PLC, and compares the explicit block and type start values TIA exports across the project. Repeat `--file <path>` to check a specific set of edits. Without those flags, rung selects edited program files already in the mirror. The MCP tool `rung_compile` accepts `scratch: true` and optional `addresses`.

Save changes in TIA Portal before running the check. The edit and compile operations run on the retrieved copy, and rung prints their diagnostics for this run. Exit 2 reports compile errors, start-value differences, or values the bridge could not inspect, such as those in a block TIA has not compiled. A know-how protected block, whose public interface is all rung can check, is listed as information and does not fail the check.

## Start values in SCL and DB files

A block or type stays SCL, DB, UDT or STL text when that text carries every nested start value TIA Portal holds: initialisers of structs, arrays, PLC data types and instructions such as `TON_TIME` (TIA Portal writes some positionally, `((), T#750MS, (), ())`), and a data block's values in its `BEGIN` section. TIA Portal V20 leaves two kinds out of its own text: the initialiser of a multi-instance of a function block (an LGF `Filter_PT1` instance, `Smooth : "Fx_Filter" := (Lag := 0.5)`) and per-element values of an array of structs. An object with those is mirrored as SimaticML XML, and `rung pull` says which values it keeps that way.

Sending text that leaves out a start value TIA Portal holds would reset it to its default, so rung refuses that import and names the values; nothing changes in TIA Portal. Write the value as an initialiser in the declaration, or take TIA Portal's version and edit that. After importing text, rung reports the member and its old and new values when it detects a nested start-value change. Positional initialisers have no member names. Check the reported values against the edit. When an edited text file meets an object that is now mirrored as XML, rung sync keeps the edit in the file, sends nothing and says how to move it: `rung restore <file>` (the edit goes to `.rung/recovery`), then `rung sync` brings the `.xml` file.

## What runs on the PLC

`rung compare` is TIA Portal's online/offline comparison. It goes online, compares the project with the PLC, goes offline and lists:

- what differs;
- what exists only in the project;
- what exists only on the PLC;

each with its workspace file. It changes nothing on the PLC. The MCP tool `rung_compare` does the same for agents.

The exit code is 0 when the PLC runs the project and 2 when it does not, so a script can check it.

Compare a project uploaded from the PLC as it came. TIA Portal compares the compiled state, so a project compiled after the upload reports every block as different. Keep an untouched copy for that check.

## Who downloads

A person or an agent starts a download. The person can restrict agents with an [agent mode](agents/modes.md). `RUNG_READ_ONLY` and read-only locks always win.

- `rung download` runs from a terminal, the VS Code button (with a confirmation) or a Zed task. It asks you to type the PLC name unless you pass `--yes`.
- Before it asks, rung compiles and uses TIA Portal’s compare to list what the download will load or remove. If nothing differs, it downloads nothing. If the compare fails, rung stops unless hardware is included, in which case it says the whole program goes. `rung download --plan --json` returns the list used by VS Code.
- The MCP server never downloads. `rung_download_request` only writes a request for a person to run.
- The language server never downloads.
- `rung watch` downloads only when `rung download` asks it to, with the PLC name that was typed (or given with `--yes`), and only while `download.enabled` is on.
- The bridge itself refuses a download unless the command that started it was `rung download`, or `rung watch` with downloads on. The bridges of `rung sync`, `rung pull`, the MCP server and the other commands cannot download.

So no other part of rung can download by mistake. Agents follow the mode the person chose, if any (below).

The CLI detects agent environment markers. Without a mode an agent downloads like the person: `--yes` replaces the typed PLC name, and TIA's questions are answered only as `--allow` says. A person can choose `manual` (refuse), `ask` (native dialog) or `auto` with selected actions in the external mode store. An agent cannot change that store or override a refusal. Confirmed VS Code actions handle inherited agent markers. `rung setup --dry-run` shows the hooks it installs. See [agent modes](agents/modes.md) for scope, expiry and confirmation.

This is defence in depth, not a sandbox. Environment markers can be absent or removed; a program running as your Windows user can ask a running owner directly or call TIA Portal Openness. Where a PLC must stay out of an agent's reach, keep `download.enabled = false` and run it under a Windows user outside the "Siemens TIA Openness" group.

## TIA's questions

Before and after a download, TIA asks questions: stop the CPU, reinitialise data blocks, overwrite system data, reset memory, abort an active test or force job, accept a changed protection level. rung answers every one with "don't", which makes TIA cancel. The result lists each question and the `--allow` name that would accept it:

```
rung download                         # cancels and tells you what TIA asked
rung download --allow stop-cpu        # accept stopping the CPU for this download
```

Answers can also live in `rung.toml` under `[download] allow = [...]`. A question rung does not know cancels the download. After a download rung starts the CPU again only if this download stopped it and `start_after` is true (the default).

What rung says about the PLC afterwards follows what it knows, read from the phase TIA asked in. The exit code tells a script the same:

| Exit | Meaning |
|---|---|
| 0 | Downloaded. |
| 1 | Nothing was downloaded: not confirmed, no connection, or an error before the transfer. |
| 2 | Compile errors (nothing downloaded), or TIA reported an error. When the transfer had already started, rung says so: the PLC may hold part of the download. |
| 3 | Nothing was downloaded: before the transfer TIA asked a question rung did not answer. |
| 4 | The download reached the PLC; afterwards TIA asked something rung did not answer (starting the CPU, for example). The CPU may be in STOP. |
| 5 | rung lost track during the download (timeout, the bridge or TIA Portal gone). How far it got is unknown: `rung online --state` and `rung compare` show what the PLC runs. |

A password-protected CPU gets its password from `RUNG_PLC_PASSWORD` after you approve its explicit online address. See [Passwords](online.md#passwords) for noninteractive use and TIA version support.

## Where to connect

`rung connect` finds the PLC like TIA Portal's *Go online*: it searches one PG/PC interface for the IP address configured in the project and saves what it found under `[plc.<device>]` in `rung.toml`.

- If no connection is saved or configured in TIA Portal, `rung online` and `rung compare` ask which interface to search. TIA Portal sends discovery traffic only on the chosen interface.
- `rung download` never does. Factory addresses such as 192.168.0.1 repeat on every network, so the machine that answers at the project's address can be another one. It downloads only over a connection saved with `rung connect`.
- `rung connect --pick --use <interface>` chooses again. `rung interfaces` lists the interfaces, and `rung interfaces --scan --use <interface>` shows what that interface reaches.

To S7-PLCSIM or PLCSIM Advanced, the first download of a new instance needs `--hw`: without its hardware configuration the CPU does not start. PLCSIM runs only blocks compiled with "Support simulation during block compilation"; `rung download` to a PLCSIM interface turns it on and compiles when it is off, and `rung init --new` turns it on in a new project. Two instances at the same address (192.168.0.1 by default) answer the same connection: keep one running per address.

While `rung watch` runs, these commands go through its bridge, so a download never races a sync.

## Uploading from a PLC

TIA Portal's *Upload device as new station* reads a running PLC, its hardware and its program, into a project. The PLC is only read.

```
rung init --from-plc 192.168.0.1 --project D:\Projects\Line3\Line3.ap20   # a new project from the PLC, then bound to this folder
rung upload --ip 192.168.0.1                                               # the PLC as a new station of the bound project
rung pull                                                                  # its program as files
```

With more than one network adapter, name the one to use with `--use` (as `rung interfaces` lists them). For a PLC that protects reading, set `RUNG_PLC_PASSWORD` and approve its upload address. TIA Portal refuses a station upload from S7-PLCSIM.
