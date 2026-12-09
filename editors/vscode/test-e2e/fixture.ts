// SPDX-License-Identifier: MIT
// Builds the fake-backend workspace for the integration tests: `rung init` + `rung pull` against
// packages/cli/test/fake-bridge.mjs, then one conflict (edited here and "in TIA Portal").
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// A command line mentioning the checkout can also belong to an unrelated build or test runner.
export const fixtureProcessFilter = "Where-Object { ($_.Name -like 'rung*.exe' -or ($_.Name -eq 'node.exe' -and ($_.CommandLine -like '*packages?cli?dist?index.js*' -or $_.CommandLine -like '*packages?cli?test?fake-bridge.mjs*'))) -and $_.CommandLine -like ('*' + $env:RUNG_REPO + '*') -and $_.ProcessId -ne $PID }";

export interface FakeWorkspace {
  dir: string;
  objects: string;
  env: Record<string, string>;
}

const fb = (name: string, extra = "") => `FUNCTION_BLOCK "${name}"
{ S7_Optimized_Access := 'TRUE' }
VERSION : 0.1
   VAR_INPUT
      start : Bool;
      speed : Int;
   END_VAR
   VAR_OUTPUT
      running : Bool;
   END_VAR

BEGIN
	#running := #start;${extra}
END_FUNCTION_BLOCK
`;

export const FAKE_PROJECT = "C:\\fx\\RungE2E\\RungE2E.ap20";

export function rungCli(repo: string, cwd: string, env: Record<string, string>, ...args: string[]) {
  const r = spawnSync(process.execPath, [join(repo, "packages", "cli", "dist", "index.js"), ...args], { cwd, env: { ...process.env, ...env }, encoding: "utf8" });
  return { code: r.status, output: `${r.stdout}${r.stderr}` };
}

function writeObjects(objects: string): void {
  writeFileSync(
    objects,
    JSON.stringify({
      project: { name: "RungE2E", path: FAKE_PROJECT, tiaVersion: "V20", devices: ["PLC_1"], isLocalSession: false },
      objects: [
        { address: "plc:PLC_1/blocks/Main", content: 'ORGANIZATION_BLOCK "Main"\nVERSION : 0.1\nBEGIN\n\t"Fx_Pump_DB"(start := TRUE);\nEND_ORGANIZATION_BLOCK\n' },
        { address: "plc:PLC_1/blocks/10_Drives/Fx_Motor", content: fb("Fx_Motor") },
        { address: "plc:PLC_1/blocks/10_Drives/Pumps/Fx_Pump", content: fb("Fx_Pump", "\n\tIF #speed > 100 THEN\n\t\t#running := FALSE;\n\tEND_IF;") },
        { address: "plc:PLC_1/blocks/Fx_Broken", content: 'FUNCTION "Fx_Broken" : Void\nVERSION : 0.1\nBEGIN\n\t#undeclared := TRUE;\nEND_FUNCTION\n' },
        { address: "plc:PLC_1/blocks/Fx_Global", form: "db", content: 'DATA_BLOCK "Fx_Global"\nVERSION : 0.1\n   VAR\n      ready : Bool;\n   END_VAR\nBEGIN\nEND_DATA_BLOCK\n' },
        { address: "plc:PLC_1/types/Fx_Type", content: 'TYPE "Fx_Type"\nVERSION : 0.1\n   STRUCT\n      a : Bool;\n   END_STRUCT;\n\nEND_TYPE\n' },
        {
          address: "plc:PLC_1/blocks/Fx_Secret",
          content: "protected",
          entry: { address: "plc:PLC_1/blocks/Fx_Secret", kind: "block", language: "SCL", knowHowProtected: true, isFailsafe: false, isSystem: false, fingerprint: "fp:secret" },
        },
      ],
    }),
  );
}

const fakeEnv = (repo: string, objects: string) => ({ RUNG_BRIDGE: process.execPath, RUNG_BRIDGE_ARGS: JSON.stringify([join(repo, "packages", "cli", "test", "fake-bridge.mjs")]), FAKE_OBJECTS: objects });

/** An empty folder (no rung.toml) next to a fake TIA project: the first-run flow. */
export function createFreshFolder(repo: string, base: string): FakeWorkspace {
  const dir = join(base, "fresh-ws");
  mkdirSync(dir, { recursive: true });
  const objects = join(base, "fresh-objects.json");
  writeObjects(objects);
  return { dir, objects, env: fakeEnv(repo, objects) };
}

/**
 * A generated project for the workflow suite, in a folder with a space and non-ASCII letters: FBs with
 * multi-instances, their instance DBs and FCs, UDTs, a global DB and Main calling every instance; a third of the
 * files as TIA Portal writes them on Windows (CRLF). Mirrored by rung init and rung pull.
 */
export function createWorkflowWorkspace(repo: string, base: string, blocks = 12): FakeWorkspace {
  const dir = join(base, "Anlage Förder ü");
  mkdirSync(dir, { recursive: true });
  const objects = join(base, "workflow-objects.json");
  const names = ["Motor", "Förderband", "Pumpe", "Насос", "Ventil", "Lüfter"];
  const folders = ["", "10 Drives", "10 Drives/Pumps Ü", "Анлаге"];
  const list: { address: string; content: string; form?: string }[] = [];
  const crlf = (i: number, t: string) => (i % 3 === 0 ? t.replace(/\n/g, "\r\n") : t);
  for (let u = 0; u < Math.ceil(blocks / 4); u++)
    list.push({ address: `plc:PLC_1/types/T_${u}`, content: `TYPE "T_${u}"\nVERSION : 0.1\n   STRUCT\n      ready : Bool;\n      value : Int;\n   END_STRUCT;\n\nEND_TYPE\n` });
  const fbs: string[] = [];
  for (let i = 0; i < blocks; i++) {
    const name = `${names[i % names.length]}_${i}`;
    const at = ["plc:PLC_1/blocks", folders[i % folders.length]].filter(Boolean).join("/");
    const inner = i % 3 === 2 ? fbs[i - 1] : undefined;
    fbs.push(name);
    list.push({
      address: `${at}/${name}`,
      content: crlf(
        i,
        `FUNCTION_BLOCK "${name}"\n{ S7_Optimized_Access := 'TRUE' }\nVERSION : 0.1\n   VAR_INPUT\n      start : Bool;\n      speed : Int;\n   END_VAR\n   VAR_OUTPUT\n      running : Bool;\n   END_VAR\n   VAR\n      state : "T_${Math.floor(i / 4)}";\n      count : Int;${inner ? `\n      inner : "${inner}";` : ""}\n   END_VAR\n\nBEGIN\n\t#running := #start AND #state.ready;\n\tIF #speed > 100 THEN\n\t    #count := #count + 1;\n\tEND_IF;${inner ? `\n\t#inner(start := #start, speed := #speed);` : ""}\n\t#state.value := "Calc_${i}"(x := #speed);\nEND_FUNCTION_BLOCK\n`,
      ),
    });
    list.push({ address: `${at}/Calc_${i}`, content: crlf(i + 1, `FUNCTION "Calc_${i}" : Int\n{ S7_Optimized_Access := 'TRUE' }\nVERSION : 0.1\n   VAR_INPUT\n      x : Int;\n   END_VAR\n\nBEGIN\n\t#Calc_${i} := #x * 2;\nEND_FUNCTION\n`) });
    list.push({ address: `${at}/${name}_DB`, form: "db", content: `DATA_BLOCK "${name}_DB"\n{ S7_Optimized_Access := 'TRUE' }\nVERSION : 0.1\nNON_RETAIN\n"${name}"\n\nBEGIN\n\nEND_DATA_BLOCK\n` });
  }
  list.push({ address: "plc:PLC_1/blocks/Global", form: "db", content: `DATA_BLOCK "Global"\n{ S7_Optimized_Access := 'TRUE' }\nVERSION : 0.1\nNON_RETAIN\n   VAR\n      go : Bool;\n      speed : Int;\n   END_VAR\n\n\nBEGIN\n\nEND_DATA_BLOCK\n` });
  list.push({ address: "plc:PLC_1/blocks/Main", content: `ORGANIZATION_BLOCK "Main"\n{ S7_Optimized_Access := 'TRUE' }\nVERSION : 0.1\n\nBEGIN\n${fbs.map((n) => `\t"${n}_DB"(start := "Global".go, speed := "Global".speed);`).join("\n")}\nEND_ORGANIZATION_BLOCK\n` });
  writeFileSync(objects, JSON.stringify({ project: { name: "Line", path: "C:\\fx\\Line\\Line.ap20", tiaVersion: "V20", devices: ["PLC_1"], isLocalSession: false }, objects: list }));
  const env = fakeEnv(repo, objects);
  for (const args of [["init", "--writes"], ["pull"]]) {
    const r = rungCli(repo, dir, env, ...args);
    if (r.code !== 0) throw new Error(`rung ${args.join(" ")} failed (${r.code}):\n${r.output}`);
  }
  mkdirSync(join(dir, "tests"), { recursive: true });
  writeFileSync(join(dir, "tests", "Motor_0.test.yaml"), "block: Motor_0\ncases:\n  - name: läuft mit bereitem Zustand\n    steps:\n      - set: { start: true, state.ready: true }\n      - cycle: 1\n      - expect: { running: true }\n  - name: steht ohne Start\n    steps:\n      - set: { start: false, state.ready: true }\n      - cycle: 1\n      - expect: { running: false }\n");
  return { dir, objects, env };
}

export function createFakeWorkspace(repo: string, base: string): FakeWorkspace {
  const dir = join(base, "fake-ws");
  mkdirSync(dir, { recursive: true });
  const objects = join(base, "fake-objects.json");
  writeObjects(objects);
  const env = fakeEnv(repo, objects);
  for (const args of [["init", "--writes"], ["pull"]]) {
    const r = rungCli(repo, dir, env, ...args);
    if (r.code !== 0) throw new Error(`rung ${args.join(" ")} failed (${r.code}):\n${r.output}`);
  }
  // A unit test for rung test.
  mkdirSync(join(dir, "tests"), { recursive: true });
  writeFileSync(
    join(dir, "tests", "Fx_Motor.test.yaml"),
    "block: Fx_Motor\ncases:\n  - name: follows start\n    steps:\n      - set: { start: true }\n      - cycle: 1\n      - expect: { running: true }\n",
  );
  // Conflict: Fx_Motor changed on both sides.
  const motor = join(dir, "plc", "PLC_1", "blocks", "10_Drives", "Fx_Motor.scl");
  writeFileSync(motor, readFileSync(motor, "utf8").replace("#running := #start;", "#running := NOT #start;"));
  const db = JSON.parse(readFileSync(objects, "utf8")) as { objects: { address: string; content: string }[] };
  const m = db.objects.find((o) => o.address.endsWith("/Fx_Motor"))!;
  m.content = m.content.replace("#running := #start;", "#running := #start AND TRUE;");
  writeFileSync(objects, JSON.stringify(db));
  const s = rungCli(repo, dir, env, "sync");
  if (!/conflicts 1/.test(s.output)) throw new Error(`expected a conflict after rung sync:\n${s.output}`);
  return { dir, objects, env };
}
