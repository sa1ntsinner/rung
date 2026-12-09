-- SPDX-License-Identifier: MIT
-- A real Neovim session against the rung language server, set up as rung.nvim's README says: a small workspace with
-- umlauts, Cyrillic and an emoji before the names, then diagnostics, hover, go to definition, references, rename,
-- completion, formatting, code actions, semantic tokens, folding, workspace symbols, an edit that changes another
-- file's problems, a server crash and the restart. RUNG_BIG_WS=<a generated workspace> also opens a big one.
--   nvim --headless --clean -l tests/session.lua            (from editors/neovim, with the CLI built)
local here = vim.fs.dirname(vim.fs.dirname(vim.fs.normalize(vim.fn.fnamemodify(debug.getinfo(1, "S").source:sub(2), ":p"))))
local repo = vim.fs.dirname(vim.fs.dirname(here))
vim.opt.rtp:prepend(here)
vim.cmd("filetype on")
-- RUNG_SCL_PARSER=<built parser>: installed where Neovim looks for parsers, so rung.nvim highlights with it
if vim.env.RUNG_SCL_PARSER then
  local site = vim.fn.tempname()
  vim.fn.mkdir(site .. "/parser", "p")
  vim.uv.fs_copyfile(vim.env.RUNG_SCL_PARSER, site .. "/parser/scl." .. vim.fn.fnamemodify(vim.env.RUNG_SCL_PARSER, ":e"))
  vim.opt.rtp:append(site)
end

local failures = 0
local function check(name, ok, detail)
  print((ok and "ok   " or "FAIL ") .. name .. ((not ok and detail ~= nil) and (": " .. vim.inspect(detail)) or ""))
  if not ok then failures = failures + 1 end
  return ok
end
local function wait(what, cond, ms)
  local ok = vim.wait(ms or 30000, cond, 20)
  if not ok then check("waiting for " .. what, false) end
  return ok
end

-- the workspace: a UDT, an FB with its instance DB, a global DB, a tag table and the OB that calls the FB
local ws = vim.fs.normalize(vim.fn.tempname()) .. "/Anlage Ü"
local function write(rel, lines)
  local path = ws .. "/" .. rel
  vim.fn.mkdir(vim.fs.dirname(path), "p")
  vim.fn.writefile(lines, path)
  return path
end
local config = write("rung.toml", { "format = 1", "[project]", 'path = "demo.ap20"', 'tiaVersion = "V20"', "[sync]", 'pollMs = "slow"' })
write("plc/PLC_1/types/T_Pumpe.udt", { 'TYPE "T_Pumpe"', "VERSION : 0.1", "   STRUCT", "      ready : Bool;", "      value : Int;", "   END_STRUCT;", "", "END_TYPE" })
local fb = write("plc/PLC_1/blocks/Förderband.scl", {
  'FUNCTION_BLOCK "Förderband"',
  "{ S7_Optimized_Access := 'TRUE' }",
  "VERSION : 0.1",
  "   VAR_INPUT",
  "      start : Bool;   // Start des Bandes, пуск",
  "      speed : Int;",
  "   END_VAR",
  "   VAR_OUTPUT",
  "      running : Bool;",
  "   END_VAR",
  "   VAR",
  '      state : "T_Pumpe";',
  "      count : Int;",
  "   END_VAR",
  "",
  "BEGIN",
  "\tREGION Ablauf",
  "\t    #running := #start AND #state.ready;",
  "\t    (* Größe Насос 🙂 *) #count := #count + 1;",
  "\t    IF #speed > 100 THEN",
  "\t        #count := 0;",
  "\t    END_IF;",
  "\tEND_REGION",
  "END_FUNCTION_BLOCK",
})
write("plc/PLC_1/blocks/Förderband_DB.db", { 'DATA_BLOCK "Förderband_DB"', "{ S7_Optimized_Access := 'TRUE' }", "VERSION : 0.1", "NON_RETAIN", '"Förderband"', "", "BEGIN", "", "END_DATA_BLOCK" })
write("plc/PLC_1/blocks/Global.db", { 'DATA_BLOCK "Global"', "{ S7_Optimized_Access := 'TRUE' }", "VERSION : 0.1", "NON_RETAIN", "   VAR", "      go : Bool;", "      speed : Int;", "   END_VAR", "", "", "BEGIN", "", "END_DATA_BLOCK" })
local main = write("plc/PLC_1/blocks/Main.scl", {
  'ORGANIZATION_BLOCK "Main"',
  "{ S7_Optimized_Access := 'TRUE' }",
  "VERSION : 0.1",
  "",
  "BEGIN",
  '\t"Förderband_DB"(start := "Global".go, speed := "Global".speed);',
  "END_ORGANIZATION_BLOCK",
})
local tags = write("plc/PLC_1/tags/Eingänge.tags.st", { "VAR_GLOBAL", "    Taster AT %I0.0 : Bool;  // Start", "    Taster AT %I0.1 : Bool;", "END_VAR" })

vim.fn.chdir(ws)
local cmd = vim.env.RUNG_CMD and vim.split(vim.env.RUNG_CMD, " ", { trimempty = true }) or { "node", repo .. "/packages/cli/dist/index.js" }
require("rung").setup({ cmd = cmd })

local function client(buf) return vim.lsp.get_clients({ bufnr = buf, name = "rung" })[1] end
local function open(path)
  vim.cmd("edit " .. vim.fn.fnameescape(path))
  local buf = vim.api.nvim_get_current_buf()
  wait("the server attached to " .. vim.fs.basename(path), function() return client(buf) ~= nil and client(buf).initialized end)
  return buf
end
--- the request's result, as the server sent it
local function request(buf, method, params)
  local r, err = client(buf):request_sync(method, params, 10000, buf)
  if not r then return nil, err end
  return r.result, r.err
end
--- position params at the first `needle` on line `lnum` (1-based), `skip` characters into it, in the client's encoding
local function at(buf, lnum, needle, skip)
  local line = vim.api.nvim_buf_get_lines(buf, lnum - 1, lnum, true)[1]
  local col = assert(line:find(needle, 1, true), needle) - 1 + (skip or 0)
  vim.api.nvim_win_set_buf(0, buf)
  vim.api.nvim_win_set_cursor(0, { lnum, col })
  return vim.lsp.util.make_position_params(0, client(buf).offset_encoding)
end
local function line_of(buf, needle)
  for i, l in ipairs(vim.api.nvim_buf_get_lines(buf, 0, -1, false)) do
    if l:find(needle, 1, true) then return i end
  end
end
local function messages(buf)
  return vim.tbl_map(function(d) return d.message end, vim.diagnostic.get(buf))
end

local config_buf = open(config)
local config_message = "rung.toml: sync.pollMs must be >= 250"
wait("the config problem on its setting", function()
  return vim.iter(vim.diagnostic.get(config_buf)):any(function(d)
    return d.lnum == 5 and d.message == config_message
  end)
end)
vim.api.nvim_buf_set_lines(config_buf, 5, 6, false, { "pollMs = 500" })
wait("the unsaved config fix clearing its problem", function() return #vim.diagnostic.get(config_buf) == 0 end)
vim.cmd("write")

-- 1. attach, and what the server offers
local fbuf = open(fb)
local c = client(fbuf)
check("attached to the FB", c ~= nil)
check("root is the workspace", c and vim.fs.normalize(c.root_dir or "") == ws, c and c.root_dir)
check("utf-16 positions", c and c.offset_encoding == "utf-16", c and c.offset_encoding)
local caps = c and c.server_capabilities or {}
for _, cap in ipairs({ "hoverProvider", "definitionProvider", "referencesProvider", "renameProvider", "completionProvider", "documentFormattingProvider", "codeActionProvider", "semanticTokensProvider", "workspaceSymbolProvider", "foldingRangeProvider", "documentSymbolProvider", "callHierarchyProvider", "signatureHelpProvider", "documentHighlightProvider" }) do
  check("offers " .. cap, caps[cap] ~= nil and caps[cap] ~= false)
end

if vim.env.RUNG_SCL_PARSER then
  check("tree-sitter highlighting with the repository's queries", vim.treesitter.highlighter.active[fbuf] ~= nil and vim.treesitter.query.get("scl", "highlights") ~= nil)
end

-- 2. a name after umlauts, Cyrillic and an emoji: positions count UTF-16 code units, as the client says
local l = line_of(fbuf, "Насос")
local hover = request(fbuf, "textDocument/hover", at(fbuf, l, "#count", 2))
check("hover after Cyrillic and an emoji", hover and hover.contents and hover.contents.value:find("count", 1, true) ~= nil, hover)
local hl = request(fbuf, "textDocument/documentHighlight", at(fbuf, l, "#count", 2)) or {}
local cols = {}
for _, h in ipairs(hl) do
  if h.range.start.line == l - 1 then
    local text = vim.api.nvim_buf_get_lines(fbuf, l - 1, l, true)[1]
    local s = vim.str_byteindex(text, "utf-16", h.range.start.character)
    local e = vim.str_byteindex(text, "utf-16", h.range["end"].character)
    table.insert(cols, text:sub(s + 1, e))
  end
end
check("highlights on that line cover exactly the names", #cols == 2 and cols[1]:find("count") and cols[2]:find("count"), cols)

-- 3. go to definition and references, across files
local def = request(fbuf, "textDocument/definition", at(fbuf, l, "#count", 2))
check("definition of #count is its declaration", def and def.range and def.range.start.line == 12, def)
local mbuf = open(main)
local refs = request(mbuf, "textDocument/references", vim.tbl_extend("force", at(mbuf, 6, "speed :=", 1), { context = { includeDeclaration = true } })) or {}
local files = {}
for _, r in ipairs(refs) do files[vim.fs.basename(vim.uri_to_fname(r.uri))] = true end
check("references of the speed parameter reach the FB", files["Förderband.scl"] and files["Main.scl"], refs)
local ddef = request(mbuf, "textDocument/definition", at(mbuf, 6, '"Global".go', 10))
check("definition of a DB member in another file", ddef and vim.fs.basename(vim.uri_to_fname(ddef.uri)) == "Global.db", ddef)

-- 4. completion: the block's members after #, and a DB's after the dot
vim.api.nvim_set_current_buf(fbuf)
local comp = request(fbuf, "textDocument/completion", at(fbuf, l, "#count", 1)) or {}
local labels = vim.tbl_map(function(i) return i.label end, comp.items or comp)
check("completion after # lists the statics", vim.tbl_contains(labels, "count") or vim.tbl_contains(labels, "#count"), labels)
local sig = request(mbuf, "textDocument/signatureHelp", at(mbuf, 6, "speed :=", 0))
check("signature help inside the call", sig and sig.signatures and #sig.signatures > 0, sig)

-- 5. rename a parameter: the call in the other file follows, on the right columns
vim.api.nvim_set_current_buf(fbuf)
local edit = request(fbuf, "textDocument/rename", vim.tbl_extend("force", at(fbuf, 6, "speed", 0), { newName = "tempo" }))
check("rename gives edits", edit and (edit.changes or edit.documentChanges), edit)
if edit then vim.lsp.util.apply_workspace_edit(edit, c.offset_encoding) end
check("rename in the FB", line_of(fbuf, "#tempo > 100") ~= nil, vim.api.nvim_buf_get_lines(fbuf, 0, -1, false))
check("rename in the call", vim.api.nvim_buf_get_lines(mbuf, 5, 6, true)[1] == '\t"Förderband_DB"(start := "Global".go, tempo := "Global".speed);', vim.api.nvim_buf_get_lines(mbuf, 5, 6, true))
vim.cmd("silent wall")

-- 6. an edit in one file changes the problems of another: the call names a parameter that went away
vim.api.nvim_set_current_buf(fbuf)
local p = line_of(fbuf, "tempo : Int;")
vim.api.nvim_buf_set_lines(fbuf, p - 1, p, true, {})
wait("the call's problem in Main.scl", function()
  return vim.iter(messages(mbuf)):any(function(m) return m:find("tempo", 1, true) ~= nil end)
end, 15000)
-- and undoing it clears it again
vim.api.nvim_buf_set_lines(fbuf, p - 1, p - 1, true, { "      tempo : Int;" })
wait("Main.scl clean again", function()
  return not vim.iter(messages(mbuf)):any(function(m) return m:find("tempo", 1, true) ~= nil end)
end, 15000)

-- 7. a quick fix: declare an undeclared #name as a static
local q = line_of(fbuf, "#count := 0;")
vim.api.nvim_buf_set_lines(fbuf, q - 1, q, true, { "\t        #neu := 0;" })
wait("the undeclared #neu", function()
  return vim.iter(messages(fbuf)):any(function(m) return m:find("neu", 1, true) ~= nil end)
end, 15000)
local params = at(fbuf, q, "#neu", 1)
params.range = { start = params.position, ["end"] = params.position }
params.context = { diagnostics = vim.lsp.diagnostic.from(vim.diagnostic.get(fbuf, { lnum = q - 1 })) }
local actions = request(fbuf, "textDocument/codeAction", params) or {}
local fix = vim.iter(actions):find(function(a) return a.edit and a.title:lower():find("static") end)
check("a quick fix declares it", fix ~= nil, vim.tbl_map(function(a) return a.title end, actions))
if fix then vim.lsp.util.apply_workspace_edit(fix.edit, c.offset_encoding) end
check("declared", line_of(fbuf, "neu :") ~= nil, vim.api.nvim_buf_get_lines(fbuf, 0, -1, false))

-- a call of an instance DB that is not there: the quick fix writes the DB's file, as VS Code's does
local nl = vim.api.nvim_buf_line_count(mbuf) - 1
vim.api.nvim_buf_set_lines(mbuf, nl, nl, true, { '	"Band2_DB"(start := TRUE);' })
wait("the missing instance DB", function()
  return vim.iter(vim.diagnostic.get(mbuf)):any(function(d) return d.message:find("Band2_DB", 1, true) ~= nil end)
end, 15000)
at(mbuf, nl + 1, '"Band2_DB"', 2)
vim.lsp.buf.code_action({ filter = function(a) return a.title:find("instance DB", 1, true) ~= nil end, apply = true })
wait("Band2_DB.db written", function() return vim.uv.fs_stat(ws .. "/plc/PLC_1/blocks/Band2_DB.db") ~= nil end, 10000)
check("the new DB is the FB's", (vim.fn.readfile(ws .. "/plc/PLC_1/blocks/Band2_DB.db")[5] or "") == '"Förderband"', vim.fn.readfile(ws .. "/plc/PLC_1/blocks/Band2_DB.db"))
wait("the call's problem gone", function()
  return not vim.iter(vim.diagnostic.get(mbuf)):any(function(d) return d.message:find("Band2_DB", 1, true) ~= nil end)
end, 15000)

-- the call hierarchy: Main calls the FB through its instance DB
local items = request(fbuf, "textDocument/prepareCallHierarchy", at(fbuf, 1, "Förderband", 1)) or {}
local incoming = items[1] and request(fbuf, "callHierarchy/incomingCalls", { item = items[1] }) or {}
check("incoming calls from Main", vim.iter(incoming):any(function(cl) return cl.from.name:find("Main", 1, true) ~= nil end), incoming)

-- 8. formatting writes TIA Portal's spelling
local f = line_of(fbuf, "#count := 0;") or line_of(fbuf, "#neu := 0;")
vim.api.nvim_buf_set_lines(fbuf, f - 1, f, true, { "\t        if #tempo>5 then #neu:=1; end_if;" })
vim.lsp.buf.format({ bufnr = fbuf, async = false, timeout_ms = 10000 })
check("format: keywords in capitals", line_of(fbuf, "IF #tempo > 5 THEN") ~= nil, vim.api.nvim_buf_get_lines(fbuf, 0, -1, false))

-- 9. semantic tokens, folding, symbols
wait("semantic tokens", function()
  local r = line_of(fbuf, "#running :=")
  local t = vim.lsp.semantic_tokens.get_at_pos(fbuf, r - 1, vim.api.nvim_buf_get_lines(fbuf, r - 1, r, true)[1]:find("#running", 1, true) + 1)
  return t and #t > 0
end, 10000)
local folds = request(fbuf, "textDocument/foldingRange", { textDocument = vim.lsp.util.make_text_document_params(fbuf) }) or {}
check("REGION folds", vim.iter(folds):any(function(r) return r.startLine == line_of(fbuf, "REGION Ablauf") - 1 end), folds)
local syms = request(fbuf, "workspace/symbol", { query = "Förder" }) or {}
check("workspace symbols find the FB and its DB", #syms >= 2, syms)
local outline = request(fbuf, "textDocument/documentSymbol", { textDocument = vim.lsp.util.make_text_document_params(fbuf) }) or {}
check("outline", #outline > 0 and outline[1].name:find("Förderband", 1, true) ~= nil, outline)

-- 10. a tag table is the server's too: a name used twice
local tbuf = open(tags)
check("tag table attached", client(tbuf) ~= nil, vim.bo[tbuf].filetype)
wait("the tag table's problem", function() return #vim.diagnostic.get(tbuf) > 0 end, 10000)

-- 11. the server crashes: rung.nvim starts it again and the buffers come back
vim.api.nvim_set_current_buf(fbuf)
local old = client(fbuf)
local pid
for _, child in ipairs(vim.api.nvim_get_proc_children(vim.fn.getpid())) do
  local info = vim.api.nvim_get_proc(child)
  if info and info.name and info.name:lower():find("node") then pid = child end
end
check("the server's process", pid ~= nil)
if pid then vim.uv.kill(pid, "sigkill") end
wait("the crash", function() return old:is_stopped() end, 10000)
wait("a new server", function()
  local n = client(fbuf)
  return n ~= nil and n.id ~= old.id and n.initialized
end, 20000)
if client(fbuf) and client(fbuf).id ~= old.id then
  -- #neu is declared only in the unsaved buffer: the new server has the buffer's text, not the file's
  local h2 = request(fbuf, "textDocument/hover", at(fbuf, line_of(fbuf, "#neu := 1;"), "#neu", 2))
  check("hover after the restart, on the unsaved text", h2 and h2.contents and h2.contents.value:find("neu", 1, true) ~= nil, h2)
  check("the other buffers too", client(mbuf) ~= nil and client(tbuf) ~= nil)
end
check(":Rung restart completes", vim.fn.getcompletion("Rung res", "cmdline")[1] == "restart")
old = client(fbuf)
vim.cmd("Rung restart")
wait(":Rung restart", function()
  local n = client(fbuf)
  return old ~= nil and old:is_stopped() and n ~= nil and n.id ~= old.id and n.initialized
end, 20000)

-- 12. a big workspace
if vim.env.RUNG_BIG_WS then
  local small = vim.lsp.get_clients({ name = "rung" })
  for _, cl in ipairs(small) do cl:stop(true) end
  -- Neovim 0.11 trips over a folding answer for a buffer wiped while it was on its way
  wait("the small workspace's server to stop", function() return vim.iter(small):all(function(cl) return cl:is_stopped() end) end, 10000)
  vim.cmd("silent! %bwipeout!")
  local big = vim.fs.normalize(vim.env.RUNG_BIG_WS)
  vim.fn.chdir(big)
  local t0 = vim.uv.hrtime()
  local bbuf = open(big .. "/plc/PLC_1/blocks/Main.scl")
  check("big: attached in under a minute", client(bbuf) ~= nil and (vim.uv.hrtime() - t0) / 1e9 < 60, (vim.uv.hrtime() - t0) / 1e9)
  local t1 = vim.uv.hrtime()
  local bsyms = request(bbuf, "workspace/symbol", { query = "Насос" }) or {}
  check("big: workspace symbols", #bsyms > 10 and (vim.uv.hrtime() - t1) / 1e9 < 2, { #bsyms, (vim.uv.hrtime() - t1) / 1e9 })
  local first = vim.api.nvim_buf_get_lines(bbuf, 5, 6, true)[1]
  local bdef = request(bbuf, "textDocument/definition", at(bbuf, 6, '_DB"', -2))
  check("big: definition from Main", bdef and bdef.uri ~= nil, { first, bdef })
  local t2 = vim.uv.hrtime()
  local brefs = request(bbuf, "textDocument/references", vim.tbl_extend("force", at(bbuf, 6, '"Global".go', 10), { context = { includeDeclaration = false } })) or {}
  check("big: references of a DB member used 650 times", #brefs >= 650 and (vim.uv.hrtime() - t2) / 1e9 < 5, { #brefs, (vim.uv.hrtime() - t2) / 1e9 })
  -- typing in Main stays quick
  local t3 = vim.uv.hrtime()
  vim.api.nvim_buf_set_lines(bbuf, 5, 5, true, { "\t#x := 1;" })
  local h = request(bbuf, "textDocument/hover", at(bbuf, 7, '"Global".go', 10))
  check("big: hover right after an edit", h ~= nil and (vim.uv.hrtime() - t3) / 1e9 < 2, (vim.uv.hrtime() - t3) / 1e9)
  -- Motor_0 loses its speed input: Main, one of 2,000 files, says so
  local mbig = open(big .. "/plc/PLC_1/blocks/Motor_0.scl")
  local t4 = vim.uv.hrtime()
  vim.api.nvim_buf_set_lines(mbig, line_of(mbig, "speed : Int;") - 1, line_of(mbig, "speed : Int;"), true, {})
  if wait("big: the call's problem in Main", function()
    return vim.iter(vim.diagnostic.get(bbuf)):any(function(d) return d.lnum == 6 and d.message:find("speed", 1, true) ~= nil end)
  end, 60000) then
    check("big: another file's problem within 20 s", (vim.uv.hrtime() - t4) / 1e9 < 20, (vim.uv.hrtime() - t4) / 1e9)
  end
end

-- 13. leaving: the server gets shutdown and exit and goes
local all = vim.lsp.get_clients({ name = "rung" })
for _, cl in ipairs(all) do cl:stop() end
wait("the servers to stop", function()
  return vim.iter(all):all(function(cl) return cl:is_stopped() end)
end, 10000)

print(failures == 0 and "all passed" or (failures .. " failed"))
vim.cmd(failures == 0 and "qa!" or "cq!")
