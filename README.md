<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="site/assets/logo-dark.png" />
    <img src="site/assets/logo-light.png" alt="rung" width="240" />
  </picture>
</p>

<p align="center">
  <a href="https://sa1ntsinner.github.io/rung/"><img src="https://img.shields.io/badge/website-rung-24292f?style=flat" alt="Website" /></a>
  &nbsp;
  <a href="https://marketplace.visualstudio.com/items?itemName=sa1ntsinner.rung-scl"><img src="https://img.shields.io/badge/vs%20code-install-1b7a45?style=flat" alt="Install for VS Code" /></a>
  &nbsp;
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-BUSL--1.1%20%2B%20MIT-24292f?style=flat" alt="License" /></a>
  &nbsp;
  <a href="CHANGELOG.md"><img src="https://img.shields.io/badge/changelog-0.3-24292f?style=flat" alt="Changelog" /></a>
</p>

Git can't diff a TIA Portal project, and testing a block takes PLCSIM or the machine. With rung:

- SCL in VS Code, Zed or Neovim, with go to definition, find usages and rename. LAD blocks come along as files that sync and run in tests.
- Save a block, and TIA Portal compiles it; its errors land on your line. Edits made in TIA Portal come back to the file.
- Blocks in git: diff a change, review it, merge SCL by line and LAD by network.
- Unit tests in YAML on your PC and in Linux CI, without a PLC or PLCSIM.
- Online from the editor: values beside each line, compare with the PLC, download.

```bash
code --install-extension sa1ntsinner.rung-scl
```

<p align="center">
  <img src="docs/media/sync.gif" width="100%" alt="A number changed in the file goes to TIA Portal and compiles; changed back in TIA Portal, it comes back to the file" />
</p>

<table>
  <tr>
    <td width="50%"><img src="site/assets/img/decl-table.jpg" alt="A block's declarations as a table, in TIA Portal's sections" /></td>
    <td width="50%"><img src="site/assets/img/values-code.jpg" alt="SCL code with the PLC's values beside each line" /></td>
  </tr>
  <tr>
    <td width="50%"><img src="site/assets/img/test-table.jpg" alt="A unit test as a table: set, run, expect" /></td>
    <td width="50%"><img src="docs/media/playground.gif" alt="A latch test passes, breaks and passes again in the browser playground" /></td>
  </tr>
</table>

TIA Portal still compiles, configures the hardware and downloads; rung drives it through Openness.

**Two ways to start**

- **Without TIA Portal**, on Windows, Linux or macOS: try a test in your browser on the [playground](https://sa1ntsinner.github.io/rung/#play), or open the [conveyor example](examples/conveyor) and run `npx -y @rung-plc/cli test` in it (Node.js 22 or later).
- **With your TIA project**: Windows, your own TIA Portal V18–V21 licence and Openness. Install the extension above and run **rung: Open TIA Project…**. Setting up Openness the first time means adding your Windows user to a group and signing in again; after that the first sync of a project takes a few minutes.

Stuck somewhere, or something does not work as you expected? Ask in [Discussions](https://github.com/sa1ntsinner/rung/discussions), open an [issue](https://github.com/sa1ntsinner/rung/issues/new/choose), or write to rungprojectplc@gmail.com.

## Setup

The extension from the install line above brings rung with it. Run **rung: Open TIA Project…** and pick your `.ap18`, `.ap19`, `.ap20` or `.ap21`. Your Windows user has to be in the group "Siemens TIA Openness"; `rung check` tells you what is missing.

<details>
<summary>Command line</summary>

```sh
npm i -g @rung-plc/cli                  # or a zip from the releases
rung init --project D:\TIA\Line3.ap20   # link this folder to the project
rung pull                               # blocks, types and tag tables as files
rung writes on                          # let your edits go to TIA Portal
rung watch                              # keep both sides in step
```

</details>

<details>
<summary>Zed, Neovim, Open VSX</summary>

The Zed extension and `rung.nvim` use the same language server. The VS Code extension is also on [Open VSX](https://open-vsx.org/extension/sa1ntsinner/rung-scl) for VSCodium and Cursor.

</details>

<details>
<summary>Coding agents</summary>

`rung setup` connects Claude Code, Codex, Cursor, Gemini CLI and others to rung's MCP server and skills. An agent may download and change live values as you can, unless you choose an [agent mode](docs/agents/modes.md) that restricts it. `RUNG_READ_ONLY` and read-only locks always win.

</details>

<details>
<summary>CI</summary>

```yaml
- uses: sa1ntsinner/rung@v1   # runs rung test; a failing step shows on its line in the pull request
```

Tests run on rung's simulator, so the runner needs no TIA Portal and can be Linux.

</details>

## What you get

1. Each block, data type and tag table is a file you can diff, review and keep in git.
2. When you save, TIA Portal compiles the block, and its errors appear on the line they belong to.
3. A change made in TIA Portal comes back to the file. If you both changed it, rung merges SCL by line and LAD by network.
4. You test in YAML: set the inputs, run cycles, expect the outputs. A debugger steps through SCL and shows why a value is what it is.
5. Online with an S7-1500, the editor shows live values beside the code and reads watch tables, alarms and the diagnostic buffer.

Full list and limits: [capabilities](docs/capabilities.md). Setup: [quickstart](docs/quickstart.md). Everything else: [docs](docs).

## Careful by default

Only Siemens Openness talks to TIA Portal. Deleting a file never deletes a block. [Downloads](docs/downloads.md) and live changes are started by you or your agent; an [agent mode](docs/agents/modes.md) restricts agents where you want that. `RUNG_READ_ONLY=1` and read-only locks always win and stop changes to the PLC and the project.

## Common questions

**Do I still need TIA Portal?**  
Yes, your own licensed TIA Portal V18, V19, V20 or V21 for sync, hardware and download. The language server, the simulator and `rung test` work without it.

**Does it run on Linux or macOS?**  
The editor and the tests do. Sync needs Windows; rung can reach a Windows PC [over ssh](docs/remote.md).

**CODESYS?**  
CODESYS V3.5 projects sync too, and TwinCAT 3 sources work with the editor and the tests.

## License

rung is free for individuals, education, non-commercial open source and organizations with up to three people using it. The source is open: the core is BUSL-1.1 and each release becomes Apache 2.0 after three years; the extensions, grammar, protocol client and file format are MIT. A larger company writes to [rungprojectplc@gmail.com](mailto:rungprojectplc@gmail.com) and we agree terms. More in [Licence and terms](docs/pricing.md).

<sub>rung is not affiliated with Siemens AG. TIA Portal and SIMATIC are trademarks of Siemens AG. Working on rung: see [CONTRIBUTING.md](CONTRIBUTING.md).</sub>
