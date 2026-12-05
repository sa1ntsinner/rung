# Editor setup

All editors use the same language server: `rung lsp --stdio` (run from the workspace folder, the one with `rung.toml`). It works offline on any OS; with `rung watch` running it also shows TIA Portal compile errors and sync conflicts, and what the watch is doing while it does it ("sending Fx_Motor.scl to TIA Portal", "compiling …") as the editor's progress, in VS Code, Zed and Neovim alike. TIA Portal’s closing compile summary is omitted, and PLC-wide messages stay off file squiggles. Neovim finds it as `rung` on PATH: the release folder, `npm install -g @rung-plc/cli` (Node.js 22+, also on Linux and macOS) or VS Code's **rung: Put rung on PATH**. VS Code and Zed bring their own when there is none.

What it does in every editor: completion (locals, DB and UDT members, instructions; full call templates when the editor supports snippets), signature help inside calls (parameter types and directions, with the current argument selected), read/write highlights of a name's uses in the file, go to definition and references across files (also from a type in a declaration and from a call's named argument), rename (a variable in the editor: a block's parameter or static, a DB's or a data type's member also in the calls, instances, DB start values and the block's YAML tests that name it; a block, data type or DB in TIA Portal, like `rung rename`, so every use there and in your files follows), the block outline, finding any block, data type, DB or tag of the project by name (VS Code `Ctrl+T`, Zed `project symbols`, Neovim `vim.lsp.buf.workspace_symbol()`), folding of REGIONs, VAR sections, statements and comments, names coloured by what they are (inputs, outputs, statics, temporaries, constants, DBs, blocks, tags, types), the call hierarchy of a block (who calls it, through instance DBs and multi-instances, and what it calls), **Why?** in a block: every statement that writes a value, the branch each stands in and whether it holds, with the values the PLC (through `[live.webapi]`) or `rung simulate` has now; without a live connection, the code alone (`rung why <file> <name>`, right-click → Why?, Neovim `:Rung why`), **Interface Impact** of a block before it goes to TIA Portal, from the editor's text, saved or not: the parameters and statics that went, came, were renamed or changed type against the last synced version, the calls that pass a parameter the block no longer has (or leave out one an FC now wants), the instance DBs TIA Portal reinitialises on download (also through multi-instances), the unit tests that name what went (`rung impact <file>`, exit 2 when something breaks; VS Code *Interface Impact*, Neovim `:Rung impact`), TIA Portal's own cross-reference of a block (who uses it, HMI screens and alarms included; `rung xref`, VS Code *Cross-Reference in TIA Portal*, Neovim `:Rung xref`), Format Document that writes code as TIA Portal does (keywords in capitals, its indents and spacing, a block call's parameters one per line), so a sync and a pull bring the file back unchanged with V19 and V20 (V21 keeps code as typed; `rung format --check` for CI), an assignment between elementary types as TIA Portal V20 judges it (`#int := #time` refused, `#int := #dint` a warning that the sign or accuracy may be lost: TIA Portal's own answers for all 552 pairs of 24 types), mistakes TIA Portal compiles without a word (a temporary read before the block writes it, an FC output the FC never writes, a function that never sets its return value; temporaries and constants nobody uses shown faded; `// rung-ignore` on the line or the line above silences one), errors while typing (a missing `;`, a CASE label taken twice, text into a number, a misspelt member with the name it meant), help on hover (an instruction's parameters, a data type's size and range, a PLC data type's members) and quick fixes like TIA Portal's: declare an undeclared `#tag` as a temporary or a static, define an unknown `"tag"` as a PLC tag (a line in the tag table at the next free bit memory), give an FB called without an instance a new instance DB or a multi-instance, create the instance DB a call names when it does not exist yet (`"Belt_DB"(Start := …)`: of the FB whose parameters the call uses), and update a block call after its interface changed (rename an argument to the parameter it most likely was, remove stale arguments, add the FC parameters it leaves out). In a tag table (`.tags.st`) it flags what rung sync refuses: a tag without an address or with a type that does not fit it, two tags on one line, a name used twice, a start value on a tag.

## VS Code (and Cursor, Windsurf, VSCodium)

Build and install the extension from `editors/vscode`:

```
npm install
npm run package
code --install-extension rung-scl.vsix
```

If `rung` is not on PATH, set in settings:

```json
"rung.command": ["node", "C:/path/to/rung/packages/cli/dist/index.js"]
```

The extension runs the rung CLI for everything; it only reads `rung.toml` and `.rung/state.json` itself.

- **rung sidebar** (activity bar): *Project* lists the mirrored objects by PLC, kind and TIA folder (or by block type) with conflict, changed and read-only marks; right-click to compile, test, open in TIA Portal or resolve a conflict. *PLC* shows whether `rung watch` runs (start/stop), whether this workspace may write into the project (*Writes to TIA Portal*: off after initializing, click to turn on; `rung writes on`), each PLC's online state and connection, and Go online, Go offline, Compile PLC, Compile hardware, Interfaces…, Download…. A window without `rung.toml` gets *Open TIA Project…*: it checks TIA Portal and Openness, mirrors the project into the open folder (or one next to the project), pulls it and starts `rung watch`; watch then starts on its own whenever the folder opens (`rung.watch.autoStart`).
- **Declarations** (`Alt+Q A`, the table button in the editor title, or *Declarations* above a block): the block's interface as a table beside the code, in TIA Portal's sections (Input, Output, InOut, Static, Temp, Constant). Structures open into their members; *Code*, *HMI access* and *Commissioning* choose the columns; the filter finds a name, type or comment. The HMI/OPC UA attributes show TIA Portal's value when the source does not set one, faint, and an explicit setting plainly. The inspector shows the selected declaration with every attribute, *Where used* and *Show in text*. The table follows the SCL editor you are in (pin it to keep one block). On a DB, or an FB with an instance DB, the eye button monitors it like TIA Portal's DB editor: a *Monitor value* column next to the default value shows what the PLC (through `[live.webapi]`) or `rung simulate` has now, for every member, inside structures too (read-only; the same session as monitoring in the code). A PLC tag table (`.tags.st`) opens the same way, as TIA Portal's tag table: name, data type, address, a constant's value, the HMI/OPC UA columns and the comment; an address is edited in place (`%mw12` is written `%MW12`), and a new tag gets the next free bit memory of its PLC.
- **Ladder** (click a LAD block in the Project view, or *Show as Ladder* in the title of its `.xml`): the block network by network, drawn as TIA Portal draws LAD, read-only: the power rail, contacts (negated, P/N), compares, boxes with their instance and pins, parallel branches, coils at the right edge. Network titles and comments stand above each network; the filter finds a network by title, comment or operand; a click on an operand finds that tag or DB. An FBD, STL or SCL network, and a LAD network whose wiring is not series-parallel, shows as text (SCL as rung's simulator runs it). *Monitor* reads the networks' operands from the PLC (`[live.plc.<PLC>]`, or `[live.webapi]` for `rung simulate`; read-only) and shows TIA Portal's monitoring: green where power flows, dashed where it does not, coils in their operand's state, compare and box values next to their operands; it pauses while the view is hidden. *Open as XML* shows the SimaticML file.

  Editing works as in TIA Portal's table: Enter, F2 or a double click edits a cell (Tab moves on, Escape cancels), typing starts with the typed character, a click or Space switches an HMI/OPC UA attribute, Insert or a section's **+** adds a declaration below (named `Tag_1`, type `Bool`, its name open for typing), Delete clears a value or, on the name, deletes the declaration (asking first when the workspace uses it). A name changed in the table is renamed in the code too. Rows copied from Excel or TIA Portal (with or without a header row: Name, Data type, Default value, Comment, in English or German) paste with a preview. Every edit is one ordinary text edit of the open file: Ctrl+Z undoes it, and the file is saved as you save any file. A value TIA Portal would not accept is refused with a reason in the status line, and the cell opens again with what you typed. UDT files open as the same table with *Open as Table* in the editor title.
- **New Object…** (command palette, or + in the Project view): a function block, function, global data block, PLC data type or tag table in a few steps (kind, PLC or software unit, folder, name; a function's return type). The file is the text TIA Portal exports for a new object of that kind, so syncing it changes nothing back; a name the PLC already has, a name TIA refuses or a file that is there already is said while you type, and nothing is written until the last step. In a terminal or agent, `rung new <fb|fc|ob|db|udt|tags> <name>` uses the same text and path rules; `rung new db <name> --of <FB>` creates an instance DB. An instance DB for an FB is made from the FB's call (the quick fix on the call), not here.
- **Tests as a table**: *Create test* above a block with no test writes its first test (its inputs, one cycle, its outputs to expect) and opens it; a test file opens as a table with *Open Test as Table* in the editor title. The cases are on the left, the selected case's steps on the right; names and values edit in place, Insert adds a name of the block (picked from its interface, or typed: an instance's member `Timer.PT`, a global `"DB".x`), Delete removes it, Alt+Up/Down moves a step. *Run* runs the case (or all of them) in the test explorer, which runs exactly that case (`rung test --case`), and the table shows the result on the case and on the expectation that failed.
- **Who Writes This?** (`Alt+Q U`, or right-click a name): the *Usages* view in the rung sidebar lists what writes the tag, DB member or variable under the cursor across the project, each with its block and line and the call of that block, then what reads it, and stays while you open the places it lists (*Who Writes This? (Quick Pick)* jumps instead). A DB member is that DB's own (`"Plant_DB".Pump.Running`, not every motor's Running), followed into the blocks the structure holding it is handed to (`Data := "Plant_DB".Pump` → `#Data.Running` in FB_Motor). HMI, communication blocks and indirect access are not seen, and the list says so. In a terminal or Zed: `rung who "Line_DB".Speed` (Zed task *who writes the selected name*).
- **Preview Sync** (`Alt+Q Shift+S`, also in the actions list): what the next sync would send to TIA Portal and bring into the files, each as a diff of the side it lands on, before anything is written; then *Sync now* or, while writes are off, *Turn on writes*.
- **Status bar**: watching / idle / conflicts / online PLCs; click for all actions.
- **CodeLens** above every block header and editor title buttons: Compile, Test, Open in TIA Portal. Compile messages land in Problems.
- **Test This Block** (`Alt+Q T`): runs tests whose path contains the block name or whose `block:` is that exact name. If no cases match, it shows where to add a test.
- **Testing view**: every `tests/**/*.test.yaml` and each of its cases, run on the offline simulator from there or from the ▶ next to a case. A failed expectation shows on the line of its step with the expected and the actual value side by side; a block the simulator refuses says why on the case.
- **Monitor Values** (the eye in the editor title, `alt+q v`): like TIA Portal's *Monitoring on*, the values of the open block appear at the end of each line, read twice a second from the PLC's Web API by `rung live watch` (read-only). An FB is read through its instance DB; with several, you pick one (or type a multi-instance such as `"Line_DB".Motor1`). It needs `[live.webapi]` in `rung.toml`; the password is asked once and kept in VS Code's secret storage. Editing the block stops monitoring, as in TIA Portal. Without hardware, `rung simulate` is the PLC.
- **Environment** view: what `rung check` finds on this PC, with a fix for what rung can set up itself and links for the rest; *Set Up Editors and Agents…* runs `rung setup`.
- **Go online** needs no setup: `rung online` finds the PLC by its project addresses and saves `[plc.<name>]` in `rung.toml`. When several interfaces reach it, a list lets you choose (saved with `rung connect --use …`, then the action runs again). When nothing answers, a dialog shows rung's explanation with *Retry*, *Choose manually* (all PG/PC interfaces from `rung interfaces`) and *Show details*.
- **Connect…** (`rung connect --json`) looks again and lets you change the connection; **Interfaces…** runs `rung interfaces --scan` and saves the interface you pick (Esc only looks). The extension never edits `rung.toml` itself; rung does.
- **Download…** first asks you to choose the connection if none is saved (it never picks one by itself), then shows a warning dialog with the PLC, the connection and what is downloaded, asks you to type the PLC name, then runs `rung download --yes` in its own terminal so you see every TIA question and answer. If TIA cancels (for example it wants to stop the CPU), it offers a retry that allows exactly that, with the same confirmation. It never downloads from CodeLens or on save.
- **Commands** (palette category *rung*): pull, sync, watch start/stop/toggle, status, compile file / PLC / hardware, test all / this block, go online / offline, online state, connect, interfaces, download, open in TIA Portal, resolve (keep mine / take TIA's), open rung.toml, show output, restart language server. While `rung watch` runs, pull is not needed (watch keeps both sides in sync) and the extension says so instead of failing on the locked workspace.
- **Tests**: `npm run test:e2e` in `editors/vscode` runs integration tests inside a real VS Code (a fresh folder, a fake-bridge project, and a fresh mirror of the fixture project when TIA Portal has it open); see `editors/vscode/README.md`.
- **Settings** (`rung.*`): command, auto-start watch, terminal reuse, output verbosity, CodeLens, compile on save (skipped while watch runs), status bar, project view grouping and read-only objects, online-state refresh interval (0 = off, only while watch runs), download confirmation (`typeName` or `modal`, user settings only), download defaults (hardware, all blocks, start after) and `rung.download.allow` (empty; leave it that way).

Keys: `alt+q` and then a letter, the same letters as in Zed below: `s` sync, `w` watch, `b` compile file, `shift+b` compile PLC, `h` hardware, `t` test block, `shift+t` test all, `o` online, `f` offline, `i` interfaces, `m` compare with the PLC, `d` download, `e` open in TIA Portal, `p` pull, `q` list of actions, and in VS Code also `c` connect, `r` rename in TIA Portal and `a` declarations. They are active only in a folder with `rung.toml`; `b`, `t` and `e` only in SCL editors.

## Zed

Zed → Extensions → install **rung**. Until it is listed there: *Install Dev Extension* → choose `editors/zed` (needs Rust via rustup on PATH). The extension gives you:

- SCL highlighting, outline and the rung language server for `.scl`, `.db`, `.udt` and `.s7dcl`.
- The debugger for test cases (`rung debug`): breakpoints in SCL, stepping, step back, variables. Add a scenario to `.zed/debug.json` (`examples/conveyor/.zed/debug.json` is one: `"adapter": "rung", "test": "$ZED_FILE", "case": 0`) and start it from a test file with the debugger panel.
- A run button (▶) in the gutter next to every block header: compile this block, test it, its interface impact, its cross-reference, or open it in TIA Portal.
- Tasks for everything else (*task: spawn*, or `ctrl-shift-r` in many setups): sync, preview sync (what goes where, nothing written), turn on writes, who writes the selected name, why the selected name is what it is, the interface impact of a block before a sync, TIA Portal's cross-reference, watch, compile PLC, compile hardware, test, go online/offline, interfaces, download (it asks you to type the PLC name first), open in TIA Portal, pull, views, resolve conflicts.
- Snippets: `fb`, `fc`, `db`, `udt`, `if`, `ife`, `case`, `for`, `while`, `region`, `ton`, `rtrig`, `seq`.
- Live values at the end of each line (below).

TwinCAT and CODESYS `.st` files: install the **Structured Text** extension as well; rung's language server serves its files too. rung's MCP tools in Zed's agent panel: `rung setup --agents zed` writes them into the project's `.zed/settings.json` (`context_servers.rung`).

Zed extensions cannot add their own side panels or buttons, so there is no rung sidebar in Zed; VS Code has one.

The language server is `rung` from PATH; without one, the extension installs `@rung-plc/cli` from npm into its own folder and runs it with Zed's Node.js (updated once a session). The tasks run `rung` in a terminal, so they need it on PATH (`npm install -g @rung-plc/cli`, or the release folder): a Zed task cannot run the copy the extension installed. Tasks that read the files (sync, preview, watch, compile, test, impact, who, why) save every edited buffer first, so they never act on an older text than the one on screen; resolve with my file saves the current one; the others save nothing. To point the language server somewhere else, see below. If `.scl` files open as another language, map them in settings: `"file_types": { "SCL": ["scl", "db", "udt"] }`.

```json
{
  "lsp": {
    "rung": { "binary": { "path": "C:/Program Files/nodejs/node.exe", "arguments": ["C:/path/to/rung/packages/cli/dist/index.js", "lsp", "--stdio"] } }
  }
}
```

**Live values**, like TIA Portal's *Monitoring on*: in an open block, choose **Monitor values** from the code actions (an FB with several instance DBs offers one per instance). The values appear at the line ends twice a second, read only; **Stop monitoring**, editing or closing the block ends it. It needs `[live.webapi]` in `rung.toml` (or `rung simulate` as the PLC), inlay hints on, and the Web API password in the language server's environment:

```json
{
  "inlay_hints": { "enabled": true },
  "lsp": { "rung": { "binary": { "env": { "RUNG_WEBAPI_PASSWORD": "…", "RUNG_WEBAPI_HOSTS": "https://192.168.250.1" } } } }
}
```

A Web API outside this computer also needs its address in `RUNG_WEBAPI_HOSTS`, as above; see [Web API approvals](../online.md).

Suggested keys (`keymap.json`): `alt-q` and then a letter.

```json
{
  "context": "Workspace",
  "bindings": {
    "alt-q s": ["task::Spawn", { "task_name": "rung: sync" }],
    "alt-q w": ["task::Spawn", { "task_name": "rung: watch (keep in sync)" }],
    "alt-q b": ["task::Spawn", { "task_name": "rung: compile this block" }],
    "alt-q shift-b": ["task::Spawn", { "task_name": "rung: compile PLC" }],
    "alt-q h": ["task::Spawn", { "task_name": "rung: compile hardware" }],
    "alt-q t": ["task::Spawn", { "task_name": "rung: test this block" }],
    "alt-q shift-t": ["task::Spawn", { "task_name": "rung: test all" }],
    "alt-q o": ["task::Spawn", { "task_name": "rung: go online" }],
    "alt-q f": ["task::Spawn", { "task_name": "rung: go offline" }],
    "alt-q i": ["task::Spawn", { "task_name": "rung: interfaces and reachable devices" }],
    "alt-q d": ["task::Spawn", { "task_name": "rung: download to PLC (asks first)" }],
    "alt-q m": ["task::Spawn", { "task_name": "rung: compare with PLC" }],
    "alt-q e": ["task::Spawn", { "task_name": "rung: open in TIA Portal" }],
    "alt-q p": ["task::Spawn", { "task_name": "rung: pull from TIA Portal" }],
    "alt-q q": ["task::Spawn", { "task_name": "rung: status" }]
  }
}
```

## Neovim (0.11+)

**rung.nvim** ([editors/neovim](../../editors/neovim/README.md)) sets all of this up and adds `:Rung` commands, tests with their failures on the YAML lines, coverage signs, recorded expectations and the debugger through nvim-dap. Without it, by hand:

```lua
vim.filetype.add({ extension = { scl = "scl", db = "scl", udt = "scl" } })

vim.lsp.config("rung", {
  cmd = { "rung", "lsp", "--stdio" },
  filetypes = { "scl" },
  root_markers = { "rung.toml" },
})
vim.lsp.enable("rung")

-- highlighting with nvim-treesitter
local parsers = require("nvim-treesitter.parsers").get_parser_configs()
parsers.scl = {
  install_info = { url = "/path/to/rung/grammars/tree-sitter-scl", files = { "src/parser.c" } },
  filetype = "scl",
}
```

**Live values**: `vim.lsp.inlay_hint.enable(true)`, then `vim.lsp.buf.code_action()` → **Monitor values** (or the action naming the FB's instance DB); **Stop monitoring**, an edit or closing the block ends it. As in Zed it needs `[live.webapi]` in `rung.toml` and `RUNG_WEBAPI_PASSWORD` (and `RUNG_WEBAPI_HOSTS` for a PLC outside this computer) for the language server, e.g. `cmd_env = { RUNG_WEBAPI_PASSWORD = vim.env.RUNG_WEBAPI_PASSWORD, RUNG_WEBAPI_HOSTS = vim.env.RUNG_WEBAPI_HOSTS }` in `vim.lsp.config`.

Copy `grammars/tree-sitter-scl/queries/*.scm` to `~/.config/nvim/queries/scl/`.

## TwinCAT 3 and plain IEC 61131-3 ST

Open a TwinCAT PLC project folder (or any folder of `.st` files) without `rung.toml`: the language server then indexes `.st`, `.TcPOU`, `.TcDUT` and `.TcGVL` files. It reads the Structured Text inside their CDATA sections, keeps positions exact, and understands PROGRAM, METHOD, GVL lists, identifiers written without `#`, and standard FBs. `rung test <folder>` runs YAML unit tests from `<folder>/tests/` against FBs, FCs and PROGRAMs. In VS Code the TwinCAT files keep XML highlighting and still get diagnostics, hover, go-to-definition and completion. The tree-sitter grammar reads IEC structured text too (PROGRAM, METHOD, PROPERTY, ACTION): Zed highlights `.st` files as *Structured Text*, and Neovim does when `st = "scl"` is added to its filetypes above. TwinCAT has no bridge: rung edits the files, and TwinCAT XAE builds and activates them. CODESYS projects sync both ways through CODESYS itself ([CODESYS](../codesys.md)).
