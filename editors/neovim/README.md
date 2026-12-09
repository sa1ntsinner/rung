# rung.nvim

rung in Neovim 0.11+:

- the language server for SCL and test files;
- `:Rung` commands;
- tests with their failures on the YAML lines, coverage in the sign column, recorded expectations;
- the debugger, through nvim-dap (optional).

It needs `rung` on PATH: the release folder, `npm install -g @rung-plc/cli`, or VS Code's **rung: Put rung on PATH**.

## Install

With lazy.nvim (the plugin lives in a folder of the rung repository):

```lua
{
  "sa1ntsinner/rung",
  config = function(plugin)
    vim.opt.rtp:append(plugin.dir .. "/editors/neovim")
    require("rung").setup({
      -- cmd = { "rung" },
      -- lsp_env = { RUNG_PLC_PASSWORD = vim.env.RUNG_PLC_PASSWORD },  -- Web API uses RUNG_WEBAPI_PASSWORD and RUNG_WEBAPI_HOSTS
      -- test_on_save = true,
      -- completion = false,   -- keep your own completion (nvim-cmp and blink.cmp are left alone anyway)
      -- folding = false,      -- keep your own folds (default: the server's, REGIONs and VAR sections, all open)
      -- inlay_hints = false,  -- no live values at the line ends (Monitor values in the code actions)
    })
  end,
}
```

Or put `editors/neovim` on the runtimepath yourself and call `require("rung").setup()`.

The language server serves `.scl`, `.db`, `.udt`, `.awl` and `.s7dcl` files, tag tables (`.tags.st`), test files and
TwinCAT's `.TcPOU`, `.TcDUT`, `.TcGVL` and `.TcIO` (which stay XML).

If it crashes, rung.nvim starts it again, at most four times in three minutes. `:Rung restart` starts it again by hand.

Highlighting comes from the tree-sitter grammar in `grammars/tree-sitter-scl`. Build its parser once into Neovim's
parser folder, and rung.nvim highlights SCL with the grammar's queries (a C compiler and Node.js needed):

```
cd grammars/tree-sitter-scl
npm install
npx tree-sitter build -o ~/.local/share/nvim/site/parser/scl.so
```

On Windows: `npx tree-sitter build -o $env:LOCALAPPDATA/nvim-data/site/parser/scl.dll`.

## Commands

| Command | What it does |
|---|---|
| `:Rung test` / `:Rung test file` | runs the case under the cursor / the whole file; failures as diagnostics on their step's line and in the quickfix list, `✓ passed` on a passed case |
| `:Rung record` | runs the case, lists the block's values after the step at the cursor; `<Space>` picks, `<CR>` writes them into the step's `expect:` (one undo) |
| `:Rung coverage` | runs all tests with coverage and marks each executable SCL line in the sign column (green ran, red never ran); again clears it |
| `:Rung debug` | debugs the case under the cursor with nvim-dap: breakpoints in SCL, stepping, `dap.step_back()`, `dap.reverse_continue()`, variables, the REPL |
| `:Rung why [name]` | why the value under the cursor is what it is: while debugging, the statement that wrote it with its operands then and the branch that ran; otherwise every writer in the block with the values the PLC (or `rung simulate`) has now; `<CR>` opens a statement, `Y` copies the tree as Markdown for a report |
| `:Rung live` / `:Rung live add <name>` | values pinned from the PLC (or `rung simulate`) in a split, read twice a second while it is open, with their age and a short history; `dd` unpins, `q` closes |
| `:Rung impact` | what the buffer's interface change (saved or not) breaks against the version TIA Portal has: calls, instance DBs reinitialised on download, tests; in the quickfix list |
| `:Rung who` | who writes and who reads the name under the cursor, across the workspace (through calls and instance DBs, three calls deep), writers first, in the quickfix list |
| `:Rung open` | selects the open file's block, DB or data type in TIA Portal |
| `:Rung xref` | TIA Portal's cross-reference of the open block (who uses it, what it uses, HMI and alarms too) in the quickfix list |
| `:Rung status` `pull` `sync` `preview` `watch` `compile` `compare` `online` `check` `test-all` `agent-mode` `program-status` | the CLI in a terminal split (`preview` is `rung sync --preview`, `online` is `rung online --state`); arguments after the name go to rung |
| `:Rung restart` | starts the language server again for every buffer it serves |
| `:Rung download` | `rung download` in a terminal split: it asks for the PLC's name there, and shows TIA Portal's questions |

`:checkhealth rung` checks rung, the workspace, the language server, nvim-dap and what `rung check` finds.

With nvim-dap, `require("dap").continue()` in a test file also offers **rung: debug the test case under the cursor**.

With [neotest](https://github.com/nvim-neotest/neotest), rung's tests are neotest's too: each case of a `tests/**/*.test.yaml` file is a test, run with `rung test`, a failure shown on its step's line:

```lua
require("neotest").setup({ adapters = { require("neotest-rung") } })
```

In the statusline, `require("rung.status").get` says whether `rung watch` runs for the workspace, how many files are in conflict with TIA Portal and how many errors the last sync had, e.g. `rung ● watch · 1 conflict`. With lualine: `sections = { lualine_x = { require("rung.status").get } }`.

## Tests

From this folder, with the CLI built (`npx tsc -b` at the repository root):

```
nvim --headless --clean -l tests/smoke.lua
nvim --headless --clean -l tests/session.lua            # every language-server feature, a crash, RUNG_BIG_WS=<big workspace>
RUNG_SCL_PARSER=<built parser> nvim --headless --clean -l tests/highlights.lua
NVIM_DAP=<clone of nvim-dap> nvim --headless --clean -l tests/dap.lua
RUNG_LIVE_WS=<a workspace with a DB "Fx_Global"> nvim --headless --clean -l tests/live.lua
NEOTEST_DEPS=<folder with neotest, plenary.nvim, nvim-nio> nvim --headless --clean -l tests/neotest.lua
```
