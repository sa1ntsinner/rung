<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="site/assets/logo-dark.png" />
    <img src="site/assets/logo-light.png" alt="rung" width="240" />
  </picture>
</p>

Edit Siemens SCL in VS Code, run PLC unit tests offline, and review changes in Git. rung can mirror a TIA Portal project as files and keep them in sync.

[Install rung for VS Code](https://marketplace.visualstudio.com/items?itemName=sa1ntsinner.rung-scl)

## Open a folder of SCL files

Open a folder you trust and open a `.scl` file to see diagnostics as you type. In VS Code’s **Testing** view, run the folder’s YAML tests. Try it with the [conveyor example](examples/conveyor), or run a test in the [browser playground](https://sa1ntsinner.github.io/rung/#play).

Editing and tests work on Windows, Linux and macOS with just VS Code and the extension. They need no TIA Portal, PLC, PLCSIM or administrator rights.

## Mirror a TIA Portal project

On Windows with your own licensed TIA Portal V18–V21 and Openness, run **rung: Open TIA Project…**, choose **TIA Portal on this PC**, and select your project. rung pulls the project files and watches for changes. Turn on **Writes to TIA Portal** in the PLC view when you’re ready to send your edits back. See the [quickstart](docs/quickstart.md) for Openness setup.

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

Stuck somewhere, or something does not work as you expected? Ask in [Discussions](https://github.com/sa1ntsinner/rung/discussions), open an [issue](https://github.com/sa1ntsinner/rung/issues/new/choose), or write to rungprojectplc@gmail.com.

## Setup

The VS Code extension includes rung. For local TIA Portal sync, add your Windows user to the **Siemens TIA Openness** group and sign out and back in. The **Environment** view or `rung check` shows any remaining setup.

<details>
<summary>Command line</summary>

```powershell
npm i -g @rung-plc/cli                  # or a zip from the releases
rung init --project 'D:\TIA\Line3.ap20' # link this folder to the project
rung pull                               # blocks, types and tag tables as files
rung writes on                          # let your edits go to TIA Portal
rung watch                              # keep both sides in step
```

</details>

<details>
<summary>Zed, Neovim, Open VSX</summary>

The Zed extension and `rung.nvim` use the same language server. See [editor setup](docs/editors/README.md). The VS Code extension is also on [Open VSX](https://open-vsx.org/extension/sa1ntsinner/rung-scl) for VSCodium and Cursor.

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

Tests run on rung's simulator, so the runner needs no TIA Portal and can be Linux. With Node.js 22 or later, you can also run `npx -y @rung-plc/cli test` from the example folder.

</details>

## What you get

1. Each block, data type and tag table is a file you can diff, review and keep in git.
2. When you save, TIA Portal compiles the block, and its errors appear on the line they belong to.
3. A change made in TIA Portal comes back to the file. If you both changed it, rung merges SCL by line and LAD by network.
4. You test in YAML: set the inputs, run cycles, expect the outputs. A debugger steps through SCL and shows why a value is what it is.
5. Online with an S7-1500, the editor shows live values beside the code and reads watch tables, alarms and the diagnostic buffer.

See the [support draft](docs/support.md) for checked versions and workflows, or open the [documentation](docs/README.md).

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

<sub>rung is not affiliated with Siemens AG. TIA Portal and SIMATIC are trademarks of Siemens AG. [Website](https://sa1ntsinner.github.io/rung/) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)</sub>
