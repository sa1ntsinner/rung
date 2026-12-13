# Unit tests for SCL, LAD, FBD and STL blocks (`rung test`)

`rung test` runs unit tests for function blocks, functions and OB bodies in SCL, LAD, FBD and STL on rung's offline simulator. It needs no PLC and no PLCSIM licence, and it runs on Linux CI.

Changed a block and want to know what else the change changed? [`rung discover`](discovery.md) searches for an input sequence on which the old and the new version differ, and saves it as a test.

## Running tests

Run these examples from [examples/conveyor](../examples/conveyor). For the
last command, use a Git revision that contains the example.

```sh
rung test                       # all tests/**/*.test.yaml
rung test --filter conveyor     # path substring or exact block name (case-insensitive)
rung test --filter FB_Conveyor  # only tests for this block
rung test --filter "emergency stop" # only cases whose name contains "emergency stop"
rung test --case tests/conveyor.test.yaml#2   # exactly the third case (counting from 0)
rung test --junit report.xml    # JUnit XML for CI
rung test --strict              # a case that checks nothing fails (for CI)
rung test --json                # every result with the line of its case, of each failing step and of the step an error stopped in (VS Code's Testing view uses it)
rung test --coverage lcov.info  # which SCL lines ran (see Coverage)
rung test --against HEAD        # what behaves differently from the last commit
```

- `--filter` matches a path substring or the exact `block:` name, case-insensitively on every platform. Paths accept `/` or `\`. Otherwise it runs the cases whose name contains it (`--filter stuck`).
- `--case <file>#<n>` runs one case and nothing else. The file is still read and checked as a whole; the other cases do not run. A number past the file's cases, or a file that is not there, is an error, never "all cases". `--json` gives every case its `index` in the file.
- Exit codes: 0 all passed, 1 rung could not run, 2 a case failed, 3 no tests matched.

In GitHub Actions, `rung test` also writes each failure as an annotation on the line of its step, so it shows in the pull request. `uses: sa1ntsinner/rung@v1` runs it ([CI](ci.md)).

## Test file

```yaml
# tests/drives/motor.test.yaml
block: Fx_Motor          # FB: one instance lives through all steps of a case; FC: called every cycle
cycle: 10ms              # virtual cycle time (default 10ms)
cases:
  - name: starts, latches and stops
    steps:
      - set: { Start: true, SpeedSetpoint: 1500 }
      - cycle: 1                          # run one cycle (time advances by `cycle`)
      - expect: { Running: true, SpeedOut: 1500 }
      - set: { Start: false }
      - advance: 2s                       # run whole cycles for at least 2 s
      - expect: { Running: true }
      - set: { '"Fx_Global".Ready': true } # DB members and tags use their TIA names
      - expect: { Debounce.Q: false, Elapsed: "T#0ms" }
```

Every case needs a nonempty `name:`, unique within its file, and at least one step.

With several PLCs that each have a block of that name, say which: `plc: PLC_1` in the file, or keep the test under `tests/PLC_1/`. rung refuses to guess.

### Steps

| Key | Does |
|---|---|
| `set` | writes values before the step runs |
| `cycle: n` | runs n cycles; time advances by `cycle` each |
| `advance: 2s` | runs whole cycles for at least that long |
| `expect` | compares values after the step ran |
| `within`, `always`, `never` | check `expect` over time ([below](#over-time-within-always-never)) |

- One step may combine several keys: `- { set: { Start: true }, cycle: 1, expect: { Running: true } }`. They always run in the order `set`, `cycle`, `advance`, `expect`, whatever order you write them in. Unknown keys are refused.
- `advance` needs a unit (`200ms`, not `200`). It runs whole cycles, rounded up, at least one: at `cycle: 10ms`, `15ms` runs two cycles and `0ms` runs one.
- A step runs at most 10 000 000 cycles. `advance: T#1d` at the default 10 ms is 8 640 000. For longer times, set a longer `cycle:` at the top of the file.

### Setting values

- `set` writes inputs, statics, instance members (`Timer.PT`) or globals (`"DB".member`, `"Tag"`).
- Array elements: `'pts[2].x'` or `'grid[1,2]'`. Quote them inside `{ … }`.
- Arrays and structs are set element by element (`'Levels[1]'`, `Data.Cmd.Start`). Whole lists and maps are refused.
- The value must fit the variable: `true`/`false` for BOOL, a whole number within range for integer types (40000 is refused for an Int), numbers for reals, strings within their declared length.
- 64-bit integers (`LWord`, `LInt`, `ULInt`) past 2^53 are written as `16#…`, for example `'16#3075_0000_0000_0000'` (a CANopen word in an LWord's top word). rung refuses one a double cannot hold exactly, and a plain number past 2^53, which YAML may already have rounded.

### Expecting values

- Reals are compared with a small tolerance.
- TIME values accept the same durations as `advance` (`500ms`, `T#500ms`, `2s`).
- For an FC, expect the return value under the block's own name. IN_OUT parameters keep the value the FC wrote, as the caller's variable would.

### Cases that check nothing

Each name in an `expect:` counts as one check, also in a `within`/`always`/`never` step, however many cycles it runs. A `never` step with two names counts as two.

- A case without any check passes by running and says `(checks nothing)`. The totals say how many did.
- `--strict` fails those cases, so CI cannot report a test that only ran as one that checked behaviour.
- `--json`, the VS Code Testing view and `rung_test` give the count as `assertions`.

### Errors

A case that stops with an error (a misspelt name in a `set`, an instruction the simulator refuses) names the step: `step 2: Strat does not exist (did you mean Start?)`.

- `--json` gives that step and its line as `errorStep` and `errorLine`, so editors and GitHub annotations point at the step, not at the case.
- YAML errors in the file carry `errorLine` and `errorColumn` when the parser can place them.

### Testing an OB

For a cyclic OB, use `block: Main`.

- Each explicit `cycle` calls its body, with fresh TEMP memory, while global DB and tag memory persist within the case.
- Set and expect globals with quoted names: `{ '"Plant".Run': true }`.
- Each case starts with fresh simulator memory.

This tests the OB's logic. Startup order, interrupt scheduling, hardware I/O updates and safety execution are not reproduced, so an OB test does not validate them.

## From the machine: a recording as a test

In VS Code's Live Values, pin an FB's inputs and outputs through its instance DB (`"Conveyor_DB".Start`, `"Conveyor_DB".Motor`) and let the machine run. *Export Recording as Test…* writes `tests/<FB>.recorded.test.yaml`: a step at each change of the inputs that sets what changed, runs as long as the machine ran until the next change and expects the outputs as they were just before it (settled, not at a cycle the PLC and the simulator count differently). From the start of the recording (the last ten minutes) or a bookmark. What the machine did yesterday becomes a test that fails when the code stops doing it.

## Over time: within, always, never

Many requirements are about time: the motor runs no later than 2 s after start, the alarm holds for 5 s, the valve never opens while stopped. A step with `within`, `always` or `never` checks its `expect:` as things are when the step starts, then after every cycle for that long (after a `set:`, run a `cycle: 1` first when the outputs must already follow it):

```yaml
      - { within: 2s, expect: { Motor: true } }      # true at some cycle within 2 s (then the next step)
      - { always: 5s, expect: { Alarm: true } }      # true after every cycle for 5 s
      - { never: 3s, expect: { Valve: true } }       # not once in 3 s
```

With several names in `expect:`, all must match in the same cycle. `within` waits for all of them at once; `always` requires all of them after every cycle; `never` requires that they never all match at the same time. For example, `never: 3s` with `expect: { Valve: true, Stopped: true }` forbids that combination, while either value alone may be true.

A failure says when: `step 4: Fault expected true got false (within 1s: not reached)`, `(always for 3s: broken after 2.01 s)`, `(never for 3s: happened after 2.01 s)`. `within` ends its step as soon as the expectation holds, so the next step starts from that cycle.

## What a change does to behaviour

A text diff shows what changed in the code. `rung test --against <git revision>`
runs today's tests on both versions and lists each case with different
observed values. For example, remove `OR #Fault` from the motor condition in
the conveyor example and compare it with a commit that still has the condition:

```
rung test --against main
behaviour against main (5 cases):
  tests/conveyor.test.yaml: a contactor that does not answer within 2 s is a fault until reset (passed then, failed now)
     step 6: Motor FALSE → TRUE (first of 4 differences)
1 case has differences in observed values, 4 have no differences in the observed values
1 case(s) changed test verdict.
```

`--json` gives every difference, for a pull request comment or a review page.

## Stubs

What the simulator does not model (communication, diagnostics, data logging, motion, technology objects, a block the workspace does not have) stops a test with its name. Before running a file, rung lists the missing stubs in its block’s call graph, including calls through other workspace blocks; a stubbed block ends that search. A test can stand in for it with `stubs:`, a map from the name to the values its outputs start with:

```yaml
block: Fx_Reader
stubs:
  RDREC: { VALID: false, BUSY: false, ERROR: false, STATUS: 0, LEN: 4 }
  MB_CLIENT: { DONE: false, BUSY: false, ERROR: false }
  Lib_Filter: { Out: 0.0 }        # an FB the workspace does not have
  Fx_Log: { RET_VAL: 0 }          # an FC: its return value and outputs
  '"Axis_1"': { StatusWord: 0 }   # a technology object, with its quotes
  '"Rack~Gateway"': 257           # a hardware identifier: the number the device configuration gives it
cases:
  - name: reads a valid record
    steps:
      - set: { start: true }
      - cycle: 1
      - expect: { rd.REQ: true, rd.INDEX: 1 }   # what the block passed to the stub
      - set: { rd.VALID: true }                 # what the stub gives back from now on
      - cycle: 1
      - expect: { value: 4 }
```

- **An FB** named there (a system FB, a user FB, one the workspace does not have) runs no code. A call puts its arguments into the instance (`rd.REQ`), and its outputs keep what they hold: the stub's values first, then what a step `set`s (`rd.VALID`). Its instances in the block under test, in the blocks it calls and in instance DBs are all stubs.
  - For a type without an exported interface, a call argument, an SCL assignment or a test's `set` can create a member. Give a member that the code reads before any of these a start value in the stub.
  - Arguments with `:=` are inputs.
- **An FC or instruction** named there returns `RET_VAL` from the stub, or else 0 (for a workspace FC: its type's default). It writes the outputs the stub names; an output it does not name keeps the caller's value.
- **A technology object**, named with its quotes, can be called like an FB instance. The call stores named inputs in the stub, so a test can check them with `expect` (for example `'"Controller".GAIN'`). Its members can also be read or set, such as `'"Axis_1".StatusWord'`.
- **A data block the workspace does not have** (often a library or system FB's instance DB that was not exported, such as a PID's), named with its quotes, has the members the stub names, readable and settable (`'"Pid_Steer".ER'`). Without a stub the error says how to give one.
- **Program_Alarm** needs no stub: a call keeps its arguments in the instance, so a test can expect the alarm's signal (`faultAlarm.SIG: true`); Error and Status stay FALSE and 0. A stub of its own replaces that.
- **A hardware identifier** (`"Rack~Gateway"`, a system constant) has no value offline. The test gives it one, a number, where the code passes it on (to a stubbed RDREC, for example).
- **Only what is named is stubbed.**
  - `rung test` prints once per file what the stubs stood in for (`stubbed: RDREC ×2, MB_CLIENT`), and marks a stub of code the simulator could run itself ("replaces code the simulator runs"). This is allowed, to test one unit alone.
  - A stub the cases never called gets a warning: a typo, or code they do not reach. This warning is suppressed when a case stopped with an error.
  - Refused like the rest of the file: a name nothing in the workspace calls or declares (with the closest one), a member a known type does not have, a value its declared type cannot hold, and the block under test itself.

## Debugging a case

A case runs in the debugger like a program.

- **Start it**: in VS Code, *Debug Test* in the Testing view or the gutter of a case. In Neovim, `:Rung debug`. `rung debug` is the Debug Adapter Protocol server behind both, for nvim-dap and other editors (launch with `test`, `case` from 0, `stopOnEntry`).
- **Breakpoints** in the SCL blocks the case calls, also with conditions such as `#speed > 100`. A breakpoint on a line without a statement (`ELSE`, `END_IF`) moves to the next statement. One on a declaration is marked as not stopping.
- **Stepping**: over, into and out of calls. *Step Out* in the block the test calls goes on to its next cycle. LAD/FBD networks run without stopping inside them.
- **Stepping back**: *Step Back* and *Reverse Continue*. A case is deterministic (its inputs come from the steps, its time from its cycles), so rung runs it again from the start to the statement before.
- **Values**: the block's variables, the data blocks and expressions in the Debug Console. While stopped, the values of `#names` show beside the code, and the stopped event shows the virtual time of the cycle.
- **Changing values** while stopped: the change stays when you step on. Values are checked like a test's `set:`, so a number out of range, text into a number or a whole structure is refused.
- **A failing case** stops before it ends, with the reason: where the failed expectation's values are (after the cycles before its step), or at the statement that raised an error.

### Why?

While stopped, right-click a variable (or select a name in the code) and pick *Why?*. In Neovim: `:Rung why`. rung shows:

- the statement that last wrote it, with the time of that cycle;
- the values its operands had just before it ran, each explained in turn, three levels deep;
- the IF or CASE branch that made it run, with that condition's value.

A value no statement wrote says so: an input the test set, a start value, or something a call wrote inside. The writes are found by where the value lives, so `"Pump_DB".Running` and `#Running` inside the FB are the same value.

The copy button on the view puts the answer on the clipboard as Markdown, each statement with its file and line, for a report or a ticket.

## Recording expectations

Writing `expect:` by hand means knowing the values first. *Record Expectations* (right-click in a test file, on a step with `cycle:` or `advance:`) runs the case, lists the block's outputs and statics after that step, and writes the ones you pick into the step's `expect:`. Nothing is written that you did not pick; a value that differs from the one already expected is shown with both. `rung test --case <file#n> --json --observe` gives the same values to scripts and other editors.
## Coverage

`rung test --coverage lcov.info` also writes which SCL lines the cases ran, as an lcov file for CI tools (Codecov, GitLab, SonarQube), and prints how much of the program ran. Every block the simulator can run counts, tested or not: a block no test calls shows as not run. In VS Code, *Run with Coverage* in the test explorer marks the lines in the editor and fills the Test Coverage view. Lines, not branches: an IF counts as run when its condition was evaluated; the lines inside show whether its branches ran. LAD, FBD and STL blocks and DB start values are not counted.

## What the simulator covers

- SCL statements: assignment (also `a := b := 0;`), IF/ELSIF/ELSE, CASE (lists, ranges), FOR/WHILE/REPEAT with EXIT/CONTINUE, RETURN, REGION, GOTO to a label.
- Expressions with SCL precedence, integer vs. real division, typed literals (`16#FF`, `T#1s`, `DINT#5`); integers wrap around on overflow like on an S7-1500 (32767 + 1 = -32768 in an Int).
- REAL literals, arithmetic intermediates, conversions and storage use IEEE single precision in both dialects; LREAL keeps double precision. REAL/LREAL to integer conversions and ROUND use half-to-even in Siemens sources (`.scl`, `.db`, SD/SimaticML), half-away-from-zero in IEC sources (`.st`, TwinCAT POUs). IEC BOOL-to-STRING uses `TRUE`/`FALSE`; numeric string conversions accept `16#`, `8#`, `2#`, type prefixes and `_` separators.
- 64-bit integers (LINT, ULINT, LWORD) bit for bit, or not at all: arithmetic, AND/OR/XOR/NOT and shifts are computed exactly and cut to the width of the type (SHL of an LWORD by 64 is 0). The simulator holds a value exactly up to 2^53, and beyond that only where a double holds it (2^63, 16#FF00_0000_0000_0000). A result or a literal it cannot hold exactly (2^53 + 1, NOT 0 of an LWORD, `LWORD#16#FFFF_FFFF_FFFF_FFFF`) stops the test with the value instead of losing its low bits.
- TwinCAT / CODESYS structured text: PROGRAMs, FBs with METHODs and `THIS^`, PROPERTYs (GET and SET, each with its own locals), ACTIONs, enumerations (`E_State.Idle`, `E_State#Idle`, bare `Idle`), `POINTER TO` with `ADR` and `^`, `REFERENCE TO` with `REF=`, bit reads and writes (`word.3`; SCL uses `word.%X3`). IEC DWORD shifts use the count modulo 32, as on the recorded CODESYS simulation target (over-width shifts are target-dependent); Siemens shifts keep the full count.
- `x AT y`: the two variables are one memory, laid out as in a block with standard access (big-endian, BOOLs packed into bytes, anything wider than a byte on an even byte), so an Array of Byte seen as DWords reads what was written through the bytes. Characters of a string by index (`#s[2]`). A type with no byte layout in the simulator (VARIANT, an FB instance) stops the test with its name.
- User FBs (single and multi-instance), FCs, global DBs (including UDT members and start values), PLC tags.
- IEC standard FBs with virtual time: TON/TOF/TP (and `_TIME`/`_LTIME`), CTU/CTD/CTUD, R_TRIG/F_TRIG, SR/RS; standard functions (LIMIT, MIN/MAX, SEL, MUX, math, shifts, `*_TO_*` conversions; strings: CONCAT, LEN, LEFT, RIGHT, MID, FIND, DELETE, INSERT, REPLACE).
  - ROL/ROR rotate within the operand's width, with counts modulo that width. EXPT accepts numeric operands and returns floating point (LREAL for IEC sources); zero to a negative power is refused because its result is platform-dependent. Negative bases with fractional exponents give NaN; Siemens also gives NaN for nonpositive bases with REAL/LREAL exponents.
  - IEC counters accept `RESET`/`LOAD` (Siemens uses `R`/`LD`); IEC SR/RS accept `SET1`/`RESET` and `SET`/`RESET1`. CTU counts past PV; IEC CTD stops at zero, and simultaneous CTUD edges cancel. IEC string edges follow the corpus: INSERT at P = 0 prepends, DELETE past the end preserves the input, REPLACE at P = 0 prepends, FIND of an empty search returns 0. Siemens string checks are unchanged.
- System instructions, as the TIA Portal help describes them:
  - `SWAP` of a WORD, DWORD or LWORD (an integer of that width bit for bit; an LWORD result a double cannot hold, see above, stops the test).
  - `RD_SYS_T` and `RD_LOC_T` into a DTL, DT or LDT. The virtual clock starts at 2024-01-01 00:00:00 (a Monday) and runs with the virtual time; it has no time zone, so both read the same. `RUNTIME`: the virtual seconds since the last call with the same MEM (code takes no time, so 0 within one cycle).
  - `T_DIFF` of two DTL, DT, LDT, TOD or LTOD; `T_ADD` and `T_SUB` of a TIME to a TIME, LTIME, TOD, LTOD, DT, LDT or DTL. A DTL nobody set is DTL#1970-01-01-00:00:00.
  - `IS_ARRAY`, `CountOfElements`, `LOWER_BOUND`, `UPPER_BOUND`; `MOVE_BLK`, `UMOVE_BLK`, `FILL_BLK`, `UFILL_BLK` element by element (structures are copied).
  - `HTA` (the bytes of IN as hex digits, most significant first), `Strg_TO_Chars` and `Chars_TO_Strg`; instructions with the type in their name, as V15 projects write them (`CEIL_DINT`, `ROR_DWORD`, `CONCAT_STRING`, `LIMIT_INT`), run as the instruction they name.
  - `VAL_STRG` in decimal notation: right-aligned in SIZE characters (SIZE 0: as many as needed), PREC decimals (an integer gets its decimal point PREC places from the right), FORMAT's separator and sign bits.
  - VARIANT and ARRAY[*] parameters (inputs, outputs and in/outs) are bound to the caller's variable by its place (it stays bound when the structure or array around it is assigned anew during the call) and know its declared type: `TypeOf` and `TypeOfElements` compared with a data type (`TypeOf(#in) = Int`, `TypeOfElements(#a) = "UDT_X"`, `CASE TypeOf(#in) OF Int: …`) or with each other, `VariantGet`, `VariantPut`, `MOVE_BLK_VARIANT` (SRC_INDEX and DEST_INDEX count from 0 whatever the low bound; a variable that is no array is one element; returns 0), `CountOfElements`, and `IS_NULL` / `NOT_NULL` of a REF_TO or VARIANT.
  - `READ_LITTLE`, `WRITE_LITTLE`, `READ_BIG` and `WRITE_BIG` transfer one elementary value to or from a BYTE array. `Serialize` and `Deserialize` also handle arrays and structures with the S7 standard byte layout, using a BYTE or CHAR buffer. `POS` counts bytes from zero regardless of the array's lower bound, and advances after a successful transfer. The return value is a signed `Int`. The simulator uses zero for padding bytes.
  - Where the PLC's result is not modelled, the test stops and says why instead of guessing: a TIME beyond ±24 days, a TOD past midnight, overlapping or too long block moves, VAL_STRG into the middle of a string or wider than SIZE, an ARRAY of BOOL for CountOfElements, TypeOf of an ARRAY (use TypeOfElements), copies between two data types, multi-dimensional arrays for MOVE_BLK_VARIANT.
- LAD blocks mirrored as SIMATIC SD (`.s7dcl`): each network becomes the same graph of parts and wires TIA Portal keeps in SimaticML and runs through the same translation, so everything listed below for SimaticML runs in SD too (edge contacts and coils, P_TRIG, SR and RS, ENO, branches); the same tests give the same results on TIA Portal's SD and SimaticML exports of one block. A block with anything else is refused with the element as SD writes it.
- LAD and FBD blocks kept as SimaticML (`.xml`: every LAD block with network titles or comments, and every FBD block), read network by network from TIA Portal's export: contacts (negated, P and N edge contacts), coils (negated, set, reset, P and N coils), P_TRIG/N_TRIG, NOT, parallel branches and branches that split, FBD AND/OR/XOR with negated inputs, SR and RS, comparisons, IN_RANGE/OUT_RANGE, MOVE, ADD/SUB/MUL/DIV/MOD/NEG, ABS/SQRT/SQR/LN/EXP and the trigonometric functions, MIN/MAX/LIMIT/SEL, SHL/SHR, CONVERT/ROUND/TRUNC/CEIL/FLOOR, INC/DEC, IEC timers, counters and triggers, and calls of FBs and FCs with EN and ENO. Where a branch splits, the power flow is taken once, as the PLC does. A network with anything else is refused with the network and what it holds.
  - SCL and STL networks inside such a block run too, in network order and in the block's own variables. An SCL network's text is rebuilt from TIA Portal's tokens and joins the block's SCL. An STL network runs through the STL interpreter below. STL blocks TIA Portal keeps as SimaticML run the same way, network by network.
  - STL in SimaticML: TIA Portal names some instructions differently there (`=` is `Assign`, `+` is `ADD`); an instruction the interpreter does not run is refused by its name before the block runs. A logic string still open at the end of an STL network other than the last is refused: on the PLC it goes on in the next network, which may be LAD or SCL.
  - The operands of SCL and STL networks are references for the editor and the call graph, like those of LAD and FBD networks.
- STL blocks (`.awl`), interpreted with the status word (RLO, /FC, OR, the nesting stack) and the two accumulators as the S7-300/400 STL reference manual describes them. This is checked by unit tests (truth tables, accumulator widths, timer timing, calls), not against a PLC. Their operands are references for the editor and the call graph too (`T #x` and `=` write, `CALL "FC"` calls).
  - Bit logic: `A`, `AN`, `O`, `ON`, `X`, `XN`, `O` without an operand, `A(`, `AN(`, `O(`, `ON(`, `X(`, `XN(`, `)` (at most 7 levels), `NOT`, `=`, `S`, `R`, `SET`, `CLR`, `FP`, `FN`.
  - As in the manual, `O` with an operand ORs it with the result so far: `A a; O b; A c; = q` is (a OR b) AND c. Only `O` without an operand puts AND before OR: `A a; A b; O; A c; = q` is (a AND b) OR c.
  - A network does not end a logic string: it goes on in the next network, as on the PLC.
  - Load and transfer: `L`, `T` of Byte, Word, Int, UInt, DWord, DInt, UDInt, Real, Time, TOD and S5Time variables and constants (`5`, `L#70000`, `16#FF`, `W#16#1234`, `1.5`, `T#2s`, `S5T#2s`). L clears ACCU1 first, so an Int of -1 is 16#0000FFFF until `ITD`.
  - Accumulator: `+I`, `-I`, `*I`, `/I`, `+D`, `-D`, `*D`, `/D`, `+R`, `-R`, `*R`, `/R`, `+` of a constant (`+ 5` to the low word, `+ L#70000` to the double word), `ITD`, `DTR`, `RND` (half way to the even number), `TRUNC`, `CAW`, `CAD`, `TAK`; compares `==I`, `<>I`, `>I`, `<I`, `>=I`, `<=I` and the same for D and R.
  - Jumps and ends: `JU`, `JC`, `JCN` to labels (RLO = 1 afterwards, jump or not), `NOP`, `BE`, `BEU`.
  - Timers: `SD`, the S5 on-delay timer, on a PLC tag of type Timer (%T), with its S5TIME from a constant, a Word (time base and BCD) or an S5Time variable, on virtual time; `A`, `AN`, `O`, `ON` read its status.
  - Calls: `CALL "FB", "Inst_DB"`, `CALL #multiInstance` and `CALL "FC"`, each with a parameter list (`IN := …`, `OUT := …`, and `RET_VAL := …` for an FC). They take the simulator's normal call path, so a stub stands in for the called block as in SCL. A call ends the logic string (/FC and OR are 0 afterwards, the RLO is kept).
  - Operands: locals, DB members, PLC tags, and absolute addresses (`%I0.0`) that have a PLC tag; an FC's `#RET_VAL` is its return value. Local data bits (`L 0.0`) in a block that declares no temporary variables (where there are some, they share the local data and the bit is refused).
  - `SAVE` puts the RLO into BR; BR at the end of an FC is its ENO (TRUE when nothing cleared it), which the FC's test can expect: `expect: { ENO: false }`. The same holds for `ENO := FALSE;` in an SCL FC.
  - A `CALL` of a block nothing describes (a library FC the workspace does not have): the parameters its stub names are outputs (`stubs: { POW: { y: 1000.0 } }`), the others inputs.
  - Refused before the block runs, with the list: everything else (PUSH/POP, local data bytes and words such as `LW 2`, OPN and absolute DB addresses, AR1/AR2, indirect addressing, pointers, a call of a block by number such as `CALL FB 10, DB 10`, UC/CC, and any instruction that reads CC0, CC1, OV, OS or BR). Refused when reached, where the manual leaves the result open: a compare inside a running logic string (start the string with it or put it in `A( … )`), a jump or a CALL inside `A( … )`, `X` right after `O` without an operand, and `NOT` while an AND before OR is pending.

IEC FB inheritance (`EXTENDS`) shares inherited variables and their start values across all levels. Calling a child runs its body; `SUPER^()` runs the parent body on that same instance. Inherited methods are available, `SUPER^.Method()` calls the parent version, and `THIS^` refers to the child instance. Method locals can shadow instance variables; an invalid redeclaration of inherited storage keeps the parent variable and type.

## What it does not do

It is a logic simulator, not an emulation of the S7-1500 runtime. Use it for logic regression tests; check timing and hardware behaviour in PLCSIM or on the machine.

- No other system instructions: communication (TSEND, TRCV, MB_CLIENT), motion and technology objects, diagnostics (RDREC, WRREC), data logging, `S_CONV`, `STRG_VAL`, `T_CONV`, `T_COMBINE`, and VAL_STRG in exponential notation. They stop the test with their name; a [stub](#stubs) can stand in for them.
- No GRAPH blocks, and no STL beyond the instructions above.
- No OB scheduling or interrupts, and no pointer arithmetic.
- Timing is exactly the virtual cycle you configure.
