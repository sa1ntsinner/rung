# FAQ

**Is this allowed? Does it touch the project file?**
rung talks to TIA Portal only through **TIA Portal Openness**, Siemens' official automation API, the same way Siemens add-ins and many engineering tools do. It never reads or writes `.ap*` project files or other internal files, and it ships no Siemens binaries: it uses the Openness libraries installed with your TIA Portal. You need a licensed TIA Portal; rung does not replace it.

**Can it break my project?**
What protects your project:

- **Writes are off at first.** After `rung init`, rung writes nothing into the project until you run `rung writes on` in that workspace. Until then it only reads, and your edits stay in the files. The grant is kept outside git and tied to the project and workspace path. Cloning the repository, moving the workspace or rebinding it to another project turns writes off again. A grant included in a repository you clone does not enable writes.
- **You can look first.** `rung sync --preview` shows what the next sync would send, line by line.
- **A daily archive.** Before its first write of each day, rung has TIA Portal archive the whole project. If the archive cannot be made, nothing is written.
  - Where: a `.zap20` in `%LOCALAPPDATA%\rung\backups\<project>-<id>` on the PC with TIA Portal, one folder per project file (even when two have the same name), the newest 10 kept. TIA Portal's *Project → Retrieve* opens one.
  - `backup = "off"` or `backupDir` under `[sync]` in `rung.toml` change this. `rung backup` makes one any time, and it counts as that day's archive.
  - The archive holds the engineering project, not the values in a running PLC.
- **Imports roll back.** Imports run inside TIA Portal's exclusive access and a transaction. If the result is not exactly the object you edited, the transaction is rolled back.
- **Tables are restored.** An import replaces a tag or watch table as a whole, and TIA Portal does not always undo a failed one. So rung exports the table first and puts it back if the import fails half-way.
- **No silent overwrites.** Every write checks the revision rung last saw. A change made in TIA Portal meanwhile becomes a merge or a conflict.
- **Your files are kept.** Local files are never overwritten without `--force`, and a recovery copy is kept.

Still: keep the workspace in git, and back up the project as you always do.

**Why does a TIA Portal process keep running after I close VS Code?**
When no TIA Portal has the project open, rung opens it in a TIA Portal without window and keeps that one for every command and editor of the project. The first one waits for TIA Portal to start; the next ones attach in a fraction of a second.

- It closes on its own after 10 minutes with no clients attached, unless the project has unsaved changes.
- It never saves the project itself.
- *Open in TIA Portal* moves the project into a TIA Portal window (a project is open in one TIA Portal at a time). After you close that window, rung opens it in the background again when it needs it.
- `rung session --release` closes it now.

**Why does TIA Portal start without a window and then hang?**
It may be waiting for an Openness access prompt nobody can see. Run `rung check` and `rung setup openness` on the Windows PC that runs TIA Portal. V21 reads its allow list from `HKLM\SOFTWARE\Siemens\Automation\Openness\AllowList`; it does not read `21.0\Whitelist`. `rung setup openness` writes the bridge entry under that allow list. V19/V20 use the version's `Whitelist` key.

**Does it download to the PLC?**
Yes, when you or your agent run `rung download` ([downloads](downloads.md)).

- `rung download` (or the editor's Download button) never picks a PLC by itself.
- It cancels whenever TIA Portal asks something you did not allow by name, such as stopping the CPU.
- Agents may do what you can, unless you choose an [agent mode](agents/modes.md) that restricts them. `RUNG_READ_ONLY` and read-only locks always win.
- The MCP server and the language server never download; MCP prepares a download request.
- [Live access](online.md) can change values and switch RUN/STOP, with a preview and your confirmation. Over the Web API it only reads.

**What about safety programs?**
Failsafe (F-) blocks, know-how-protected blocks, system blocks, GRAPH blocks and instances of library types are read-only in rung. Their files are generated for reading and review only; a library type is changed in TIA Portal's library (Edit type).

**Which languages become text?**

| What | As |
|---|---|
| SCL, STL, data blocks, UDTs | sources |
| LAD | SIMATIC SD text (`.s7dcl`), where TIA Portal offers it |
| other graphical blocks | SimaticML XML |
| tag tables | text, one tag per line (`.tags.st`) |
| watch tables | SimaticML XML |
| network settings (IP addresses, PROFINET device names) | YAML |
| software units | folders of their own (`plc/<PLC>/units/<unit>/`) |
| the rest of the hardware, HMI, technology objects, the project library, the units' relations | read-only YAML views |

**Does it work without TIA Portal?**
The language server, `rung test` and `rung views --offline` work on any OS with an existing workspace (for example in CI). On Linux and macOS, rung syncs with the TIA Portal of a Windows PC or VM over ssh ([Linux and macOS](remote.md)).

**Does it keep up with a large project?**
Measured on a generated project of 1,287 objects (600 FBs, 300 FCs, 300 DBs, 50 UDTs, 20 tag tables of 100 tags) with TIA Portal V20 on a laptop:
- the first `rung pull` takes about 2½ minutes;
- `rung sync` with nothing to do takes about 7 s; the very first one takes about 45 s, because it reads every block's fingerprint once;
- under `rung watch`, a saved FB is in TIA Portal, compiled, and back in its file with TIA's errors on their lines in about 3 s (the first one after TIA Portal starts takes longer, while TIA warms up). A saved file goes straight to TIA Portal without looking through the rest of the project; callers and instance DBs compile again only when the block's interface changed;
- the language server loads the workspace in about a second and answers an edit in milliseconds;
- 50 test files run in 2 s.

TIA Portal answers one request at a time, so `rung watch` waits between passes twice as long as a pass takes: it uses at most a third of TIA Portal's time while you work in it. Your own file edits are sent at once.

**Which TIA Portal versions?**
V18, V19, V20 and V21. Pull, sync and compile are tested on a generated project of each. `rung init` picks the bridge from the project file (`.ap18`, `.ap19`, `.ap20`, `.ap21`).

- V18's Openness has no Unified HMI, PLC users, device scan or SIMATIC SD. rung says so when a command needs them.
- V19 has no SIMATIC SD, so blocks that would be `.s7dcl` stay SimaticML `.xml`. It cannot rename tag tables.

**What does it cost?**
Nothing for individuals, education, non-commercial open source and organizations with up to 3 people using it. The editor extensions, grammar and workspace format are MIT; the rung core is under the Business Source License 1.1, and every version becomes Apache-2.0 three years after its release. A larger company writes to rungprojectplc@gmail.com and we agree terms. See [Licence and terms](pricing.md).

**Is rung affiliated with Siemens?**
No. SIMATIC, TIA Portal and related names are trademarks of Siemens AG, used here only to describe compatibility.

**How do I read the command output?**

- `rung status` lists files edited on disk as `edited, not sent`, with the reason (writes off, a refusal, a conflict). Its synced count leaves them out.
- Compile reports leave out TIA Portal's closing summary and show messages about the whole PLC without a file.
- `rung test` failures name the test file and the case's line. Exit codes: 0 passed, 1 rung could not run, 2 a case failed, 3 no tests matched.
- Piping into a pager that quits early ends quietly.
