# Trace

`rung trace` records PLC signals over time and opens TIA Portal's long-term trace CSV files. VS Code plots both.

## Record

Recording reads the PLC over S7CommPlus and changes nothing on it. Set up the PLC and pin its certificate first ([Going online](online.md#live-values-without-tia-portal)). The Web API and `rung simulate` do not record; use `rung live watch` there.

```sh
rung trace record Tank_DB.Level Tank_DB.Valve --device PLC_1 --out level.json --duration 30 --interval 100
rung trace inspect level.json
```

- Up to 32 numeric or Boolean signals, every 100 to 60000 ms, for 1 to 3600 s, up to 20000 samples. Recording stops at the first limit it reaches.
- The duration counts from the first live values; how long connecting took is saved as `connectMs`.
- `--out` must name a new file. Ctrl+C stops and saves what was recorded.
- If the connection breaks, rung saves what it has and marks the recording as partial, with a nonzero exit code. If the process is killed, the recording is lost.

The samples are what the subscription delivered, not values from every cycle: a short pulse between two samples does not show, and the times do not match the PLC's cycle. A value that was missing, stale or unreadable is a gap in the recording, never a made-up value.

## Import a TIA Portal trace

```sh
rung trace import measurement.csv --out imported.json
rung trace inspect imported.json --json
```

This reads the CSV that TIA Portal writes for a long-term trace (semicolons, LDT time stamps). The imported file keeps the original CSV and its checksum, so the source stays with the recording. The CSV has no types or units, so `0` and `1` stay numbers. Other CSV layouts, decimal commas and recordings longer than an hour are refused.

## In VS Code

- **rung: Trace: Record PLC Signals…** asks for the PLC, the signals (comma-separated names), the duration and a new file. Cancel in the progress notification stops and saves.
- **rung: Trace: Open Recording…** opens a recording.
- **rung: Trace: Import TIA Long-term CSV…** imports a CSV and opens it.

Each signal gets its own scale. Zoom to a time range; the cursor shows the recorded values and their times. Gaps and reconnects break the curve. An open plot holds no connection to the PLC.
