-- SPDX-License-Identifier: MIT
-- Headless check of rung.nvim against a copy of examples/conveyor (no TIA Portal needed):
--   nvim --headless --clean -l tests/smoke.lua            (from editors/neovim; RUNG_CMD="node <repo>/packages/cli/dist/index.js")
local here = vim.fs.dirname(vim.fs.dirname(vim.fs.normalize(vim.fn.fnamemodify(debug.getinfo(1, "S").source:sub(2), ":p"))))
local repo = vim.fs.dirname(vim.fs.dirname(here))
vim.opt.rtp:prepend(here)
vim.cmd("filetype on")

local failures = 0
local function check(name, ok, detail)
  print((ok and "ok   " or "FAIL ") .. name .. ((not ok and detail) and (": " .. vim.inspect(detail)) or ""))
  if not ok then failures = failures + 1 end
end
local function wait(what, cond, ms)
  local ok = vim.wait(ms or 30000, cond, 50)
  if not ok then check("waiting for " .. what, false) end
  return ok
end

-- the example in a scratch folder
local ws = vim.fs.normalize(vim.fn.tempname())
vim.fn.mkdir(ws .. "/blocks", "p")
vim.fn.mkdir(ws .. "/tests", "p")
for _, f in ipairs({ "blocks/FB_Conveyor.scl", "tests/conveyor.test.yaml" }) do
  vim.fn.writefile(vim.fn.readfile(repo .. "/examples/conveyor/" .. f, "b"), ws .. "/" .. f, "b")
end
vim.fn.chdir(ws)

local cmd = vim.env.RUNG_CMD and vim.split(vim.env.RUNG_CMD, " ", { trimempty = true }) or { "node", repo .. "/packages/cli/dist/index.js" }
require("rung").setup({ cmd = cmd })

-- :Rung is there, with completion
check(":Rung exists", vim.fn.exists(":Rung") == 2)
check("completion", vim.tbl_contains(vim.fn.getcompletion("Rung te", "cmdline"), "test"))
check("program-status completion", vim.tbl_contains(vim.fn.getcompletion("Rung program", "cmdline"), "program-status"))
local cli_module = require("rung.cli")
local original_terminal, invocations = cli_module.terminal, {}
cli_module.terminal = function(args) table.insert(invocations, vim.deepcopy(args)) end
require("rung.commands").commands["program-status"]({ "first.scl" })
require("rung.commands").commands["program-status"]({ "second.scl" })
cli_module.terminal = original_terminal
check("repeated program-status uses fresh arguments", #invocations[2] == 2 and invocations[2][2] == "second.scl", invocations)
cli_module.terminal = function(args) table.insert(invocations, vim.deepcopy(args)) end
require("rung.commands").commands["agent-mode"]({ "ask", "--plc", "PLC_1" })
cli_module.terminal = original_terminal
check("agent-mode uses a terminal", vim.deep_equal(invocations[3], { "agent-mode", "ask", "--plc", "PLC_1" }), invocations[3])

-- cases and the case under the cursor
vim.cmd("edit tests/conveyor.test.yaml")
local buf = vim.api.nvim_get_current_buf()
local tests = require("rung.tests")
local cases = tests.cases(buf)
check("five cases", #cases == 5, #cases)
check("case at the cursor", tests.case_at_cursor(buf, cases[2].line + 2) == 1 and tests.case_at_cursor(buf, 0) == nil)
check("path as rung names it", tests.rel(buf) == "tests/conveyor.test.yaml", tests.rel(buf))

-- a passing case: no diagnostics, a mark on its name
vim.api.nvim_win_set_cursor(0, { cases[1].line + 1, 0 })
local done
tests.run("case", buf, function(r) done = r or false end)
wait("rung test", function() return done ~= nil end)
check("case passed", done and done.files[1].cases[1].passed, done)
check("no diagnostics", #vim.diagnostic.get(buf, { namespace = tests.ns }) == 0)
check("passed mark", #vim.api.nvim_buf_get_extmarks(buf, tests.ns, 0, -1, {}) == 1)

-- a failing expectation: a diagnostic on its step's line and a quickfix entry
local lines = vim.api.nvim_buf_get_lines(buf, 0, -1, false)
for i, l in ipairs(lines) do
  if l:find("expect: { Motor: true, Fault: false }", 1, true) then
    lines[i] = l:gsub("Motor: true", "Motor: false")
    break
  end
end
vim.api.nvim_buf_set_lines(buf, 0, -1, false, lines)
done = nil
tests.run("case", buf, function(r) done = r or false end)
wait("rung test (failing)", function() return done ~= nil end)
local d = vim.diagnostic.get(buf, { namespace = tests.ns })
check("failure on its line", #d == 1 and d[1].lnum == 9 and d[1].message:find("Motor expected false, got true", 1, true) ~= nil, d)
check("quickfix", #vim.fn.getqflist() == 1)
vim.cmd("silent! undo | silent write")

-- two runs in a row: only the newer one's result is shown, the older one hears it was superseded
local first, second
tests.run("case", buf, function(r, why) first = r or why end)
tests.run("case", buf, function(r) second = r or false end)
wait("two rung test runs", function() return first ~= nil and second ~= nil end)
check("older run superseded", first == "superseded", first)
check("newer run shown", type(second) == "table" and #vim.diagnostic.get(buf, { namespace = tests.ns }) == 0, second)

-- live pins belong to their workspace: another project's buffer shows its own, coming back restores them
local live = require("rung.live")
local other = vim.fs.normalize(vim.fn.tempname())
vim.fn.mkdir(other, "p")
vim.fn.writefile({}, other .. "/rung.toml")
live.follow()
live.names = { '"Line_DB".Speed' }
vim.cmd("edit " .. other .. "/x.scl")
live.follow()
check("other workspace, no pins", #live.names == 0, live.names)
vim.cmd("edit " .. ws .. "/tests/conveyor.test.yaml")
live.follow()
check("pins come back with their workspace", live.names[1] == '"Line_DB".Speed', live.names)
live.names = {}

-- coverage: signs on the SCL lines
local cov = require("rung.coverage")
local files
cov.toggle(function(f) files = f or false end)
wait("coverage", function() return files ~= nil end, 60000)
vim.cmd("edit blocks/FB_Conveyor.scl")
local marks = vim.api.nvim_buf_get_extmarks(0, cov.ns, 0, -1, { details = true })
check("coverage signs", #marks > 5, #marks)
check("covered lines green", vim.iter(marks):any(function(m) return m[4].sign_hl_group == "RungCovered" end))
cov.toggle()
check("coverage off", #vim.api.nvim_buf_get_extmarks(0, cov.ns, 0, -1, {}) == 0)

-- record expectations through the language server
vim.fn.writefile({ "block: FB_Conveyor", "cases:", "  - name: recorded", "    steps:", "      - set: { Stop: true, EStopOk: true, Start: true }", "      - cycle: 1" }, ws .. "/tests/rec.test.yaml")
vim.cmd("edit tests/rec.test.yaml")
local rec = vim.api.nvim_get_current_buf()
if wait("language server on the test file", function() return require("rung.lsp").client(rec) ~= nil end, 60000) then
  local model
  require("rung.lsp").request(rec, "rung/testModel", { textDocument = { uri = vim.uri_from_bufnr(rec) } }, function(result) model = result end)
  wait("test model", function() return model ~= nil end, 30000)
  vim.api.nvim_win_set_cursor(0, { 6, 8 })
  local offered, ok
  require("rung.record").record(rec, function(items)
    offered = items
    return vim.tbl_filter(function(i) return i.key == "Motor" or i.key == "Fault" end, items)
  end, function(r) ok = r end)
  wait("record", function() return ok ~= nil end)
  check("values offered", offered and #offered >= 2, offered)
  local text = table.concat(vim.api.nvim_buf_get_lines(rec, 0, -1, false), "\n")
  check("expectations written", ok and text:find("      %- cycle: 1\n        expect: { Fault: false, Motor: true }") ~= nil, text)
  vim.cmd("silent write")
  done = nil
  tests.run("case", rec, function(r) done = r or false end)
  wait("recorded case runs", function() return done ~= nil end)
  check("recorded case passes", done and done.files[1].cases[1].passed, done)
end

-- why? outside the debugger: the code's writers (no live values here)
vim.cmd("edit blocks/FB_Conveyor.scl")
local tree
require("rung.why").ask("Motor", function(t) tree = t or false end)
vim.wait(30000, function() return tree ~= nil end, 50)
check("why outside the debugger", tree and tree.kind == "value" and tree.text == "#Motor" and #tree.children > 0, tree)
-- an SCL buffer gets completion as you type, the server's folds (REGIONs) and inlay hints (live values)
local scl_buf = vim.api.nvim_get_current_buf()
if wait("language server on the SCL file", function() return require("rung.lsp").client(scl_buf) ~= nil end, 60000) then
  check("folds from the server", vim.wo.foldmethod == "expr" and vim.wo.foldexpr == "v:lua.vim.lsp.foldexpr()", vim.wo.foldexpr)
  check("nothing folded on open", vim.wo.foldlevel >= 99, vim.wo.foldlevel)
  check("inlay hints on", vim.lsp.inlay_hint.is_enabled({ bufnr = scl_buf }))
  check("completion as you type", #vim.api.nvim_get_autocmds({ buffer = scl_buf, event = "InsertCharPre" }) > 0)
  -- who writes and who reads the name under the cursor, in the quickfix list
  local motor = vim.iter(ipairs(vim.api.nvim_buf_get_lines(scl_buf, 0, -1, false))):find(function(_, l) return l:match("#Motor%s*:=") end)
  vim.api.nvim_win_set_cursor(0, { motor, (vim.api.nvim_buf_get_lines(scl_buf, motor - 1, motor, false)[1]:find("#Motor")) })
  local who
  require("rung.who").show(scl_buf, function(r) who = r or false end)
  wait("who writes", function() return who ~= nil end)
  local qf = vim.fn.getqflist({ title = 0, items = 0 })
  check("who writes #Motor", who and #who.writes > 0 and qf.title == "rung: who writes and reads Motor" and qf.items[1].text:find("^write") ~= nil, qf)
  vim.cmd("cclose")
end
local opened = {}
cli_module.terminal = function(args) table.insert(opened, args) end
require("rung.commands").commands.open({})
cli_module.terminal = original_terminal
check(":Rung open opens the file's object in TIA Portal", opened[1] and opened[1][1] == "open" and opened[1][2]:find("FB_Conveyor%.scl$") ~= nil, opened)
local md = tree and require("rung.why").markdown(tree) or ""
check("why as markdown", md:find("^%- %*%*`#Motor`%*%* = `") ~= nil and md:find("\n  %- ← `.-` %(blocks/FB_Conveyor%.scl:%d+%)") ~= nil, md)

-- interface impact of an unsaved rename against the version "TIA Portal has" (a base written here)
local scl = table.concat(vim.fn.readfile(ws .. "/blocks/FB_Conveyor.scl", "b"), "\n")
local hash = vim.fn.sha256(scl)
vim.fn.mkdir(ws .. "/.rung/base/" .. hash:sub(1, 2), "p")
vim.fn.writefile(vim.split(scl, "\n"), ws .. "/.rung/base/" .. hash:sub(1, 2) .. "/" .. hash, "b")
vim.fn.writefile({ vim.json.encode({ objects = { a = { address = "PLC_1/FB_Conveyor", path = "blocks/FB_Conveyor.scl", files = { { path = "blocks/FB_Conveyor.scl", role = "primary", hash = hash } } } } }) }, ws .. "/.rung/state.json")
local conv = vim.api.nvim_get_current_buf()
local row = vim.iter(ipairs(vim.api.nvim_buf_get_lines(conv, 0, -1, false))):find(function(_, l) return l:match("^%s*Start%s*:") end)
vim.api.nvim_buf_set_lines(conv, row - 1, row, false, { (vim.api.nvim_buf_get_lines(conv, row - 1, row, false)[1]:gsub("Start", "Go", 1)) })
local imp
require("rung.impact").show(conv, function(r) imp = r end)
wait("impact", function() return imp and #imp.changes > 0 end, 30000)
check("impact of a rename", imp and imp.changes[1].kind == "renamed" and imp.changes[1].to == "Go", imp)
check("tests that name it", imp and vim.iter(imp.tests):any(function(t) return #t.problems > 0 end), imp and imp.tests)
check("impact quickfix", vim.fn.getqflist({ title = 0 }).title == "rung impact: FB_Conveyor")
vim.cmd("cclose | silent! edit!")

-- the statusline part: nothing without rung.toml, then conflicts and sync errors from .rung/
local status = require("rung.status")
check("status outside a workspace", status.compute(vim.fn.tempname()) == "")
vim.fn.writefile({}, ws .. "/rung.toml")
vim.fn.writefile({ vim.json.encode({ objects = { a = { status = "conflicted" }, b = { status = "synced" } } }) }, ws .. "/.rung/state.json")
vim.fn.writefile({ vim.json.encode({ items = { { severity = "error" }, { severity = "error" }, { severity = "warning" } } }) }, ws .. "/.rung/diagnostics.json")
vim.fn.writefile({ vim.json.encode({ pid = vim.fn.getpid() }) }, ws .. "/.rung/owner.json")
check("status", status.compute(ws) == "rung ● watch · 1 conflict · 2 errors", status.compute(ws))
check("default mode hidden", not status.compute(ws, { plcs = { { mode = "bypass", source = "default" } } }):find("agent", 1, true))
for _, mode in ipairs({ "manual", "ask", "auto", "bypass" }) do
  check("status agent " .. mode, status.compute(ws, { plcs = { { mode = mode, source = "workspace" }, { mode = mode, source = "plc" } } }) == "rung ● watch · 1 conflict · 2 errors · agent " .. mode)
end
vim.fn.delete(ws .. "/rung.toml")

-- the debugger's configuration
local conf = require("rung.dap").configuration("x.test.yaml", 2)
check("dap configuration", conf.type == "rung" and conf.case == 2 and conf.stopOnEntry)

print(failures == 0 and "all passed" or (failures .. " failed"))
vim.cmd(failures == 0 and "qa!" or "cq!")
