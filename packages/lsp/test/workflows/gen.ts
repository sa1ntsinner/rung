// SPDX-License-Identifier: BUSL-1.1
// A generated rung workspace for the workflow tests: FBs with multi-instances, FCs, UDTs, global and instance
// DBs, calls across files, non-ASCII names, folders with spaces, CRLF and LF files. Seeded, so a seed is a project.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** mulberry32: small, fast and the same on every machine. */
export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!,
    chance: (p: number) => next() < p,
  };
}
export type Rng = ReturnType<typeof rng>;

export interface GenObject {
  /** Workspace-relative path with forward slashes. */
  path: string;
  /** TIA object address (plc:PLC_1/blocks/...). */
  address: string;
  name: string;
  kind: "FB" | "FC" | "OB" | "DB" | "IDB" | "UDT";
  text: string;
}

const NAMES = ["Motor", "Förderband", "Pumpe", "Ventil", "Насос", "Valve", "Conveyor", "Mischer", "Klappe", "Lüfter"];
const FOLDERS = ["", "10 Drives", "10 Drives/Pumps Ü", "20_Utilities", "Анлаге"];

const eol = (text: string, crlf: boolean) => (crlf ? text.replace(/\n/g, "\r\n") : text);

/**
 * `blocks` FBs (each with an instance DB and an FC), a UDT per five FBs, one global DB, and Main calling the
 * instance DBs. Every third FB holds the previous FB as a multi-instance.
 */
export function generateProject(seed: number, blocks: number): GenObject[] {
  const r = rng(seed);
  const out: GenObject[] = [];
  const fbNames: string[] = [];
  const udts: string[] = [];
  const add = (folder: string, kind: GenObject["kind"], name: string, text: string) => {
    const sub = kind === "UDT" ? "types" : "blocks";
    const ext = kind === "UDT" ? "udt" : kind === "DB" || kind === "IDB" ? "db" : "scl";
    const rel = [sub, folder, name].filter(Boolean).join("/");
    out.push({ path: `plc/PLC_1/${rel}.${ext}`, address: `plc:PLC_1/${rel}`, name, kind, text: eol(text, r.chance(0.3)) });
  };
  for (let i = 0; i < Math.ceil(blocks / 5); i++) {
    const name = `T_${NAMES[i % NAMES.length]}_${i}`;
    udts.push(name);
    add("", "UDT", name, `TYPE "${name}"\nVERSION : 0.1\n   STRUCT\n      ready : Bool;\n      value : Int;\n      level : Real;\n   END_STRUCT;\n\nEND_TYPE\n`);
  }
  for (let i = 0; i < blocks; i++) {
    const name = `${NAMES[i % NAMES.length]}_${i}`;
    const folder = FOLDERS[i % FOLDERS.length]!;
    const udt = udts[Math.floor(i / 5)]!;
    const inner = i % 3 === 2 ? fbNames[i - 1] : undefined;
    fbNames.push(name);
    add(
      folder,
      "FB",
      name,
      `FUNCTION_BLOCK "${name}"
{ S7_Optimized_Access := 'TRUE' }
VERSION : 0.1
   VAR_INPUT
      start : Bool;
      speed : Int;
   END_VAR
   VAR_OUTPUT
      running : Bool;
   END_VAR
   VAR
      state : "${udt}";
      count : Int;${inner ? `\n      inner : "${inner}";` : ""}
   END_VAR

BEGIN
	#running := #start AND #state.ready;
	IF #speed > 100 THEN
	    #count := #count + 1;
	END_IF;${inner ? `\n	#inner(start := #start, speed := #speed);` : ""}
	#state.value := "Calc_${i}"(x := #speed);
END_FUNCTION_BLOCK
`,
    );
    add(folder, "FC", `Calc_${i}`, `FUNCTION "Calc_${i}" : Int\n{ S7_Optimized_Access := 'TRUE' }\nVERSION : 0.1\n   VAR_INPUT\n      x : Int;\n   END_VAR\n\nBEGIN\n	#Calc_${i} := #x * 2;\nEND_FUNCTION\n`);
    add(folder, "IDB", `${name}_DB`, `DATA_BLOCK "${name}_DB"\n{ S7_Optimized_Access := 'TRUE' }\nVERSION : 0.1\nNON_RETAIN\n"${name}"\n\nBEGIN\n\nEND_DATA_BLOCK\n`);
  }
  add("", "DB", "Global", `DATA_BLOCK "Global"\n{ S7_Optimized_Access := 'TRUE' }\nVERSION : 0.1\nNON_RETAIN\n   VAR\n      go : Bool;\n      speed : Int;\n   END_VAR\n\n\nBEGIN\n\nEND_DATA_BLOCK\n`);
  const calls = fbNames.map((n) => `\t"${n}_DB"(start := "Global".go, speed := "Global".speed);`).join("\n");
  add("", "OB", "Main", `ORGANIZATION_BLOCK "Main"\n{ S7_Optimized_Access := 'TRUE' }\nVERSION : 0.1\n\nBEGIN\n${calls}\nEND_ORGANIZATION_BLOCK\n`);
  return out;
}

export const RUNG_TOML = `# rung workspace\nformat = 1\ndevices = ["PLC_1"]\n[project]\npath = "C:\\\\fx\\\\Gen\\\\Gen.ap20"\ntiaVersion = "V20"\n`;

/** Writes the objects as a mirrored workspace (rung.toml, plc/...). */
export function writeWorkspace(root: string, objects: GenObject[]): void {
  writeFileSync(join(root, "rung.toml"), RUNG_TOML);
  for (const o of objects) {
    const p = join(root, ...o.path.split("/"));
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, o.text);
  }
}

/**
 * One FB of `lines` lines of code over `vars` variables (Bool, Int and Real by turns): assignments, IFs, calls of
 * Calc_<n> and comments, as a long block written by hand looks. Clean: no check finds anything in it.
 */
export function longBlock(name: string, lines: number, vars = 200): string {
  const decl = Array.from({ length: vars }, (_, i) => `      v${i} : ${["Bool", "Int", "Real"][i % 3]};`).join("\n");
  const ints = Math.floor(vars / 3);
  const body: string[] = [];
  for (let i = 0; body.length < lines; i++) {
    const a = 1 + 3 * (i % ints);
    const b = 1 + 3 * ((i + 7) % ints);
    const bool = 3 * (i % ints);
    switch (i % 5) {
      case 0: body.push(`\t#v${a} := #v${b} + ${i};`); break;
      case 1: body.push(`\tIF #v${bool} AND "Global".go THEN`, `\t    #v${a} := "Calc_${i % 50}"(x := #v${b});`, `\tEND_IF;`); break;
      case 2: body.push(`\t#v${a + 1} := INT_TO_REAL(#v${a}) * 0.5;`); break;
      case 3: body.push(`\t// step ${i}`, `\t#v${bool} := #v${3 * ((i + 1) % ints)} OR #start;`); break;
      default: body.push(`\t"Global".speed := #v${a};`);
    }
  }
  return `FUNCTION_BLOCK "${name}"\n{ S7_Optimized_Access := 'TRUE' }\nVERSION : 0.1\n   VAR_INPUT\n      start : Bool;\n   END_VAR\n   VAR\n${decl}\n   END_VAR\n\nBEGIN\n${body.join("\n")}\nEND_FUNCTION_BLOCK\n`;
}
