-- SPDX-License-Identifier: MIT
-- The tree-sitter queries of grammars/tree-sitter-scl (the ones the editors README copies into Neovim, and the
-- same as Zed's) on SCL as TIA Portal writes it: which capture wins on each name. Neovim and Zed both let a later
-- pattern win over an earlier one on the same node.
--   RUNG_SCL_PARSER=<built parser (tree-sitter build)> nvim --headless --clean -l tests/highlights.lua
local here = vim.fs.dirname(vim.fs.dirname(vim.fs.normalize(vim.fn.fnamemodify(debug.getinfo(1, "S").source:sub(2), ":p"))))
local repo = vim.fs.dirname(vim.fs.dirname(here))
local failures = 0
local function check(name, ok, detail)
  print((ok and "ok   " or "FAIL ") .. name .. ((not ok and detail ~= nil) and (": " .. vim.inspect(detail)) or ""))
  if not ok then failures = failures + 1 end
end

vim.treesitter.language.add("scl", { path = assert(vim.env.RUNG_SCL_PARSER, "RUNG_SCL_PARSER") })
for _, name in ipairs({ "highlights", "folds", "indents", "locals", "outline" }) do
  local file = repo .. "/grammars/tree-sitter-scl/queries/" .. name .. ".scm"
  local ok, err = pcall(vim.treesitter.query.parse, "scl", table.concat(vim.fn.readfile(file), "\n"))
  check(name .. ".scm parses", ok, err)
end
for _, name in ipairs({ "highlights", "brackets", "indents", "outline", "runnables", "overrides" }) do
  local file = repo .. "/editors/zed/languages/scl/" .. name .. ".scm"
  -- Zed's own predicates and captures parse in Neovim too; a node or field the grammar lacks does not
  local ok, err = pcall(vim.treesitter.query.parse, "scl", table.concat(vim.fn.readfile(file), "\n"))
  check("zed " .. name .. ".scm parses", ok, err)
end

local lines = {
  'FUNCTION_BLOCK "Förderband"',
  "{ S7_Optimized_Access := 'TRUE' }",
  "VERSION : 0.1",
  "   VAR_INPUT",
  "      start : Bool;",
  "   END_VAR",
  "   VAR",
  '      state : "T_Pumpe";',
  "      dw : DWord;",
  '      f : "Fx_Filter" := (Lag := 0.5);',
  "      b : Block_FB := FB 12;",
  "   END_VAR",
  "",
  "BEGIN",
  "\tREGION Ablauf",
  '\t    #state.ready := "Global".go AND #dw.%X3;',
  '\t    "Calc"(x := BYTE#16#81);',
  "\t    CASE #dw OF",
  "\t        1: RETURN;",
  "\t    END_CASE;",
  "\tEND_REGION",
  "END_FUNCTION_BLOCK",
  'DATA_BLOCK "Global"',
  '"Förderband"',
  "BEGIN",
  "END_DATA_BLOCK",
}
local buf = vim.api.nvim_create_buf(false, true)
vim.api.nvim_buf_set_lines(buf, 0, -1, false, lines)
local root = vim.treesitter.get_parser(buf, "scl"):parse()[1]:root()
check("parses without errors", not root:has_error())

--- the capture of `query` that wins on the text `needle` of line `lnum` (1-based): the last pattern on its node
local function winner(query, lnum, needle)
  local col = assert(lines[lnum]:find(needle, 1, true), needle) - 1
  local node = root:descendant_for_range(lnum - 1, col, lnum - 1, col + #needle - 1)
  local best, best_pattern
  for id, n, _, match in query:iter_captures(root, buf, lnum - 1, lnum) do
    local pattern = match and match:info() or id
    if n:id() == node:id() and (not best_pattern or pattern >= best_pattern) then best, best_pattern = query.captures[id], pattern end
  end
  return best
end

local expected = {
  { 1, '"Förderband"', "function" },
  { 2, "{ S7_Optimized_Access := 'TRUE' }", "attribute" },
  { 4, "VAR_INPUT", "keyword" },
  { 5, "start", "variable.parameter" },
  { 8, '"T_Pumpe"', "type" },
  -- Zed builds the grammar at the rev in extension.toml, which has no start values and block constants yet: its
  -- queries name those nodes once the rev moves past the grammar that has them
  { 10, "Lag", "variable.parameter", zed = "none" },
  { 11, "FB 12", "constant", zed = "none" },
  { 15, "REGION Ablauf", "keyword" },
  { 16, "#state", "variable" },
  { 16, "ready", "property" },
  { 16, '"Global"', "variable.special" },
  { 16, "%X3", "constant.builtin" },
  { 17, '"Calc"', "function.call" },
  { 17, "x", "variable.parameter" },
  { 17, "BYTE#16#81", "number" },
  { 18, "CASE", "keyword.control" },
  { 20, "END_CASE", "keyword.control" },
  { 21, "END_REGION", "keyword" },
  { 23, '"Global"', "module", zed = "variable.special" },
  { 24, '"Förderband"', "type" },
}
for _, which in ipairs({ "grammars/tree-sitter-scl/queries", "editors/zed/languages/scl" }) do
  local query = vim.treesitter.query.parse("scl", table.concat(vim.fn.readfile(repo .. "/" .. which .. "/highlights.scm"), "\n"))
  local zed = which:find("zed") ~= nil
  for _, t in ipairs(expected) do
    local want = zed and t.zed or t[3]
    local got = winner(query, t[1], t[2]) or "none"
    check((zed and "zed: " or "") .. t[2] .. " is " .. want, got == want, got)
  end
end

-- Zed's brackets: each keyword finds its partner
local brackets = vim.treesitter.query.parse("scl", table.concat(vim.fn.readfile(repo .. "/editors/zed/languages/scl/brackets.scm"), "\n"))
local pairs_found = {}
for _, match in brackets:iter_matches(root, buf, 0, -1) do
  local open, close
  for id, nodes in pairs(match) do
    local text = vim.treesitter.get_node_text(nodes[#nodes], buf)
    if brackets.captures[id] == "open" then open = text else close = text end
  end
  pairs_found[open .. " " .. close] = true
end
for _, p in ipairs({ "VAR_INPUT END_VAR", "VAR END_VAR", "REGION Ablauf END_REGION", "CASE END_CASE", "( )", "FUNCTION_BLOCK END_FUNCTION_BLOCK", "DATA_BLOCK END_DATA_BLOCK" }) do
  check("zed brackets: " .. p, pairs_found[p] == true, vim.tbl_keys(pairs_found))
end

print(failures == 0 and "all passed" or (failures .. " failed"))
vim.cmd(failures == 0 and "qa!" or "cq!")
