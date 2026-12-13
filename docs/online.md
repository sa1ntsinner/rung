# Going online

rung has two ways to the PLC:

- **Through TIA Portal Openness**, as TIA Portal itself goes online: `rung online`, `rung compare`, `rung download`, `rung upload`, `rung backup --from-plc`. This needs TIA Portal V18, V19, V20 or V21 with Openness on the Windows PC that runs the bridge, your PC or [another one over ssh](remote.md). rung uses the TIA Portal that has the project open, or starts one without a window.
- **Directly over S7CommPlus or the PLC's Web API** for live values, watch tables, CPU state, alarms, trace, and changing a value or RUN/STOP: `rung live`, the editors' monitoring, and the agents' read tools. This needs no TIA Portal ([below](#live-values-without-tia-portal)).

## Read-only lock

Set `RUNG_READ_ONLY=1` before you start rung, or `read_only = true` under `[plc.PLC_1]` or `[live.plc.PLC_1]` in `rung.toml`. The lock wins over everything else: workspace permissions, `allow_writes`, command flags, editor settings and agent modes. A refused change reports `PLC_READ_ONLY` and exits with code 2.

Under the lock rung does not download, change values, start or stop the CPU, or import anything into TIA Portal. Pull and export still work; `rung watch` only exports and VS Code does not start it on its own. Live reads need a pinned certificate (S7CommPlus) or verified HTTPS (Web API). FB monitoring does not take program-status samples unless you ask with `rung live watch --native-capture`.

Allowed under the lock: `rung init --from-plc` into a project that does not exist yet (rung may upload into it and compile it, nothing else), `rung backup --from-plc`, restore, upgrade and retrieve. `rung upload` into an existing project is refused. A command started with the lock does not reuse a background TIA Portal started without it.

## Find the PLC

Run these in an interactive terminal in the folder with `rung.toml`.
Replace `Ethernet` with the
PG/PC interface named by `rung interfaces`.

```sh
rung connect --pick --use "Ethernet" # choose the connection and save it in rung.toml
rung connect --json --use "Ethernet" # scan and list choices without saving
rung online                         # go online with the saved connection
rung online --state                 # show the online state
rung online --off                   # go offline
```

With several PLCs, add `--plc PLC_1`. rung searches only the interface you
choose. Without `--use`, the interactive command asks which one to search,
and `--json` lists interfaces without scanning. The saved connection appears
under `[plc.<name>]` in `rung.toml`.

When the address is on another interface of the CPU (X2 rather than X1), set `target_interface` under `[plc.PLC_1]`. `rung interfaces` lists the CPU's interfaces and their addresses, and a failed go-online names the interface it tried.

In VS Code, **Go online** finds a connection when it needs one, and **Connect…** lets you choose again. If nothing answers, the dialog offers **Retry**, **Choose manually** and **Show details**.

## A PLC at another address

Check the device name and address before you pick it. A familiar address can belong to another machine.

V19 and V20 go online only at the address in the project, so change the project:

```sh
rung connect --plc PLC_1 --address 192.168.1.1
rung writes on
rung sync
rung online --plc PLC_1
```

`connect --address` edits `plc/PLC_1/hardware/network.yaml` (pull first if it is not mirrored yet), and sync takes it to TIA Portal. The running PLC's address does not change. In VS Code: **Use … in the Project**.

V21 can go online at another address and leave the project as it is:

```sh
rung connect --plc PLC_1 --use "Ethernet"        # save the PG/PC interface without scanning
rung connect --plc PLC_1 --address 192.168.1.1   # save the online address in rung.toml
rung online --plc PLC_1
```

VS Code offers **Go Online at …**. To change the project's address on V21 instead, add `--project-address`.

## Passwords

The CLI takes the PLC's password from `RUNG_PLC_PASSWORD`, and for a PLC with user management the user from `RUNG_PLC_USER`. In PowerShell:

```powershell
$env:RUNG_PLC_PASSWORD = '<PLC password>'
$env:RUNG_PLC_USER = '<PLC user>'   # only with user management
rung online --plc PLC_1
Remove-Item Env:RUNG_PLC_PASSWORD, Env:RUNG_PLC_USER -ErrorAction SilentlyContinue
```

`rung compare`, `rung download` and `rung live` use the same credentials. The first terminal command that uses the password asks you to approve the PLC's exact IPv4 address and remembers approval in your user settings. For JSON commands, CI, MCP and the language server, put approved addresses in `RUNG_PLC_HOSTS`, separated by commas or spaces. For TIA over SSH, include the SSH destination as it appears in `bridge.host` as well.

Password-protected TIA online, compare and download require an explicit online address, supported by the V21 bridge. For connections at the project address through V18–V20, enter the password in TIA Portal. S7CommPlus live commands use the address in `[live.plc.<device>]`.

VS Code asks before sending the password to a PLC address for the first time and remembers the approval. It keeps passwords you enter in secret storage for that project and PLC address. For the Web API, use `RUNG_WEBAPI_PASSWORD` and `RUNG_WEBAPI_HOSTS`.

## Certificates

When TIA Portal reports a PLC certificate it does not trust, rung refuses with `TLS_UNTRUSTED` and shows the certificate. Check it, then:

```sh
rung online --plc PLC_1 --trust-certificate
```

This trusts it for this run only (`rung compare`, `rung upload` and `rung init --from-plc` take the same flag). VS Code asks in a dialog. rung never remembers the decision.

In the recorded TIA Portal tests, the PLCSIM connection used legacy
communication and did not ask for a certificate. The direct S7CommPlus TLS
test used a pinned certificate. [Online measurements](evidence.md#online-through-s7commplus-measured).

## Back up a running PLC

```powershell
$env:RUNG_READ_ONLY = '1'
$interface = Read-Host 'PG/PC interface'
$fingerprint = Read-Host 'CPU certificate SHA-256'
rung backup --from-plc 192.168.0.10 --out 'D:\backups\line1-2026-10-12' --use $interface --trust-certificate --expect-sha256 $fingerprint
```

The new folder holds what rung can read from the CPU, which it only reads: the station uploaded into a new TIA Portal project and archived (`.zap20`), TIA Portal's online compare of that project with the PLC right after the upload, the program as text, the CPU's identity, state and certificate, its active alarms, and the values of every data block. Values are read a few at a time with pauses, so the CPU's cycle does not notice. `manifest.json` lists each step and its result, `SHA256SUMS` every file. Exit 0 complete, 2 partial (what worked is kept), 1 when the upload failed.

`--trust-certificate` accepts the certificate for the TIA Portal upload and comparison. For the direct S7CommPlus connection, `--expect-sha256` requires a matching fingerprint. Without a fingerprint, `--trust-certificate` also accepts the certificate presented for that connection. Live reads are skipped when the direct connection's certificate check fails. `--no-values` leaves out the DB values. The default project version is V20. Use `--tia V21` to choose V21.

It is not a CPU image: Siemens' "backup from online device" stops the CPU, so rung does not use it. Watch and force tables, web server users and settings inside drives and gateways are not in the backup.

`rung backup verify <folder>` checks the files against `SHA256SUMS`. `rung backup diff <before> <after>` lists the program files and values that differ between two backups: take one before and one after work on a machine to see what changed.

## S7-PLCSIM

`rung download --hw` to a new PLCSIM instance first, or its CPU does not start. PLCSIM runs only blocks compiled with "Support simulation during block compilation"; a download to PLCSIM turns it on and compiles when it is off. More in [downloads](downloads.md).

## Live values without TIA Portal

`rung live` talks to the PLC itself. For S7CommPlus the PLC needs secure communication (S7-1500, firmware 2.9 or later) and rung needs its certificate pinned; it never falls back to an insecure connection. The CLI, the editors and the MCP server of one workspace share one connection per PLC.

In `rung.toml`, under the PLC's device name:

```toml
[live.plc.PLC_1]
transport = "s7commplus"
address = "192.168.250.1"
allow_writes = false
```

Pin the certificate, then read:

```powershell
rung live trust --device PLC_1          # shows the fingerprint; compare it with TIA Portal's certificate manager
rung live read '"Tank_DB".Level' --device PLC_1 --json
rung live watch '"Tank_DB".Level' --device PLC_1 --interval 250 --json
rung live watch --file plc/PLC_1/blocks/Motor.scl --instance '"Motor_DB"'
```

`rung live trust --device PLC_1 --expect-sha256 <fingerprint>` pins without a prompt, only when the certificate has exactly that fingerprint; scripts and ssh sessions use it. Set `RUNG_PLC_USER` and `RUNG_PLC_PASSWORD` when the PLC asks for them.

For the Web API instead:

```toml
[live.plc.PLC_1]
transport = "webapi"
address = "192.168.250.1"
allow_writes = false

[live.plc.PLC_1.webapi]
url = "https://192.168.250.1"
user = "<web server user>"
```

Set the web server user's password in `RUNG_WEBAPI_PASSWORD`. The same rules apply to the single-PLC `[live.webapi]` form.

On the first interactive read or watch, rung asks before sending the password to the Web API. Approval covers the scheme, host and port shown in the prompt. The terminal saves it under `rung/webapi-hosts` in your user config directory (`%APPDATA%` on Windows, `$XDG_CONFIG_HOME` or `~/.config` elsewhere). VS Code keeps its approvals in the extension's secret storage. Local simulators and other loopback endpoints need no approval.

For CI, MCP, the language server and CLI runs with `--json`, set `RUNG_WEBAPI_HOSTS` in the process environment. Use a comma-separated list such as `https://192.168.250.1,https://192.168.250.2:8443`. A bare host or host and port means HTTPS. Set this in your own shell, editor profile or CI configuration.

rung verifies HTTPS certificates by default. To accept an untrusted certificate on an approved host, set `RUNG_WEBAPI_INSECURE=1` in your environment. rung ignores `insecure = true` in `rung.toml`. Plain HTTP to a non-loopback host also requires `RUNG_WEBAPI_ALLOW_HTTP=1` and an approval for the HTTP origin. The read-only lock still requires verified HTTPS for network hosts.

The Web API reads and watches values. `rung trace record` needs S7CommPlus.

When the connection drops, rung connects again by itself and subscribes again; values show as disconnected meanwhile, never as live. Before it carries on it checks that it reached the same CPU (model, serial number, PLC name). A wrong password, an untrusted certificate or another CPU stops it until you fix that. A CLI watch without live values for 60 s exits with 1 (`--reconnect-timeout <s>`).

### In the editors

VS Code's **Show Values in Code** (the eye button), the Monitor column of the declarations table and the Live Values view use this connection. A block uses the PLC of its `plc/<PLC>/` folder; Live Values asks which PLC when there are several. Monitoring refuses unsaved blocks, and editing the block stops it, as in TIA Portal. In Zed and Neovim the values come as inlay hints from the language server ([editors](editors/README.md)).

## Watch tables

```sh
rung live watch --table plc/PLC_1/watch/Fx_Watch.xml --device PLC_1 --json
```

monitors a mirrored TIA watch table. VS Code: **Watch a TIA Table** in Live Values; Neovim: `:Rung live table <file>`. Rows keep their order, comments and display format. A modify value in the table stays a draft: loading the table never writes it. Editing the XML updates the monitoring; monitoring never saves or imports the table.

I, Q and M addresses of type Bool, Byte, Word and DWord are read. Peripheral addresses, DB byte offsets and reinterpreted types show as unsupported in their row; rung does not guess an offset. Force tables are refused.

## Change a value, RUN and STOP

Set `allow_writes = true` for that PLC, then:

```sh
rung live modify '"Tank_DB".Setpoint' 42.5 --device PLC_1
rung live run --device PLC_1
rung live stop --device PLC_1
```

Each shows the PLC (name, serial number, address), the old and the new value, and asks you to confirm. A prepared change expires after 30 seconds and is sent once, never retried: when no answer comes, the result says `unknown`. `acknowledged` means the PLC took the value; the program may overwrite it in the next cycle. In VS Code: **Modify Current PLC Value…**, **RUN PLC…** and **STOP PLC…**; Neovim opens the same confirmation in a terminal.

`rung live modify` also sets a value in this workspace's `rung simulate`, with the same confirmation and the same type checks as a test's `set:`, but without `allow_writes` or a certificate.

A person or an agent starts live changes; the person can restrict agents with an [agent mode](agents/modes.md). `RUNG_READ_ONLY` and read-only locks always win. The MCP server has no tools that change values.

## Alarms and diagnostics

```sh
rung live state --device PLC_1 --json                       # CPU mode, cycle time, memory
rung live alarms --device PLC_1 --lcid 1033 --stream --json # active alarms, then each change
rung live diag --device PLC_1                               # CPU diagnostics and the Web API's diagnostic buffer
```

Alarms keep their IDs, state, language and the CPU's time stamps. Without a Web API, `rung live diag` says the diagnostic buffer is unavailable rather than showing an empty one. VS Code shows diagnostics and alarms in the PLC view. rung does not acknowledge alarms.

## What has been tested

Reading, writing, RUN/STOP, alarms and reconnecting were tested on PLCSIM Advanced with a pinned certificate; see [evidence](evidence.md#online-through-s7commplus-measured). Reading has also run against a real S7-1500; changing values and RUN/STOP only on PLCSIM Advanced.

The Windows release ships the online host as `bridge/rung-online.exe` and the S7CommPlus driver as `S7CommPlusDriver.dll`, under its own licence (LGPL), with its source and the notices. To build or check them from a source checkout, see `tools/online/README.md` and `tools/online/REPLACEMENT.md`.
