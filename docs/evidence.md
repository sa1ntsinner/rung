# Evidence

What has been measured, and what it does and does not show.

## TIA Portal without window, measured

Measured in October 2026 on a laptop with TIA Portal V20 and a small test project.

| Operation | Time |
|---|---|
| Start TIA Portal without a window and open the project | 10 to 20 s |
| Attach to a TIA Portal already running without a window | under 0.1 s |
| `rung pull` with TIA Portal already running | about 1 s |
| Open in TIA Portal (move the project into a window) | about 30 s |
| Back to the background after closing the window | 15 to 17 s |

Two commands started at the same time shared one background TIA Portal, and it closed by itself when idle. These times hold for that project and PC; yours will differ.

Going online at another address: V20 refuses an address that is not in the project, so rung changes the project's address through `network.yaml` and sync, which worked with PLCSIM Advanced. V19 takes the same path, but was not measured. V21 went online with PLCSIM at an address other than the project's, and the project stayed unchanged.

Certificates: with V21, TIA Portal connected only when the certificate was trusted; rung refuses an untrusted one unless you accept it for that connection. PLCSIM uses legacy communication without a certificate, so these runs do not test certificates on a real PLC. Password prompts did not appear with a protected PLCSIM Advanced instance; passwords and PLC users still need a check on a protected S7-1500.

## Online through S7CommPlus, measured

Measured on 2026-10-10 against a PLCSIM Advanced 7.0 CPU 1516 (firmware 2.9) on this PC, over TLS 1.3 with the
certificate pinned by its SHA-256:

- Values read by name (BOOL, INT, REAL, STRING in a global DB, array elements of one and two dimensions, a
  member of an array of structures, a multi-instance member, I and Q tags) equal the values the PLCSIM API reports.
- The first value of a newly opened monitor arrives in 80–110 ms once the connection is up.
- Modifying a BOOL, an INT, a REAL and a STRING each needs a confirmation that shows the PLC, its serial number, the
  old value and the new one; the PLC reports the new value and the old one is restored afterwards.
- STOP and RUN are confirmed the same way; the CPU's own alarms about the mode change arrive while it happens.
- A trace of two signals sampled every 100 ms for 3 s holds 28 observations; it is not synchronous with the PLC cycle
  and says so.
- Absolute addresses of memory and process images (%MW, %ID, %QB) without a tag are not read: rung reports them as
  unsupported instead of guessing an offset.

## Sync under interruption

`tests/e2e/soak.e2e.test.ts` runs against a real TIA Portal V20: two people edit the same six blocks, one in the files and one in TIA Portal (a second Openness client), while `rung sync` runs and is killed at random moments, also in the middle of an import. After every step and at the end it checks:

- no conflict where nobody edited the same line;
- no crash and no stack trace from any sync;
- at the end, every file equals TIA Portal's export;
- both people's last values are there;
- nothing is left behind: no temporary or conflict files.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="media/soak-dark.png">
  <img src="media/soak-light.png" width="920" alt="Twenty minutes of sync against TIA Portal V20: 247 actions, 78 syncs killed mid-run, 42 merges, 0 conflicts, 0 check failures">
</picture>

| Run | Commit | Length | Steps | Syncs killed | Merges | Conflicts | Check failures |
|---|---|---|---|---|---|---|---|
| seed 11 | [fc47884](https://github.com/sa1ntsinner/rung/commit/fc47884) | 20 min | 255 | 78 | 42 | 0 | 0 |
| seed 7 | [c316eba](https://github.com/sa1ntsinner/rung/commit/c316eba) | 20 min | 276 | 75 | 48 | 0 | 0 |

The logs of both runs are in [media/soak.json](media/soak.json), one row per action that did something: seconds from the start, the action, after how many milliseconds the sync was killed (0: it ran to the end), and what the pass exported, imported, created, merged or found in conflict. Run it from Git Bash on a PC with TIA Portal V20 and the fixture project ([CONTRIBUTING.md](../CONTRIBUTING.md)).

```sh
RUNG_E2E=1 RUNG_SOAK_MINUTES=20 RUNG_SOAK_SEED=11 pnpm exec vitest run tests/e2e/soak.e2e.test.ts
```

On those commits, these sequences of edits, kills and merges lost nothing. It does not prove the same for every project, every TIA Portal update or every kind of object.

## The simulator against CODESYS

`tests/conformance/` holds twelve IEC programs that each compute their own results (integer widths and wrap, conversions and rounding, REAL precision, shifts and rotates, bit access, selection and math, control flow, arrays and structures, function block state, counters and triggers, strings, TIME). Their expected values were recorded from CODESYS V3.5 SP22 running them in its simulation. CI runs them on rung's simulator on every change (`packages/sim/test/conformance.test.ts`). To compare CODESYS with the recordings again, run this from Git Bash on the CODESYS PC.

```sh
RUNG_E2E_CODESYS=1 pnpm exec vitest run tests/e2e/conformance.e2e.test.ts
```

All programs match CODESYS except one that rung refuses on purpose: 64-bit integers beyond 2^53, which the simulator does not hold exactly, so it stops instead of rounding. This covers the shared IEC part of the simulator; Siemens-specific SCL is checked against an S7-1500 runtime in the next section.

## The simulator against an S7-1500 runtime

`tools/prove/` runs test cases in rung's simulator and, cycle by cycle, on PLCSIM Advanced V7.0 running the same blocks as TIA Portal V20 compiled and downloaded them to a CPU 1516-3 PN/DP (each cycle takes the test's cycle time in virtual time, so timers count alike), and compares every output after every step. Measured on 2026-10-06 with twelve blocks and their tests (`tools/prove/corpus/`):

- `examples/conveyor` FB_Conveyor: a start/stop latch, a 2 s contactor timeout, a 500 ms end-of-belt timer, an edge counter;
- FB_ProveOps: Int arithmetic with overflow, DIV and MOD of negative numbers, DInt products, SHL/SHR/ROL, word logic and bit access, REAL_TO_INT/ROUND/TRUNC including halves, INT/WORD conversions, MIN/MAX/LIMIT/ABS, operator precedence, FOR with a step, CASE ranges;
- FB_ProveTime: TON, TOF, TP with their ET, CTU and CTD, R_TRIG and F_TRIG, TIME arithmetic;
- FB_ProveData: arrays, a STRUCT, String LEN/CONCAT/LEFT/MID/FIND and comparison, LReal, DInt overflow, LInt, WHILE with EXIT, REPEAT, FOR with CONTINUE, nested IF/ELSIF;
- FB_ProveMath with FC_ProveAdd and FB_ProveInner: SQRT, SIN, EXP, LN, `**`, FRAC, NORM_X and SCALE_X, SEL and MUX, SWAP and ROR, INT_TO_STRING, REAL_TO_STRING and STRING_TO_INT, an FC with a return value and an in/out, a multi-instance that keeps its count across cycles;
- FB_ProveMore: RIGHT, DELETE, INSERT and REPLACE (also past the end of the text), CHAR codes, `%B`/`%W`/`%X` slices of a DWord, integer division and MOD by zero, LREAL_TO_STRING, an array of structures and an array of Bool;
- FB_ProveCalls with FC_ProveSum, FC_ProveEarly, FC_ProveSwap and FB_ProveChain: an array and a structure through an FC's in/out, RETURN early in an FC, a whole-array assignment, a chain of multi-instances with a TON and an R_TRIG inside, DATE and TIME_OF_DAY from a test, TOD + TIME, DATE - DATE;
- FB_ProveTypes with the PLC data type T_ProvePoint: USInt/UInt/UDInt wrap-around, Int times Real, REAL equality, Byte arithmetic, an array with negative bounds, a two-dimensional array, a data type's members, a constant;
- FB_ProveEdges: ABS and negation of -32768, DInt overflow, a REAL that overflows to infinity, ROUND and TRUNC of LReal halves, TONR, CTUD, String comparison;
- FB_ProveSys: MOVE_BLK and FILL_BLK into parts of arrays, MAX and MIN with three inputs, CONCAT with three, TIME addition and comparison, LTIME arithmetic and LTIME_TO_LINT;
- two LAD blocks in SIMATIC SD (`packages/lsp/test/sd`): FB_Pump (branches, negated contacts, TON, compare, S/R coils) and Fx_LadEdges (P/N contacts and coils, P_TRIG, NOT, SR and RS).

Every compared value is the same now. The comparison found faults in rung (number-to-text formats, CHAR conversions, division by zero, DELETE past the end of a text, TIME_OF_DAY arithmetic, TONR, LTIME conversions and others); each is fixed and kept as a test in `packages/sim/test/prove-findings.test.ts`. One value no CPU defines, `REAL_TO_INT` of a number outside the range of Int, now stops the case with a message instead of giving a number.

### Generated programs against PLCSIM Advanced V21

`tools/prove/gen.mjs` writes seeded random function blocks within that subset: typed expressions over SInt to LReal, Byte to DWord and Bool, conversions, MIN/MAX/LIMIT/SEL/ABS, IF and CASE, bounded FOR loops, and statics that carry values across cycles. `tests/simdiff/` holds 100 of them (seed 1) and ten hand-written edge cases: wrap-around per type, REAL halves, NaN and infinity, FOR counters, WSTRING with umlauts, timers and counters over cycles, CASE ranges, arrays and slices at their bounds, nested data types, R_TRIG/F_TRIG, EN/ENO and untyped literals. Next to them are the values PLCSIM Advanced V21 (TIA Portal V21, CPU 1516-3 PN/DP) gave after every step, so `packages/sim/test/simdiff.test.ts` replays them on every change without TIA Portal. Measured on 2026-12-05, every compared value is the same except two programs the simulator refuses on purpose: a product of untyped literals past 2^53.

What the comparison found and rung now does as the CPU does (tests in `packages/sim/test/simdiff-findings.test.ts`): integer arithmetic wraps in its operands' type at every step, also inside MIN, MAX, LIMIT, SEL and a comparison; ABS of the most negative integer stays negative; a REAL division past the range and LN(0) give NaN, not infinity; a subnormal REAL counts as 0; STRING_TO_INT of a text that is no number gives 0; WSTRING_TO_STRING keeps the low byte of each character; INSERT, DELETE, REPLACE and MID at and past the ends of a text; an FB reads its own ENO; and a REAL FOR counter, which TIA Portal does not compile, is refused.

What this does not show: other CPUs and firmware, FBD and STL, ULInt and LWord beyond 2^53, interrupts and OB scheduling, system instructions, and steps with within/always/never (their length depends on the code).

## One production program

All but one block of a real machine program run in `rung test`, some with stubs for communication and technology objects. The program is confidential, so no names; it does not stand for general compatibility. What the simulator covers and refuses is in [testing.md](testing.md).

## Tests

| | |
|---|---|
| Bridge integration tests against TIA Portal V20 | pass |
| End to end against TIA Portal, S7-PLCSIM and CODESYS | pass |
| TypeScript tests | Vitest suites in packages/ and editors/ |
| .NET tests | Bridge core test suites |
| CI runners | Windows and Linux |

The tests against TIA Portal, PLCSIM and CODESYS run on a PC with those tools installed, not on the CI runners; CI runs the rest on every push.
