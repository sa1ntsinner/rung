-- SPDX-License-Identifier: MIT
-- :Rung who: who writes and who reads the name under the cursor, across the workspace (the language server's
-- rung/usages, the same answer as VS Code's "Who Writes This?"), writers first, in the quickfix list.
local lsp = require("rung.lsp")
local M = {}

function M.show(buf, cb)
  buf = (buf == nil or buf == 0) and vim.api.nvim_get_current_buf() or buf
  local params = vim.lsp.util.make_position_params(vim.fn.bufwinid(buf), "utf-16")
  local word = vim.fn.expand("<cword>"):gsub("^#", "")
  lsp.request(buf, "rung/usages", params, function(r, why)
    if not r then
      vim.notify("rung who: " .. why, vim.log.levels.ERROR)
      return cb and cb(nil)
    end
    local items = {}
    local function add(kind, list)
      for _, s in ipairs(list or {}) do
        table.insert(items, {
          filename = vim.uri_to_fname(s.uri),
          lnum = s.range.start.line + 1,
          col = s.range.start.character + 1,
          text = ("%s  %s%s"):format(kind, s.block or "", s.through and ("  (through " .. s.through.block .. "." .. s.through.param .. ")") or ""),
        })
      end
    end
    add("write", r.writes)
    add("read ", r.reads)
    add("hands on", r.handedOn)
    vim.fn.setqflist({}, "r", { title = "rung: who writes and reads " .. word, items = items })
    if #items == 0 then vim.notify("rung: nothing in the workspace writes or reads " .. word) else vim.cmd("copen") end
    if cb then cb(r) end
  end)
end

return M
