# Quickstart

rung turns a Siemens TIA Portal project into a folder of text files that stays in sync with TIA Portal. You work on it in VS Code, Zed or Neovim and keep it in git.

## In five minutes, in VS Code

1. In VS Code 1.101 or later, install the **rung** extension. It includes rung and the TIA Portal bridge.
2. Open an empty folder for the project files. If VS Code asks whether you trust it, choose **Yes, I trust the authors** for a folder you trust.
3. Open **Environment** in the rung sidebar. Follow the Openness instructions there. If the bridge needs registration, select its row.
4. Run **rung: Open TIA Project…**, choose **TIA Portal on this PC**, then choose your `.ap21` project or `.zap21` archive. rung pulls the files and starts watching.
5. Saves stay in the files while writes are off. When you want to send your edits to TIA Portal, click **Turn On Writes** in the notification or use **Writes to TIA Portal** in the PLC view.

The rest of this page goes through the same steps in detail, and from the command line.

## 1. Install and check

You need Windows with a licensed **TIA Portal V18, V19, V20 or V21** and its Openness option (installed with TIA Portal). rung uses your TIA Portal and its licence; it does not replace either. On Linux or macOS, use a Windows PC or VM with TIA Portal, reached over ssh ([Linux and macOS](remote.md)).

Install rung in one of these ways:

- **VS Code extension only.** It brings rung with it. **rung: Put rung on PATH** makes it a command in terminals too.
- **Release zip.** Unzip `rung-<version>-win-x64.zip` and add the folder to `PATH`. rung.exe brings its own Node.js.
- **npm**, with Node.js 22 or newer: `npm install -g @rung-plc/cli`. On Windows this is the same rung, bridge included. On Linux and macOS it gives the language server, `rung test` and the ssh bridge.

rung is not code-signed:

- To check a download, compare `Get-FileHash rung-<version>-win-x64.zip` with its line in `SHA256SUMS.txt` on the release page.
- If Windows shows "Windows protected your PC" for rung.exe, choose **More info → Run anyway**.
- To unblock all files from a downloaded zip at once, run `Get-ChildItem -Recurse | Unblock-File` in the rung folder.
- With Smart App Control on, Windows does not start unsigned programs at all.

Open **Environment** if you installed only the VS Code extension. If rung is on your PATH, run `rung check` for the same checks in the terminal:

```
PLC platforms
  ✓ TIA Portal (STEP 7)  V21
  ✓ TIA Portal Openness  V21
  · Windows group "Siemens TIA Openness"
      permission to use Openness at all
      → Ask an administrator to add your Windows account to the local group "Siemens TIA Openness", then sign out and back in.
  · rung bridge registered with Openness
      access to TIA Portal when it runs in the background
      → rung setup openness
```

Select **rung bridge registered with Openness** in Environment when the bridge needs registration. In a terminal, run `rung setup openness`. Windows may ask for administrator rights. If a rung update changes the bridge, register it again when Environment asks.

## 2. Editors and agents

To set up other editors or coding agents, run:

```
rung setup --dry-run    # shows what it would change
rung setup              # asks, then installs
```

`rung setup`:

- installs the VS Code extension;
- adds rung's MCP server to the agents it finds (Claude Code, Codex, Gemini CLI, Cursor, OpenCode, GitHub Copilot);
- copies the PLC engineering skills for them;
- for Zed and Neovim, prints the two steps to do by hand ([editors](editors/README.md)).

`--agents`, `--editors`, `--skills`, `--platforms` and `--scope project|global` narrow it down. `-y` skips the questions.

## 3. Mirror a project

### In VS Code

Run **rung: Open TIA Project…** from the command palette or the Project view, then choose **TIA Portal on this PC** and one of:

- a project file: `.ap18`, `.ap19`, `.ap20` or `.ap21`;
- an archive (`.zap21` and so on). rung retrieves it into a folder next to it first (`Line3.zap21` → `Line3\Line3.ap21`). An archive older than V18 is upgraded by V20 on the way.

rung checks TIA Portal and Openness, sets up the mirror folder and pulls the files. It uses the open folder or asks you to choose one. If VS Code opens the mirror in Restricted Mode, use **Manage Workspace Trust** and trust the mirror folder to start watch.

For another Windows PC, choose **TIA Portal on another PC (ssh)…**. Enter the SSH destination (for example `engineer@tia-pc`) and the Windows project path on that PC. That PC needs key-based SSH login, rung on PATH and `rung setup openness` run there once ([setup](remote.md)). The files stay in your local mirror folder.

Opening a trusted folder with `rung.toml` starts watch by default. To start watch by hand on subsequent opens, set `rung.watch.autoStart` to `false`. The status bar says **starting TIA Portal** while TIA Portal starts.

### From the command line

In an empty folder:

```
rung init --project "D:\TIA\Line3.ap21" # binds this folder to the project
rung pull                               # blocks, UDTs, tag tables → plc/<PLC>/...
git init
git add -A
git commit -m "baseline"
```

- Without `--project`, `rung init --tia V21` binds the project already open in TIA Portal V21. Plain `rung init` looks for V20.
- If the project is not open, rung opens it in a TIA Portal without window and keeps it open for the next command ([TIA Portal in the background](#tia-portal-in-the-background)).
- `rung init` also writes:
  - `.gitignore`: `.rung/` (machine state) and a conflict's helper files (`*.conflict`, `*.tia`);
  - `.gitattributes`: `* text=auto eol=lf`, so git for Windows does not check the files out with CRLF (a file that differs only in line endings is never sent to TIA Portal anyway), and rung's merge driver for SCL, DB, UDT and test files ([Git branches](#git-branches));
  - `AGENTS.md`, a project summary for coding agents.
- A colleague who clones the folder runs `rung pull` there, not `rung init`.
- **Open in TIA Portal** (`rung open <file>`) shows the object you are on in a TIA Portal window.
- A CODESYS project (`.project`) works through a CODESYS without window: see [CODESYS](codesys.md).

### Try it on a demo project first

From a clone of the repository:

```
powershell -ExecutionPolicy Bypass -File tools\demo\New-DemoProject.ps1
```

It makes a small conveyor project in `%USERPROFILE%\rung-demo` and a workspace next to it, pulled, with tests and a first git commit. It takes a minute or two.

### Start from nothing

In an empty workspace folder, create a new project with one CPU:

```sh
rung init --new --project D:/TIA/Line/Line.ap21 --cpu "6ES7 516-3AN02-0AB0" --device PLC_1
rung pull
```

- The syntax is `rung init --new --project <path to new project file> --cpu <order number> [--device <name>]`.
- The project must not exist yet.
- Writes start on for a new project.
- The bridge picks the newest installed firmware for that order number and sets the lab security settings TIA Portal's wizard would use. Review them in TIA Portal before commissioning.

### New files, linting, splitting

- **New object:** `rung new <fb|fc|ob|db|udt|tags> <name> [--plc <PLC>] [--folder <a/b>] [--returns <type>] [--of <FB>] [--dir <workspace>] [--json]`.
  - `--plc` when there are several PLCs.
  - `--returns` is an FC's return type (default: Void).
  - `db --of <FB>` makes an instance DB.
  - It writes only the file; `--json` prints its path and kind.
- **Lint:** `rung lint [dir] [--file f]... [--json] [--max-warnings n]` runs the language server's checks in the terminal or CI, without TIA Portal. Exit code 1 on errors, or on more warnings than `--max-warnings`. Repeat `--file` to check selected files.
- **Split:** sources from elsewhere (a library from GitHub, TIA Portal's *Generate source from blocks*) often hold several objects in one file. Copy them under `plc/<PLC>/blocks/` and run `rung split`. Each type, data block and block gets its own file, named after the object (types go to `types/`), with the comments above it. `rung sync` then creates them in TIA Portal in the order they need each other.

## 4. Work two-way

### Turn on writes

For an existing project, writes start off. TIA Portal's changes come in and your edits stay in the files. When you are ready to sync both ways, click **Turn On Writes** in VS Code or run `rung writes on`. From a terminal:

```
rung sync --preview  # what the next sync would send to TIA Portal and bring in, with the lines; writes nothing
rung writes on       # this workspace may now write into D:\TIA\Line3.ap21
rung watch           # keeps both sides in sync; Ctrl+C to stop
```

`rung sync --preview` lists each object with what the sync would do (create, update, merge with TIA Portal's change, take a change from TIA Portal, a conflict, a pending delete), the lines that change on the side it lands on, and what is compiled afterwards. In VS Code: *Preview Sync* (`Alt+Q Shift+S`) opens each one as a diff.

The right to write:

- lives in `.rung/`, never in git, and names the project. A colleague who clones the folder, or `rung init --rebind` to another project, starts with writes off again;
- is taken back with `rung writes off`. In VS Code it is the *Writes to TIA Portal* line of the PLC view;
- is on right away with `rung init --writes`, for scripts and CI.

### A daily archive

Before the first write of each day, TIA Portal archives the whole project:

- into `%LOCALAPPDATA%\rung\backups\<project>-<id>\` (a `.zap21` for V21), one folder per project file, the newest 10 kept;
- TIA Portal's *Project → Retrieve* opens one;
- if the archive fails, rung sends nothing that day until it works;
- `rung backup` makes one any time, and it counts as that day's archive.

### What happens to your edits

- **Save** `plc/PLC_1/blocks/.../Fx_Motor.scl`: rung imports it into TIA Portal, compiles it and writes TIA Portal's formatting back. Compile errors appear on their line in the editor.
- **Change a block in TIA Portal**: the file updates.
- **Both changed**: edits on different lines merge. Edits on the same or neighbouring lines give `Fx_Motor.scl.conflict`; finish with `rung resolve <file> --ours|--theirs|--merged`.
  - LAD and FBD blocks merge network by network: a change to network 2 and another to network 5 both stay. The same network changed on both sides is a conflict, and `.tia` shows TIA Portal's version.
- **New file** (`.scl`, `.db`, `.udt`): creates the object in TIA Portal.
- **Deleted file**: deletes nothing until you run `rung confirm-delete <file>`. A block other blocks still use needs `--force`, and you see the list of them first.
- **Undo a file**: `rung restore <file>` puts TIA Portal's version back and keeps yours in `.rung/recovery`. Use it for an edit you do not want, a read-only file edited by mistake, or a file deleted by mistake.
- **Rename**: `rung rename <file> <new-name>` renames in TIA Portal, like TIA Portal's rename. The header and every file that uses it follow.
- **Renamed or moved in TIA Portal** (V20 and later): the block, data type or DB keeps its file. `rung pull`, `rung sync` and `rung watch` know it by TIA Portal's own identity, move the file (when it has no local edits), update the files that name it and rename it in the tests.

### Tag tables, watch tables, read-only objects

- Tag tables are text, one tag per line: `plc/<PLC>/tags/<table>.tags.st` holds `Start AT %I0.0 : Bool;  // start button` in a `VAR_GLOBAL` list, and constants in `VAR_GLOBAL CONSTANT`.
- The editor and sync check for a missing address, a type that does not fit it, two tags on one line and a name used twice. Sync refuses the table until these are fixed. (TIA Portal itself can accept a mismatched type and show the tag red.)
- A tag table whose comments are in several languages stays SimaticML (`.tags.xml`).
- Watch tables (`plc/<PLC>/watch/*.xml`) are SimaticML and sync both ways too.
- Mirrored read-only: force tables, know-how protected, fail-safe, system and GRAPH blocks, and instances of library types.

### Network settings

`plc/<PLC>/hardware/network.yaml` holds the IP address, subnet mask, router and PROFINET device name of every Ethernet interface of the PLC and its IO devices. Change a value and save: rung sets it in TIA Portal and compiles the hardware. A value TIA Portal refuses is reported with its line, and nothing is changed. `rung download --hw` takes the settings to the devices.

### Git branches

Switch branches with watch running, and TIA Portal follows: the changed files go in, in dependency order, and are compiled.

- A block that only the other branch has becomes a pending delete when you switch away, and comes back when you switch back.
- To drop such blocks, `rung confirm-delete <file> <file>…` deletes them in TIA Portal.

rung's merge driver can keep separate declarations or test cases added on both branches. Two declarations of the same name conflict. In a block marked for standard access, different edits to the declaration header also conflict because an insertion can shift the byte offsets of later members. `rung init` writes it into `.gitattributes`; each clone turns it on once:

```
git config merge.rung.driver "rung merge-driver %O %A %B %P"
```

### Reading sync output

- `rung sync` does one pass instead of watching.
- Sync and watch print `→ TIA  <file>` for a file sent to TIA Portal and `← TIA  <file>` for a file brought from it, with created, merged or removed where needed.
- Large passes show the first eight files and a count; `rung sync --json` lists all.
- While writes are off, each `rung sync` that holds edits back says how many were not sent; `rung watch` says it once per session.
- `rung status` compares the files on disk with the last version recorded from TIA Portal and lists edited files that were not sent, with the reason when known. It does not contact TIA Portal.

Exit codes of `rung sync`, for scripts and CI:

| Code | Meaning |
|---|---|
| 0 | the pass is done (also with writes off and edits waiting) |
| 1 | rung could not run; with `--json`, stdout has `{ "error": { "code": …, "message": … } }` |
| 2 | something needs a person: a conflict, a refused import, a compile error or another warning |

`rung <command> --help` gives each command's codes.

## 5. Test without a PLC

- `rung test` runs YAML unit tests for SCL, LAD, FBD and STL blocks on rung's offline simulator and writes JUnit for CI ([testing](testing.md)).
- `rung simulate` (in VS Code: **rung: Simulate PLC**) runs the program cyclically as a virtual S7-1500 that answers the Web API.

Live commands need a folder with `rung.toml` and mirrored blocks. To try it
without TIA Portal, use a copy of the
[conveyor mirror fixture](../tools/fixtures/vscode-golden). Start the
virtual PLC in one terminal and leave it running:

```sh
rung simulate --block FB_Conveyor --port 0
```

In another terminal in the same folder:

```sh
rung live read '"FB_Conveyor_DB".Running'
```

The simulator picks a free local port, and `rung live` finds it from the
workspace. Live Values, the ladder view's *Monitor* and the agent tools can read the
simulator without a password. A `[live]` section in `rung.toml` takes
precedence. **Modify Current PLC Value** can set a simulated input. To go
online from TIA Portal, use S7-PLCSIM.

## 6. Online, compare, download

Replace `Ethernet` with the PG/PC interface from `rung interfaces`.

```sh
rung connect --pick --use "Ethernet" # chooses the PLC or PLCSIM and saves the connection
rung online --state         # offline / online / not reachable
rung compare                # the project against the PLC, read-only; exit 2 if they differ
rung download               # you type the PLC name to confirm; TIA's risky questions need --allow
```

- `rung download` uses the saved connection. Run the connect step first.
- The MCP server never downloads.
- You or your agent start downloads and live changes. An [agent mode](agents/modes.md) restricts agents where you want that. `RUNG_READ_ONLY` and read-only locks always win.
- TIA Portal's questions during a download (stop the CPU, reinitialise data blocks, …): see [downloads](downloads.md).
- In VS Code, the PLC picker lists the last PLC you chose first. Every PLC stays in the list.

Other addresses, passwords and certificates: [Going online](online.md).

## More

| Command | What it does |
|---|---|
| `rung retrieve <archive.zap20>` | an archive as a project in a folder next to it, without mirroring it (`rung init --project <archive>` retrieves too). An archive rung retrieved before is used again. |
| `rung upgrade <project.ap18>` | the same for a project of an older TIA Portal: an upgraded copy next to it, the original stays |
| `rung init --from-plc <ip> --project <new .ap20>` | no project file, only a running PLC: rung makes a new project from it (TIA Portal's *Upload device as new station*) and binds the folder to it ([downloads](downloads.md#uploading-from-a-plc)) |
| `rung assignments` | TIA Portal's assignment list: every input, output, bit memory, timer and counter address in use, with its tag and where the code uses it, and overlapping accesses (exit 2 when two cross) |
| `rung views` | read-only YAML views of hardware, HMI, technology objects, the project library and the software units with their relations. A Basic/Comfort panel's tag tables, screens, templates and text lists also as TIA Portal's XML (`views/hmi/<panel>/`). HMI objects are not editable in rung; see the [capability map](capabilities.md). |
| `rung live watch --file <block>` | TIA Portal's monitoring for one block: the values of every line twice a second (VS Code: **Show Values in Code**, the eye button). Over S7CommPlus (TLS) or the S7-1500 Web API; see [Going online](online.md). |
| `rung live read`, `rung live diag` | single values, and the CPU diagnostics with the diagnostic buffer |
| `rung backup --from-plc <ip> --out <folder>` | everything of a running PLC, read-only |
| `rung report` | what a bug report needs, without your project's code, names, paths or addresses |
| `rung agents` | refreshes the project summary in `AGENTS.md` |
| `rung --help` | every command; `rung sync --help` (or any command's `--help`) shows its options and an example |

## TIA Portal in the background

`[tia] start = "headless"` in `rung.toml` (the default) lets rung open the project in a TIA Portal without window. `"never"` turns that off.

- A keeper holds the project open for every command and editor, so only the first one waits for TIA Portal.
- It closes after 10 minutes with no clients attached, unless the project has unsaved changes. `RUNG_KEEPER_IDLE_S` on the TIA Portal PC changes the limit.
- The keeper never saves the project itself.

**Open in TIA Portal** moves the project into a TIA Portal window and shows the object there.

- If the background project has unsaved changes, VS Code offers **Save and Open**; the CLI needs `rung open <file> --save`.
- After you close the window, the next command or watch pass opens it in the background again.
- Over SSH, a window needs an interactive desktop on the Windows PC; see [remote setup](remote.md).

```sh
rung session                     # existing TIA Portal, mode, holder and attached sessions; starts none
rung session --release           # stops watch and closes the project held by rung's keeper
rung session --release --save    # save unsaved changes before releasing
rung session --release --discard # lose unsaved TIA changes and close without saving
```

Release refuses a TIA Portal window, a session held by another program, or a keeper with other clients still attached. `--discard` cannot be combined with `--save`.
