# CI for PLC projects with rung

Two kinds of jobs:

1. **Anywhere (Linux or Windows, no TIA Portal):** the workspace is plain files, so parsing, unit tests and policy checks run on any runner.
2. **Trusted Windows host with TIA Portal** (self-hosted runner): syncing with TIA Portal and compiling there. Never run untrusted pull-request code on this machine.

## Unit tests (GitHub Actions)

```yaml
name: plc
on: [pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: sa1ntsinner/rung@v1        # rung test on the offline simulator
        with: { junit: plc-tests.xml }   # optional: dir, filter, version (default: the latest release)
```

A failed expectation appears in the pull request on the line of its step in the test file (`rung test` writes GitHub annotations whenever it runs in GitHub Actions, with or without this action). Other CI systems read the JUnit file.

## GitHub Actions example with review and compile

```yaml
name: plc
on: [pull_request]
jobs:
  checks:                      # any runner
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npm install -g @rung-plc/cli@0.3   # the CLI for any OS (Node.js 22+); pin the version you tested with
      - run: rung lint
      - run: rung test --junit plc-tests.xml
      - run: rung review --base origin/main > review.md
      - uses: actions/upload-artifact@v4
        with: { name: plc-review, path: "review.md\nplc-tests.xml" }

  compile:                     # trusted host with TIA Portal V20
    if: github.event.pull_request.head.repo.full_name == github.repository
    runs-on: [self-hosted, windows, tia-v20]
    steps:
      - uses: actions/checkout@v4
      - run: rung writes on      # the workspace is bound to the CI copy of the project; a fresh checkout starts with writes off
      - run: rung sync
      - run: rung status
```

`rung lint [dir] [--file f]... [--json] [--max-warnings n]` runs the language server's checks without an editor or TIA Portal. Repeat `--file` to select files; `--json` returns structured diagnostics. Errors exit with code 1; warnings alone exit with code 0, unless there are more than `--max-warnings` (`--max-warnings 0` fails on any). The last line counts errors, warnings and notes. Run it alongside `rung test` on any CI runner.

The following Siemens SCL checks also appear in editor Problems.

| Code | What it flags |
| --- | --- |
| `RESERVED_PARAMETER` | `EN` or `ENO` declared as a block parameter, regardless of case. Rename the parameter. Quoted names and OB parameters generate warnings. |
| `EN_ARGUMENT` | An `EN :=` argument in a call. Use `IF` to call conditionally. Unquoted arguments to resolved FCs generate errors. Other cases generate warnings. |
| `DIVISION_BY_ZERO` | A divisor that evaluates to zero, such as `x / (1 / 159)`. Floating-point arithmetic, named constants with literal values and mixed-width integer arithmetic generate warnings. |

`rung review` writes an offline change report from the files and git ([review](review.md)). It does not run tests or compile. Fetch the base branch before reviewing it (`fetch-depth: 0` above).

`rung sync` exits with code 2 on a conflict, a refused import, a compile error or another warning, so the job fails.

## Merging branches

Two people who each declare a variable in the same VAR section, or each write a test case, get a conflict from git's line merge, although both changes belong in the file. `rung merge-driver` merges SCL, DB, UDT and test files as git does, except that it keeps both additions in those two cases; anything else both branches changed is still a conflict with the usual markers. `rung init` writes the attributes into `.gitattributes` (`*.scl merge=rung`, likewise `.db`, `.udt`, `.test.yaml`); each clone turns the driver on once:

```
git config merge.rung.driver "rung merge-driver %O %A %B %P"
```

Without that setting git merges these files as text, as before.
