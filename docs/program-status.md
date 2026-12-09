<!-- SPDX-License-Identifier: MIT -->
# Program status, reconstructed

TIA Portal's program status shows which lines of a block ran in the PLC's cycle and with which values. rung cannot read that from the PLC. It does the next best thing: it takes the values a block had before one cycle, runs that cycle of the mirrored SCL code on its simulator, and compares the result with what the PLC had after the cycle. Every value it shows is marked *reconstructed*.

When the two agree, you see what the code most likely did in that cycle. It is not proof that the PLC ran those branches, or that it runs the code in your files.

## From a live PLC

On an S7-1500 over S7CommPlus ([Going online](online.md)), monitoring an SCL FB in VS Code (**Show Values in Code**, the eye button) also takes such a sample of one cycle. The FB must be called from OB1, directly, through a multi-instance (`--instance Line_DB.motor`) or through instance DBs of FBs below it, up to four calls deep. VS Code then shows the reconstructed lines and **Why?** for that cycle; the ordinary monitor values stay separate.

What it handles and what it refuses:

- The sample holds the members the code touches. A cycle that reads a member the sample lacks is refused, never replayed with a guess. So is a temporary read before the cycle writes it.
- DB members and PLC tags the FB uses are read right before and after the sample. A value that moved in between refuses the sample.
- A user FC the FB calls runs inside the replay when its source is what the PLC holds.
- A local constant replays with its declared value only when the PLC shows it was compiled with that value.
- A standard FB instance (TON, TOF, CTU…) keeps its hidden state in the PLC, so its call takes the outputs the PLC had after the cycle, and the code around it replays. One called twice in a cycle is refused.
- Refused: CPU clock reads, calls of FBs other than multi-instances, recursive FCs, other OBs, array indexes computed in the cycle.

An edit of the block, a new connection or a change of the live target clears the display. This needs TIA Portal V20's libraries on the PC.

## From a capture file

```powershell
rung program-status plc/PLC_1/blocks/Counter.scl --capture cycle.json --instance Counter_DB --json
rung program-status plc/PLC_1/blocks/Counter.scl --capture cycle.json --instance Counter_DB --why "Count"
```

The command works offline: it does not start TIA Portal, connect to a PLC or change a file. Exit 0 when the replay agrees with the observed values, 2 when it differs, 1 when it cannot replay. `--why` shows the last write of a member in that cycle, its operands and the IF or CASE around it.

In VS Code, **rung: Reconstruct SCL from Cycle Capture** opens a capture for the selected block and DB. Lines that ran are marked, with up to eight values per line; hovering shows where the replay and the PLC differ. Unsaved files are refused. In Neovim: `:Rung program-status <file> --capture <json> --instance <DB>`.

A capture file, for tools that write one, holds `scope` (`plc`, quoted `instance`, `epoch`), `sourceRevision`, `time` and `clockStart` in milliseconds, `coherence`, the memory before the cycle (`before.mem`, `before.globals`) and the instance memory after it (`observed`). Memory uses the simulator's state shape with upper-case member names; arrays carry their bounds, multi-instances their type. At most 1 MiB. Values taken from separate subscription samples are from different moments: do not feed them in as the state before one cycle.

## How it was checked

Captured PLCSIM Advanced cycles with arrays, structures, a multi-instance with its own state and an FC with in/out parameters replay to the values the PLC had. The captures are in [tools/prove/captures](../tools/prove/captures/README.md).
