<!-- SPDX-License-Identifier: MIT -->
# rung test fixtures

Everything here is original content written for rung's tests. Never put real customer or employer projects into this folder.

- `scl/` — SCL, STL, DB and UDT sources imported into the fixture.
- `xml/Fx_LadInterlock.xml` — a small LAD FC in SimaticML (V20).
- `roundtrip-corpus/` — cases for `roundtrip-corpus.ps1` (see its help). `lad-number` edits a LAD FC mirrored as SIMATIC SD and checks that it keeps its block number. `lad-duplicate` copies a pulled LAD FC with a manual number and checks that `rung sync --preview` and `rung sync` refuse the copy before TIA Portal changes.
- `New-FixtureProject.ps1` — builds `%USERPROFILE%\rung-fixtures\RungFixture\RungFixture.ap20` (override with `RUNG_FIXTURE_DIR`).

```
powershell -ExecutionPolicy Bypass -File tools\fixtures\New-FixtureProject.ps1            # headless
powershell -ExecutionPolicy Bypass -File tools\fixtures\New-FixtureProject.ps1 -WithUserInterface -KeepOpen
```

The script writes `.rung-fixture` next to the project. The bridge accepts imports (`rung doctor --fixture`) only for projects carrying this marker. `fixture-manifest.json` lists the addresses that were created and anything the installed TIA version refused (for example software units or names with `/`).

Requirements: Windows PowerShell 5.1, TIA Portal V20 with Openness, membership in the local group **Siemens TIA Openness**.

For the nested start-value checks, generate a separate fixture with `-Name RungStartValues -Runnable -StartValues`. Set `RUNG_START_VALUES_PROJECT` to its `RungStartValues.ap20` and run `pnpm vitest run tests/e2e/start-values.e2e.test.ts`. Let rung open and release this fixture so the scratch check can use one headless TIA Portal instance. With `RUNG_E2E=1` it runs with the other live suites, on `%USERPROFILE%ung-fixtures\RungStartValues\RungStartValues.ap20` by default; run it while no fixture host is up, or it starts a second TIA Portal.

TIA Portal's Openness whitelist keeps one entry per file name, so a bridge built in a second checkout takes `rung-bridge-v20.exe`'s entry from the first. To test such a build without that, copy it next to itself under another name (with its `.exe.config`), register the copy with `tools\openness\Register-OpennessWhitelist.ps1 -Path <copy>`, and set `RUNG_BRIDGE` to it; the e2e suites use `RUNG_BRIDGE` when it is set.
