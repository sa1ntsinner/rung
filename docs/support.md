# Support

The table describes the evidence available for rung 0.3.8. Most cells link to
the test, fixture, measurement or release behind them.
**Supported** covers the workflow and environment named in the cell.
**Preview** means the workflow exists but has less evidence, such as a build
or a test against a stand-in. **Not supported** marks a known limit. A dash
means the row makes no claim in that column.

| Area | Supported | Preview | Not supported |
|---|---|---|---|
| TIA Portal V18 sync | — | Init, pull, sync and compile through V18 Openness. [0.3.2, 2026-10-21](../CHANGELOG.md#032--2026-10-21) describes the adapter. The published evidence gives no V18 fixture run. | SIMATIC SD, Unified HMI, PLC users, reachable-device scans and library documents in V18 Openness. |
| TIA Portal V19 sync | Pull, sync and compile on generated projects. [0.3.0, 2026-10-21](../CHANGELOG.md#030--2026-10-21). | Recovery under interrupted sync and the V19 online address flow. The [October 2026 address check](evidence.md#tia-portal-without-window-measured) ran on V20 and V21. | SIMATIC SD. V19 keeps these blocks as SimaticML. |
| TIA Portal V20 sync | Pull and two-way sync on the generated `RungFixture`, including recovery under interruption. [Fixture](../tools/fixtures/README.md), [pull suite](../tests/e2e/pull.e2e.test.ts), [sync suite](../tests/e2e/sync.e2e.test.ts), [October 2026 soak](evidence.md#sync-under-interruption). | Object kinds outside the fixture and untested updates. | Opening projects protected by project user management in background TIA Portal. |
| TIA Portal V21 sync | Pull, sync and compile on generated projects. [0.3.0, 2026-10-21](../CHANGELOG.md#030--2026-10-21). | The wider project and interruption coverage shown for V20. | Opening projects protected by project user management in background TIA Portal. |
| SCL, DB, UDT and tags | Offline editing and TIA V20 source round trips for the fixture forms. [V20 adapter suite](../bridge/tests/Rung.Bridge.V20.IntegrationTests/AdapterTests.cs), [start-value suite](../tests/e2e/start-values.e2e.test.ts), [fixture sources](../tools/fixtures/scl), [0.3.7, 2026-12-09](../CHANGELOG.md#037--2026-12-09). | Unchecked vendor objects and source forms. | Editing protected block bodies. When TIA text loses start values, rung keeps the object in XML. |
| LAD as text | V20 LAD sync and merging by network with `Fx_LadInterlock`. V20 TIA/PLCSIM checks for the two LAD blocks in the simulator corpus. [LAD suite](../tests/e2e/lad-merge.e2e.test.ts), [fixture](../tools/fixtures/xml/Fx_LadInterlock.xml), [2026-10-06 comparison](evidence.md#the-simulator-against-an-s7-1500-runtime). | Other LAD instructions and export forms beyond the corpus. | Editing the ladder graph in rung. |
| Simulator and YAML tests | Offline tests for the SCL/LAD subset in the V20 comparison and the SCL cases replayed from V21. Shared IEC instructions in the CODESYS SP22 corpus. [2026-10-06 and 2026-12-05](evidence.md#the-simulator-against-an-s7-1500-runtime), [IEC corpus](evidence.md#the-simulator-against-codesys). | FBD/STL simulation beyond the unit-test coverage. | Hardware I/O, interrupts and OB scheduling. [Simulator limits](testing.md). |
| Debugger | Offline test stepping, including step back. [DAP tests](../packages/cli/test/debug.test.ts), [Neovim DAP check](../editors/neovim/tests/dap.lua), [0.3.0, 2026-10-21](../CHANGELOG.md#030--2026-10-21). | Zed debugger integration. | Breakpoints and stepping on a running PLC. |
| Discover, Why and Impact | Offline discovery against a Git revision, source-level explanations and interface impact for the tested cases. [Discover](../packages/cli/test/discover.test.ts), [Why](../packages/cli/test/why.test.ts), [Impact](../packages/cli/test/impact.test.ts). | The live-value part of Why on physical PLCs. | Proving that two programs behave identically on all inputs. |
| Online read | S7CommPlus TLS read on PLCSIM Advanced 7.0 (CPU 1516, FW 2.9) and reads on a real S7-1500. [2026-10-10 measurements](evidence.md#online-through-s7commplus-measured), [online docs](online.md), [0.3.0, 2026-10-21](../CHANGELOG.md#030--2026-10-21). | Other CPUs and firmware, Web API on physical PLCs, and protected S7-1500 PLC user/password flows. | Untagged absolute memory and process-image addresses through S7CommPlus. |
| Online write and download | Confirmed scalar modifies and RUN/STOP on PLCSIM Advanced. Download, download in RUN and DB reinitialisation checks on S7-PLCSIM V20. [2026-10-10 measurements](evidence.md#online-through-s7commplus-measured), [PLCSIM download suite](../tests/e2e/plcsim.e2e.test.ts). | Writes and downloads to physical PLCs. | Writes through force tables. |
| Hardware, library, alarms and technology | V20 hardware inventory and network mirror in the [adapter suite](../bridge/tests/Rung.Bridge.V20.IntegrationTests/AdapterTests.cs). | Wider catalogue edits and the library, alarm-text and technology workflows. Coverage includes [plan and package tests](../bridge/tests/Rung.Bridge.Core.Tests), [V20 alarm and technology fixtures](../bridge/tests/Rung.Bridge.Core.Tests/Fixtures) and the [0.3.0 scope, 2026-10-21](../CHANGELOG.md#030--2026-10-21). | Editing WinCC screens or safety programs. |
| CODESYS | Background mirroring and edits to checked POUs, DUTs and GVLs, plus compile, download and monitoring in CODESYS simulation. [CODESYS suite](../tests/e2e/codesys.e2e.test.ts), [fixture generator](../tools/fixtures/codesys/new_fixture.py), [0.1.0, 2026-10-03](../CHANGELOG.md#010--2026-10-03-pre-release). | Other profiles and physical controllers. | Mirroring visualization, task configuration or device editing. |
| TwinCAT | Offline language-server features for Structured Text in `.TcPOU`, `.TcDUT` and `.TcGVL`. [TwinCAT tests](../packages/lsp/test/twincat.test.ts), [fixtures](../packages/lsp/test/twincat), [0.3.3, 2026-10-22](../CHANGELOG.md#033--2026-10-22). | Simulation of larger TwinCAT projects beyond the tested IEC features. | A TwinCAT bridge, XAE builds or activation from rung. |
| VS Code, Zed and Neovim | VS Code on Windows for editing and offline tests, including the packaged [golden check](../editors/vscode/test-e2e/golden) and [fixture](../tools/fixtures/vscode-golden). [Neovim 0.11.4 on Linux](../.github/workflows/ci.yml) for the workflows in the [headless suite](../editors/neovim/tests). | Zed has [build and task checks](../tests/editors/zed.test.ts). VS Code versions and operating systems beyond the packaged check. | — |
| MCP and agent plugins | MCP over stdio on the [protocol scenarios](../packages/mcp/test/stdio-scenarios.test.ts) and [tool tests](../packages/mcp/test/tools.test.ts). | Setup and plugin packaging have [fixture tests](../packages/cli/test/setup-agents.test.ts) and a [release packaging test](../tests/plugin-release.test.ts). End-to-end coverage varies by agent host. | PLC mutation through MCP tools. |
| Linux and macOS via SSH | Offline CLI on Linux in [CI](../.github/workflows/ci.yml). | TIA sync through a Windows SSH host from Linux or macOS. The [CLI tests](../packages/cli/test/cli.test.ts) use a stand-in for SSH, and [0.3.0](../CHANGELOG.md#030--2026-10-21) describes the editor flow. macOS offline tooling has no equivalent CI job. | Local TIA Openness on Linux or macOS. Opening a TIA window through the SSH session. |

## Proposed version policy

- **TIA Portal.** For V18, V19, V20 and V21, run pull, edit/sync and compile
  on the latest available Siemens update for each major before release. On
  V20 also run the interruption, LAD and start-value suites. Record the
  exact update, fixture and result for each major. Keep older updates at
  Preview unless checked separately.
- **Windows.** Run the Windows release and editor check on Windows 11 x64,
  using a version supported by the installed TIA update. Record the Windows
  edition and build. List any older Windows version only after checking it.
- **VS Code.** Run the packaged offline fixture on 1.101.0, the minimum in
  the extension manifest, and the stable version selected for the release.
  Record both versions and pin the stable check in CI.
- **Node.js.** Run the CLI checks on the latest patches of Node 22 and 24
  on Windows and Linux, plus Node 22.13.0 as the proposed minimum supported
  patch. Record the Node version embedded in the Windows executable.

Record release checks in [Evidence](evidence.md). The version policy above is
still a proposal.
