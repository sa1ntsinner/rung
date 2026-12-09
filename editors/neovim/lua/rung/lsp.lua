-- SPDX-License-Identifier: MIT
-- The rung language server for SCL files and for tests/**/*.test.yaml (completion of names, rename that
-- follows into tests, and the edits behind recorded expectations).
local M = {}

local function is_test(buf)
  return vim.api.nvim_buf_get_name(buf):gsub("\\", "/"):match("/tests/.+%.test%.ya?ml$") ~= nil
end

-- TwinCAT's files are XML (and stay XML for highlighting); the server reads the Structured Text inside
local function is_twincat(buf)
  local ext = vim.api.nvim_buf_get_name(buf):match("%.(%w+)$")
  return ext == "TcPOU" or ext == "TcDUT" or ext == "TcGVL" or ext == "TcIO"
end

-- restarts after a crash, as VS Code does: at most four in three minutes
local crashes = {}

--- Starts the language server again for every buffer it serves (`:Rung restart`, and after a crash).
function M.restart()
  local clients = vim.lsp.get_clients({ name = "rung" })
  for _, c in ipairs(clients) do c:stop() end
  local waited = 0
  local function again()
    local running = vim.tbl_filter(function(c) return not c:is_stopped() end, clients)
    if #running > 0 and waited < 3000 then
      waited = waited + 50
      return vim.defer_fn(again, 50)
    end
    for _, c in ipairs(running) do c:stop(true) end
    for _, buf in ipairs(vim.api.nvim_list_bufs()) do
      if vim.api.nvim_buf_is_loaded(buf) and vim.tbl_contains(vim.lsp.config.rung.filetypes, vim.bo[buf].filetype) then
        vim.api.nvim_exec_autocmds("FileType", { group = "nvim.lsp.enable", buffer = buf, modeline = false })
      end
    end
  end
  again()
end

function M.setup(cfg)
  -- tag tables (.tags.st) and STL sources are rung's whatever else .st and .awl mean to Neovim
  vim.filetype.add({
    extension = { scl = "scl", db = "scl", udt = "scl", awl = "scl", s7dcl = "s7dcl", TcPOU = "xml", TcDUT = "xml", TcGVL = "xml", TcIO = "xml" },
    pattern = { [".*%.tags%.st"] = "scl" },
  })
  vim.lsp.config("rung", {
    cmd = require("rung.cli").argv({ "lsp", "--stdio" }),
    cmd_env = cfg.lsp_env,
    filetypes = { "scl", "s7dcl", "yaml", "xml", "toml" },
    -- a YAML file is the server's only when it is a test of the workspace, an XML file when it is TwinCAT's
    root_dir = function(buf, done)
      if vim.bo[buf].filetype == "yaml" and not is_test(buf) then return end
      if vim.bo[buf].filetype == "xml" and not is_twincat(buf) then return end
      if vim.bo[buf].filetype == "toml" and vim.fs.basename(vim.api.nvim_buf_get_name(buf)) ~= "rung.toml" then return end
      local root = vim.fs.root(buf, require("rung.cli").markers)
      if root then done(root) end
    end,
    on_exit = function(code, signal, id)
      local c = vim.lsp.get_client_by_id(id)
      if (code == 0 and signal == 0) or vim.v.exiting ~= vim.NIL or (c and c._is_stopping) then return end
      local now = vim.uv.now()
      crashes = vim.tbl_filter(function(t) return now - t < 180000 end, crashes)
      if #crashes >= 4 then
        return vim.schedule(function() vim.notify("rung: the language server stopped four times in three minutes and stays off; :Rung restart starts it again", vim.log.levels.ERROR) end)
      end
      table.insert(crashes, now)
      vim.schedule(function()
        vim.notify("rung: the language server stopped (exit code " .. code .. "); starting it again", vim.log.levels.WARN)
        M.restart()
      end)
    end,
  })
  vim.lsp.enable("rung")
  -- highlighting by the tree-sitter grammar once its parser is built (docs/editors): the queries come from the
  -- repository rung.nvim lives in, unless another plugin has its own
  local queries = vim.fs.normalize(debug.getinfo(1, "S").source:sub(2)):gsub("/editors/neovim/lua/rung/lsp%.lua$", "/grammars/tree-sitter-scl/queries/")
  vim.api.nvim_create_autocmd("FileType", {
    group = vim.api.nvim_create_augroup("rung.highlight", { clear = true }),
    pattern = "scl",
    callback = function(ev)
      local ok, loaded = pcall(vim.treesitter.language.add, "scl")
      if not (ok and loaded) then return end
      if queries and #vim.treesitter.query.get_files("scl", "highlights") == 0 and vim.uv.fs_stat(queries .. "highlights.scm") then
        vim.treesitter.query.set("scl", "highlights", table.concat(vim.fn.readfile(queries .. "highlights.scm"), "\n"))
      end
      queries = nil -- once
      pcall(vim.treesitter.start, ev.buf, "scl")
    end,
  })
  -- what TIA Portal's SCL editor has without asking: a list while typing, REGIONs that fold, live values in the
  -- lines (Monitor values). A completion plugin (nvim-cmp, blink.cmp) keeps the list; `completion = false`,
  -- `folding = false` or `inlay_hints = false` in setup() leave the rest to your own config
  vim.api.nvim_create_autocmd("LspAttach", {
    group = vim.api.nvim_create_augroup("rung.attach", { clear = true }),
    callback = function(ev)
      local client = vim.lsp.get_client_by_id(ev.data.client_id)
      if not client or client.name ~= "rung" or vim.bo[ev.buf].filetype ~= "scl" then return end
      if cfg.completion ~= false and not package.loaded["cmp"] and not package.loaded["blink.cmp"] then
        vim.lsp.completion.enable(true, client.id, ev.buf, { autotrigger = true })
      end
      if cfg.folding ~= false then
        local function fold(win)
          vim.wo[win][0].foldmethod = "expr"
          vim.wo[win][0].foldexpr = "v:lua.vim.lsp.foldexpr()"
          vim.wo[win][0].foldlevel = 99
        end
        for _, win in ipairs(vim.fn.win_findbuf(ev.buf)) do fold(win) end
        -- a buffer the server attached to before any window showed it
        vim.api.nvim_create_autocmd("BufWinEnter", { buffer = ev.buf, group = "rung.attach", callback = function() fold(vim.api.nvim_get_current_win()) end })
      end
      if cfg.inlay_hints ~= false then vim.lsp.inlay_hint.enable(true, { bufnr = ev.buf }) end
    end,
  })
end

--- The rung client attached to a buffer, if any.
function M.client(buf)
  return vim.lsp.get_clients({ bufnr = buf or 0, name = "rung" })[1]
end

--- Request without blocking the editor; callback receives result or nil and why.
function M.request(buf, method, params, cb, timeout)
  buf = (buf == nil or buf == 0) and vim.api.nvim_get_current_buf() or buf
  local client = M.client(buf)
  if not client then return cb(nil, "the rung language server is not attached to this buffer") end
  local tick, name = vim.api.nvim_buf_get_changedtick(buf), vim.api.nvim_buf_get_name(buf)
  local finished = false
  local function finish(err, result)
    if finished then return end
    finished = true
    if not vim.api.nvim_buf_is_valid(buf) or vim.api.nvim_buf_get_name(buf) ~= name or vim.api.nvim_buf_get_changedtick(buf) ~= tick then
      return cb(nil, "the buffer changed while waiting for the language server")
    end
    if err then return cb(nil, err.message) end
    cb(result)
  end
  local sent, id = client:request(method, params, finish, buf)
  if not sent then return finish({ message = "the rung language server did not accept the request" }) end
  vim.defer_fn(function()
    if finished then return end
    client:cancel_request(id)
    finish({ message = "the rung language server did not answer" })
  end, timeout or 10000)
  return id
end

M.is_test = is_test
return M
