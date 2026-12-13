# rung for VS Code

Edit Siemens SCL in VS Code, run PLC unit tests offline, and review changes in Git. rung can mirror a TIA Portal project as files and keep them in sync.

## Open a folder of SCL files

Open a folder you trust and open a `.scl` file to see diagnostics as you type. Choose **Create test** above a function block, set the expected outputs in the generated YAML file, then run it from VS Code’s **Testing** view. The [conveyor example](https://github.com/sa1ntsinner/rung/tree/main/examples/conveyor) has a block and tests you can try.

Editing and tests work on Windows, Linux and macOS with just VS Code and this extension. They need no TIA Portal, PLC, PLCSIM or administrator rights.

## Mirror a TIA Portal project

On Windows with your own licensed TIA Portal V18–V21 and Openness, run **rung: Open TIA Project…**, choose **TIA Portal on this PC**, and select your project. rung pulls the project files and watches for changes. Turn on **Writes to TIA Portal** in the PLC view when you’re ready to send your edits back. See [Setup](#setup) for Openness permissions.

## What you get

See the [capability map](https://github.com/sa1ntsinner/rung/blob/main/docs/capabilities.md) for supported workflows and limits, including HMI.

- **Language support** for `.scl`, `.db`, `.udt`, `.awl` and `.s7dcl`: highlighting, completion, hover, go to definition, references, rename (blocks and data types through TIA Portal), outline, and diagnostics from the parser and from TIA Portal compiles.
- **rung sidebar** (the ladder-rung icon in the activity bar):
  - *Project*: the mirrored objects from `.rung/state.json`, by PLC, kind and TIA folder (or by block type). Conflicts, local or TIA changes and read-only objects are marked. Click to open; right-click to compile, test, open in TIA Portal or resolve a conflict.
  - *PLC*: whether `rung watch` runs (start/stop), each PLC with its online state and connection, and Go online, Go offline, Compile PLC, Compile hardware, Connect…, Interfaces…, Download….
- **Status bar**: watching / idle / conflicts, and online PLCs. Click it for all rung actions.
- **CodeLens** above block headers offers Declarations and, for functions and function blocks, Create test or Test. Mirrored blocks also offer Compile and Open in TIA Portal.
- **Testing view**: the YAML tests (`tests/**/*.test.yaml`) and their cases, run on rung's offline simulator. A failed expectation shows on its step's line, expected and actual side by side.
- **Find a Behavioural Change**: after you edit a block, rung searches input sequences on which the old and the new version answer differently and shows the shortest one: as a sentence, as a timeline and with the line that wrote each value. Save it as a test with one click. See [discovery](https://github.com/sa1ntsinner/rung/blob/main/docs/discovery.md).
- **Live Values** in the rung sidebar: the values you pin (PLC tags, DB members), read twice a second while the view is open.
  - Each value shows its age and a short history line. Integers show in decimal, hex or binary.
  - A flight recorder keeps the last ten minutes, with your bookmarks, for a CSV or a unit test.
  - For a test, pin an FB's inputs and outputs through its instance DB. The test sets the inputs as they changed on the machine and expects the outputs as they settled.
- **Show Values in Code** (the eye in the editor title, `Alt+Q V`; **Hide Values in Code** turns it off): the values of the open block at the end of each line, read twice a second from the PLC (S7CommPlus, or its Web API) or from `rung simulate`, read-only.
- **Modify Current PLC Value…**, **RUN PLC…** and **STOP PLC…**, each with a preview of the PLC and the value and your confirmation, once you allow writes for that PLC in `rung.toml`.
- **Problems** from `rung compile`, with file and line.
- **Debug Test** in the Testing view: breakpoints in SCL, step back, the block's variables, and **Why?** on any value (the statement that wrote it, its operands then, the branch that ran). **Run with Coverage**, **Record Expectations**.
- **Changes** and **Activity** views: what a sync would do before it runs, and what the watch did (sends, compiles, refusals), with conflicts in VS Code's merge editor.
- **Format Document** as TIA Portal writes SCL, TIA Portal's type rules while typing, semantic highlighting and the call hierarchy.

## Going online

You do not have to set up a connection first. *Go online* runs `rung online`, which finds the PLC on the network by the addresses in the TIA project and saves the connection as `[plc.<name>]` in `rung.toml`. When rung cannot decide on its own:

- **Several interfaces reach the PLC** (or only a device under another address answers): a list shows what answered; the one you choose is saved with `rung connect --use …`. A different address needs the choice described below before going online.
- **Nothing answers**: a dialog shows rung's explanation (the PLC's addresses, the PG/PC interfaces searched, what to check), with *Retry*, *Choose manually* (every PG/PC interface TIA Portal offers on this PC, from `rung interfaces`) and *Show details*.

*Connect…* (`Alt+Q C`, or click the connection in the PLC view) looks again and lets you change the connection at any time. A download does the same before its confirmation dialog, so the dialog always names the connection it uses.

With several PLCs, the PLC picker remembers your last choice in this workspace and lists it first. Every PLC stays available.

If the PLC answers at another address, V19/V20 offer **Use … in the Project**: this edits `plc/<PLC>/hardware/network.yaml`, and sync takes it to TIA Portal with writes on. V21 also offers **Go Online at …**, which saves the online address in `rung.toml` and leaves the project unchanged.

For a protected PLC, VS Code asks for a password, and a user too when its user management requires one. It keeps them in its secret storage per project, host and PLC. An untrusted TLS certificate is refused unless you accept it in the modal for that connection. That decision is never remembered. [Going online](../../docs/online.md) gives the CLI commands and the S7-PLCSIM differences.

## Setup

For local sync, your Windows account needs to be in the **Siemens TIA Openness** group. The **Environment** view checks Openness and bridge registration. See the [quickstart](https://github.com/sa1ntsinner/rung/blob/main/docs/quickstart.md#1-install-and-check) for the setup steps.

Nothing else to install: the extension brings rung and runs it with VS Code's Node.js. It keeps that copy in its own storage folder, where it stays across updates. To use rung in a terminal too, run **rung: Put rung on PATH** (or click it in the Environment view); that asks first.

A `rung` on PATH is used instead only when it is newer than the one the extension brings; the rung output says so when that happens. To use a particular one, point the extension at it:

```json
"rung.command": ["node", "C:/path/to/rung/packages/cli/dist/index.js"]
```

No `rung.toml` yet? Run **rung: Open TIA Project…** from the command palette or the Project view. Choose **TIA Portal on this PC** and a `.ap18`, `.ap19`, `.ap20` or `.ap21` file. rung checks TIA Portal and Openness, runs `rung init --project <file>`, pulls the files and starts watch. It uses the open folder, or asks you to choose a mirror folder.

For a remote Windows PC, choose **TIA Portal on another PC (ssh)…** and enter the SSH destination and the Windows project path there. The PC needs key-based SSH login, rung on PATH and `rung setup openness` run there once. The mirror stays local. The last host is remembered; `rung.remote.host` supplies a default. See [remote setup](../../docs/remote.md).

Open a trusted folder with `rung.toml`: `rung watch` starts on its own. `rung.watch.autoStart` is on by default; set it to `false` to start by hand. The status bar says **starting TIA Portal** during startup. rung writes nothing into the project until you click *Writes to TIA Portal* in the PLC view (`rung writes on`); until then TIA Portal's changes come into the files and your edits stay in them.

## Background TIA Portal

A keeper holds the project in a TIA Portal without window. Every command and editor of that project reuses it. It closes after 10 minutes with no clients attached, unless the project has unsaved changes. `RUNG_KEEPER_IDLE_S` sets a different limit in seconds on the TIA Portal PC before the keeper starts. The keeper never saves the project itself.

**Open in TIA Portal** moves the project into a window and shows the object. Unsaved changes give a **Save and Open** choice. Closing the window lets the next command or watch pass open the background TIA Portal again. Over SSH, a window needs an interactive desktop on the Windows PC.

```sh
rung session                  # inspect the existing session; starts no TIA Portal
rung session --release        # stop watch and close rung's background project
rung session --release --save # save unsaved changes before closing
```

The actions list also has **Release the Project**. It offers **Save and Release** for unsaved changes. Release refuses a TIA Portal window or a session held by another program.

## Keys

`Alt+Q`, then a letter:

| Key | Action | Key | Action |
| --- | --- | --- | --- |
| `S` | sync | `O` | go online |
| `Shift+S` | preview sync | `F` | go offline |
| `W` | start / stop watch | `C` | connect (choose the connection) |
| `B` | compile this file | `I` | interfaces |
| `Shift+B` | compile PLC | `M` | compare with the PLC |
| `H` | compile hardware | `D` | download (asks first) |
| `T` | test this block | `E` | open in TIA Portal |
| `Shift+T` | test all | `P` | pull |
| `A` | declarations | `R` | rename in TIA Portal |
| `U` | who writes this | `V` | show / hide values in code |
| `Q` | list of rung actions | | |

## Downloads

A download changes a running machine, so it is never started by CodeLens, on save, or without a dialog:

1. Without a connection in `rung.toml`, the PLC is looked for first (see *Going online*).
2. A warning dialog names the PLC, what is downloaded (software, hardware, all blocks), the connection, and which TIA questions will be answered "yes".
3. You type the PLC name (setting `rung.download.confirmation`, user settings only).
4. `rung download --yes …` runs in its own terminal, where you see every question TIA Portal asks and rung's answer.
5. If TIA cancels because it wants to, say, stop the CPU, the extension asks whether to retry allowing exactly that, with the same typed confirmation.

`rung.download.allow` is empty by default; keep it that way unless you know why.

## Settings

All under `rung.*`; the Settings editor describes each one:

- the command that starts rung, and auto-start of watch;
- terminal reuse and output verbosity;
- CodeLens, compile on save and the status bar;
- Project view grouping and read-only objects;
- online state refresh interval (only while watch runs);
- the remote Windows PC for **Open TIA Project…** (`rung.remote.host`);
- downloads: confirmation, the options list, hardware, all blocks, start after, allow.

## Other PLC platforms

See the docs for [CODESYS project sync](https://github.com/sa1ntsinner/rung/blob/main/docs/codesys.md) and [editing and testing TwinCAT 3 and plain IEC Structured Text](https://github.com/sa1ntsinner/rung/blob/main/docs/editors/README.md#twincat-3-and-plain-iec-61131-3-st).

## Help and licence

Ask in [Discussions](https://github.com/sa1ntsinner/rung/discussions), use **rung: Report a Problem…**, or write to rungprojectplc@gmail.com. The report holds the versions and this PC’s checks, without your project’s code, names or addresses, and you see it before you share it.

The extension is MIT licensed. The bundled rung core is BUSL-1.1, free for individuals, education, non-commercial open source and organizations with up to three people using it. See [Licence and terms](https://github.com/sa1ntsinner/rung/blob/main/docs/pricing.md).

## Development

Building and testing the extension: see [DEVELOPMENT.md](https://github.com/sa1ntsinner/rung/blob/main/editors/vscode/DEVELOPMENT.md).

The extension is MIT licensed; the rung CLI it starts has its own license.
