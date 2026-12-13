// SPDX-License-Identifier: BUSL-1.1
// Offline SCL simulator: executes FB/FC bodies with virtual time for unit tests.
// It models SCL semantics closely enough for logic tests; it is not a bit-exact TIA/PLCSIM emulation
// (integers wrap around like on an S7-1500; of the system instructions only those in system.ts).
import { STANDARD_BY_NAME, SYSTEM_TYPES, parseAbsolute, tiaBodyLine, type BlockModel, type Member, type VarDecl, type WorkspaceIndex } from "@rung/lsp";
import { parseStl, runStl, stlState, type S5Timer, type StlCall, type StlHost, type StlProgram, type StlState } from "./stl.js";
import { ENO_LOCAL, parseBody, SclSyntaxError, type Arg, type Expr, type LRef, type Stmt } from "./ast.js";
import { byteLength, decode, encode, LayoutUnsupported } from "./layout.js";
import { CLOCK_START, Unsupported, deleteChars, dtlOf, insertChars, msOfDtl, replaceChars, swapBytes, timeDiff, timeKindOfType, timeShift, typeTag, valStrg, type TimeKind } from "./system.js";

export type Value = boolean | number | string | Struct | ArrayValue | Instance | Pointer | undefined;
/** ADR(x) (a POINTER TO), or with `ref` a bound REFERENCE TO: where the value lives. */
export interface Pointer {
  __ptr: { obj: Struct | Value[]; key: string | number };
  ref?: true;
  /** A VARIANT or ARRAY[*] parameter bound to the caller's variable, with that variable's declared type when known. */
  variant?: { decl?: Pick<VarDecl, "type" | "typeRef" | "isArray" | "members"> };
  /** The caller's variable by its root and path (indices fixed at the call), found again at each use. */
  via?: { ref: LRef; frame: object | null };
}
const isPointer = (v: Value): v is Pointer => typeof v === "object" && v !== null && "__ptr" in v;
export interface Struct {
  [upperName: string]: Value;
}
export interface ArrayValue {
  __array: true;
  lo: number;
  items: Value[];
}
export interface Instance {
  __fb: string;
  mem: Struct;
  /** Native state for standard FBs (TON, CTU, ...). */
  std?: Record<string, number | boolean | string>;
  /** A stubbed type nobody describes (rung test stubs:): members come from the stub, the call arguments and the test. */
  stub?: true;
}

export class SimError extends Error {
  constructor(
    message: string,
    public readonly block?: string,
    public readonly offset?: number,
  ) {
    super(message);
  }
}

const INT_TYPES = /^(SINT|INT|DINT|LINT|USINT|UINT|UDINT|ULINT|BYTE|WORD|DWORD|LWORD)$/i;
const REAL_TYPES = /^(REAL|LREAL)$/i;
const TIME_TYPES = /^(TIME|LTIME|S5TIME)$/i;
const STRING_TYPES = /^(STRING|WSTRING|CHAR|WCHAR)$/i;
const isArray = (v: Value): v is ArrayValue => typeof v === "object" && v !== null && (v as ArrayValue).__array === true;
const isInstance = (v: Value): v is Instance => typeof v === "object" && v !== null && typeof (v as Instance).__fb === "string";
/** Nesting of FB/FC calls before the simulator reports endless recursion. */
const MAX_CALL_DEPTH = 100;

/**
 * An instruction with its data type in the name, as TIA Portal writes it into SCL (CEIL_DINT, ROR_DWORD,
 * CONCAT_STRING, LIMIT_INT): the instruction it names and the type of its result.
 */
const TYPED = /^(.+)_(BOOL|BYTE|WORD|DWORD|LWORD|U?S?INT|U?DINT|U?LINT|L?REAL|L?TIME|W?STRING|W?CHAR|DATE|L?TOD|L?DT|DTL)$/i;
export function typedInstruction(name: string): { base: string; type: string } | undefined {
  const m = TYPED.exec(name);
  if (!m || /_TO_/i.test(name)) return undefined;
  const base = m[1]!.toUpperCase();
  return STANDARD_BY_NAME.get(base)?.kind === "function" ? { base, type: m[2]!.toUpperCase() } : undefined;
}

/** The system instructions the simulator runs (systemCall); docs/testing.md lists them. */
export const SYSTEM_FUNCTIONS = new Set([
  "SWAP", "RD_SYS_T", "RD_LOC_T", "RUNTIME", "HTA", "STRG_TO_CHARS", "CHARS_TO_STRG", "T_DIFF", "T_ADD", "T_SUB", "IS_ARRAY", "COUNTOFELEMENTS", "LOWER_BOUND", "UPPER_BOUND",
  "MOVE_BLK", "UMOVE_BLK", "FILL_BLK", "UFILL_BLK", "VAL_STRG", "DELETE", "INSERT", "REPLACE",
  "TYPEOF", "TYPEOFELEMENTS", "VARIANTGET", "VARIANTPUT", "MOVE_BLK_VARIANT", "IS_NULL", "NOT_NULL",
  "READ_LITTLE", "WRITE_LITTLE", "READ_BIG", "WRITE_BIG", "SERIALIZE", "DESERIALIZE",
]);
/** What an instruction outside that list is, for its message. */
const NOT_SIMULATED = "communication, motion, diagnostics, data logging and the other system instructions are not part of the offline simulator (docs/testing.md lists the ones it runs)";

/** A copy of a value, as the PLC copies one: a structure or array element by element (an FB instance is not copied). */
function copyValue(v: Value): Value {
  if (isArray(v)) return { __array: true, lo: v.lo, items: v.items.map(copyValue) };
  if (v && typeof v === "object" && !isInstance(v) && !isPointer(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, copyValue(x as Value)]));
  return v;
}

type Decl = Pick<VarDecl, "type" | "typeRef" | "isArray" | "members" | "init">;
type Kind = "real" | "int" | "unknown";

/** A variable and the variables declared AT it, in a block (names upper case). */
interface ViewGroup {
  members: VarDecl[];
  names: Set<string>;
}

export interface Frame {
  block: BlockModel;
  /** Instance memory (FB) or call memory (FC). */
  mem: Struct;
  temps: Struct;
  /** The FB instance an FB body or one of its METHODs runs on (THIS). */
  inst?: Instance;
  /** The accessor of a PROPERTY that runs: its own locals, not the other accessor's. */
  accessor?: "get" | "set";
  stl?: { network: number; state: StlState };
}

class Exit {}
class Continue {}
class Return {}
class Goto {
  constructor(
    readonly label: string,
    readonly at: number,
  ) {}
}

/** The shortest text of a REAL (32-bit) value: 0.1, not 0.10000000149011612. */
export function realText(x: number): string {
  if (!Number.isFinite(x) || Math.fround(x) !== x) return String(x);
  for (let p = 1; p <= 9; p++) {
    const s = Number(x.toPrecision(p));
    if (Math.fround(s) === x) return String(s);
  }
  return String(x);
}

/** Rounds to the nearest integer; exact halves go to the even neighbour (IEEE 754 round-to-nearest-even, as the S7 FPU and TIA's ROUND do). */
export function roundHalfEven(x: number): number {
  if (!Number.isFinite(x)) return x;
  const f = Math.floor(x);
  const d = x - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

/** `Array[lo..hi, lo..hi] of <element>`: the dimension texts of the outermost array and the element type text. */
export function splitArrayType(type: string): { dims: string[]; element: string } | undefined {
  const m = /^\s*array\s*\[/i.exec(type);
  if (!m) return undefined;
  let depth = 0;
  let j = m[0].length - 1;
  for (; j < type.length; j++) {
    if (type[j] === "[") depth++;
    else if (type[j] === "]" && --depth === 0) break;
  }
  const inside = type.slice(m[0].length, j);
  const dims: string[] = [];
  let d = 0;
  let from = 0;
  for (let k = 0; k < inside.length; k++) {
    const c = inside[k];
    if (c === "[" || c === "(") d++;
    else if (c === "]" || c === ")") d--;
    else if (c === "," && d === 0) {
      dims.push(inside.slice(from, k));
      from = k + 1;
    }
  }
  dims.push(inside.slice(from));
  return { dims, element: type.slice(j + 1).replace(/^\s*of\b\s*/i, "").trim() };
}

const SLICE_WIDTH = { X: 1, B: 8, W: 16, D: 32 } as const;

function sliceGet(base: Value, s: { slice: keyof typeof SLICE_WIDTH; n: number }): Value {
  const width = BigInt(SLICE_WIDTH[s.slice]);
  const v = BigInt(typeof base === "boolean" ? (base ? 1 : 0) : Math.trunc(Number(base ?? 0)));
  const bits = (v >> (BigInt(s.n) * width)) & ((1n << width) - 1n);
  return s.slice === "X" ? bits === 1n : Number(bits);
}

/** `of`: the variable's own width, applied before the result must fit a double (an LInt with its top bit set is negative). */
function sliceSet(base: Value, s: { slice: keyof typeof SLICE_WIDTH; n: number }, value: Value, of?: [bits: number, signed: boolean]): number {
  const width = BigInt(SLICE_WIDTH[s.slice]);
  const shift = BigInt(s.n) * width;
  const mask = ((1n << width) - 1n) << shift;
  const v = BigInt(typeof base === "boolean" ? (base ? 1 : 0) : Math.trunc(Number(base ?? 0)));
  const nv = (BigInt(s.slice === "X" ? (value ? 1 : 0) : Math.trunc(Number(value ?? 0))) << shift) & mask;
  const r = (v & ~mask) | nv;
  return exactInteger(of ? (of[1] ? BigInt.asIntN(of[0], r) : BigInt.asUintN(of[0], r)) : r);
}

/** The declaration of what a POINTER TO / REFERENCE TO points at. */
function targetDecl(d: Decl, prefix: RegExp): Decl {
  const t = d.typeRef ?? d.type;
  if (!prefix.test(t) && !prefix.test(d.type)) return d;
  const inner = (d.type.replace(prefix, "") || t.replace(prefix, "")).trim();
  return { type: inner, typeRef: inner, isArray: /^array\b/i.test(inner) };
}

const INT_WIDTH: Record<string, [bits: number, signed: boolean]> = {
  SINT: [8, true], INT: [16, true], DINT: [32, true], LINT: [64, true],
  USINT: [8, false], UINT: [16, false], UDINT: [32, false], ULINT: [64, false],
  BYTE: [8, false], WORD: [16, false], DWORD: [32, false], LWORD: [64, false],
};

/** An S7-1500 integer that overflows wraps around (32767 + 1 = -32768 in an Int), as on the PLC. */
function wrapInteger(v: number, d: Decl | undefined): number {
  if (!d || d.isArray || !Number.isInteger(v)) return v;
  const w = INT_WIDTH[(d.typeRef ?? d.type).replace(/^"|"$/g, "").toUpperCase()];
  if (!w) return v;
  return wrapBig(BigInt(v), w);
}

/**
 * A REAL or LREAL value as an S7-1500 has it (PLCSIM Advanced V21): a subnormal counts as 0 (SIN(1.0E-310) is 0),
 * and a division past the range or LN/LOG of 0 is NaN, not ±Inf (0.5 / 0.0 > 3.0E38 is FALSE). A conversion past
 * the range stays ±Inf (LREAL_TO_REAL(3.4E39)).
 */
function s7Real(e: Expr, v: number, single: boolean): number {
  if (v !== 0 && Math.abs(v) < (single ? 1.1754943508222875e-38 : 2.2250738585072014e-308)) return 0;
  if (Number.isFinite(v) || Number.isNaN(v)) return v;
  if (e.k === "bin" && e.op === "/") return NaN;
  if (e.k === "call" && !e.callee.path.length && /^(LN|LOG)$/i.test(e.callee.root.name)) return NaN;
  return v;
}

/** A REAL is IEEE single precision in both source dialects; LREAL keeps the double. */
function fitNumber(v: number, d: Decl | undefined): number {
  return d && !d.isArray && /^REAL$/i.test(d.typeRef ?? d.type) ? Math.fround(v) : wrapInteger(v, d);
}

/** Integer text in a conversion, including IEC type/radix prefixes; never silently lose 64-bit low bits. */
function conversionNumber(v: Value): number {
  if (typeof v !== "string") return Number(v);
  const text = v.trim().replace(/_/g, "").replace(/^(?:SINT|INT|DINT|LINT|USINT|UINT|UDINT|ULINT|BYTE|WORD|DWORD|LWORD)#/i, "");
  const based = /^([+-]?)(2|8|16)#([+-]?)([0-9a-f]+)$/i.exec(text);
  if (based) {
    const digits = based[4]!;
    const radix = based[2]!;
    if (!(radix === "2" ? /^[01]+$/ : radix === "8" ? /^[0-7]+$/ : /^[0-9a-f]+$/i).test(digits) || (based[1] && based[3])) return NaN;
    const sign = (based[1] || based[3]) === "-" ? -1n : 1n;
    return exactInteger(sign * BigInt((radix === "2" ? "0b" : radix === "8" ? "0o" : "0x") + digits));
  }
  return /^[+-]?\d+$/.test(text) ? exactInteger(BigInt(text)) : Number(text);
}

/** An integer wrapped into its width, exactly: a 64-bit result a double cannot hold stops the test. */
function wrapBig(x: bigint, [bits, signed]: [number, boolean]): number {
  return exactInteger(signed ? BigInt.asIntN(bits, x) : BigInt.asUintN(bits, x));
}

/**
 * An integer result as the simulator's number, when a double holds it exactly: every integer up to 2^53, and
 * beyond that those with enough zero bits at the end (16#FF00_0000_0000_0000). Any other 64-bit value would lose
 * bits, so the test stops instead of going on with a wrong one.
 */
function exactInteger(x: bigint): number {
  const n = Number(x);
  if (BigInt(n) !== x) throw new SimError(`the 64-bit value 16#${BigInt.asUintN(64, x).toString(16).toUpperCase()} cannot be held exactly: the simulator keeps integers exact up to 2^53, and beyond only where a double holds them`);
  return n;
}

/** A string cut to what its type holds, as the PLC stores it: String[5] keeps five characters, a String 254, a Char one. */
function fitString(v: string, d: Decl | undefined): string {
  if (!d || d.isArray) return v;
  const t = d.type.trim();
  if (/^W?CHAR$/i.test(t)) return v.slice(0, 1);
  const m = /^W?STRING\s*(?:\[\s*(\d+)\s*\])?$/i.exec(t);
  return m ? v.slice(0, m[1] !== undefined ? Number(m[1]) : 254) : v;
}

/**
 * AND, OR, XOR of integers and bit strings, exact at every width: JavaScript's & | ^ work on 32-bit signed
 * numbers, which turns a DWORD with its top bit set negative (16#FFFF0000 AND 16#FFFF0000 would be -65536).
 */
function bitwise(op: string, l: number, r: number): number {
  if (!Number.isInteger(l) || !Number.isInteger(r)) return op === "XOR" ? l ^ r : op === "OR" ? l | r : l & r;
  const a = BigInt(l);
  const b = BigInt(r);
  return exactInteger(op === "XOR" ? a ^ b : op === "OR" ? a | b : a & b);
}

const combine = (a: Kind, b: Kind): Kind => (a === "real" || b === "real" ? "real" : a === "int" && b === "int" ? "int" : "unknown");

function kindOfType(d: Decl | undefined): Kind {
  if (!d || d.isArray || d.members?.length) return "unknown";
  const t = (d.typeRef ?? d.type).replace(/^"|"$/g, "");
  if (REAL_TYPES.test(t)) return "real";
  if (INT_TYPES.test(t) || TIME_TYPES.test(t)) return "int";
  return "unknown";
}

export class Simulator {
  private readonly instanceVarCache = new WeakMap<BlockModel, { decl: VarDecl; scope: BlockModel }[]>();
  /** Virtual time in milliseconds. */
  time = 0;
  /** The date and time the virtual clock starts at (RD_SYS_T, RD_LOC_T), in milliseconds since 1970. */
  clockStart = CLOCK_START;
  readonly globals: Struct = {};
  // by the block object, not its name: two PLCs, or two FBs' properties, can have blocks of one name
  private readonly bodies = new WeakMap<BlockModel, Map<string, Stmt[]>>();
  private readonly consts = new WeakMap<BlockModel, Map<string, Struct>>();
  private readonly stlPrograms = new WeakMap<BlockModel, Map<string, StlProgram>>();
  /** The S5 timers STL starts with SD, by the timer tag. */
  private readonly s5timers = new Map<string, S5Timer>();
  private steps = 0;
  private depth = 0;
  /** Called before each statement runs (the debugger); it may throw to stop the run. */
  onStatement?: (s: Stmt, f: Frame) => void;
  /** Paired with onStatement, including control-flow exits and failures. */
  onStatementEnd?: (s: Stmt, f: Frame) => void;
  onMissingGlobal?: (name: string) => void;
  /** Actual evaluated value after type rounding; observing must never evaluate it again. */
  onExpression?: (e: Expr, f: Frame | null, value: Value) => void;
  /** Actual destination and stored value, after conversion; never resolve the reference again. */
  onWrite?: (obj: Struct | Value[], key: string | number, value: Value, frame: Frame | null) => void;
  /** Reconstruction: a standard FB's step without its hidden state (a timer's start time), its outputs supplied instead. */
  stdReplay?: (inst: Instance) => void;
  /** Reconstruction: a TEMP has no value from before the cycle; reading one nobody wrote yet on this path is refused. */
  guardTemps = false;
  /** Leaves that hold no known value: a TEMP before the cycle wrote it, or a global member a capture did not read. */
  private readonly unset = new WeakMap<object, Map<string | number, "temp" | "uncaptured">>();
  private marked = false;
  private readonly views = new WeakMap<BlockModel, ViewGroup[]>();
  /** The bytes of each view group as last synced, by the storage it lives in. */
  private readonly viewImages = new WeakMap<object, Map<string, Uint8Array>>();
  /** The frames running, outermost first. */
  readonly frames: Frame[] = [];

  constructor(
    private readonly index: WorkspaceIndex,
    private readonly maxStepsPerCall = 1_000_000,
  ) {}

  private block(name: string): BlockModel {
    const g = this.index.global(name);
    if (g?.kind === "OBJECT") throw this.objectError(name);
    if (!g?.block) throw new SimError(`Block "${name}" is not in the workspace, or has no code the simulator can run (know-how protected)`);
    return g.block;
  }

  private objectError(name: string): SimError {
    return new SimError(`"${name}" is a technology object or a graphical/protected block; it is not simulated`);
  }

  /** The statements of a block, or of one accessor of a PROPERTY. */
  private body(b: BlockModel, accessor?: "get" | "set"): Stmt[] {
    const key = accessor ?? "";
    let cached = this.bodies.get(b);
    if (!cached) this.bodies.set(b, (cached = new Map()));
    const bodies = cached;
    let s = bodies.get(key);
    if (!s) {
      if (b.stl) throw new SimError(`"${b.name}" is an STL block; STL is not simulated`, b.name);
      if (b.ladUnsupported?.length) throw new SimError(`"${b.name}" uses ${b.xml ? "LAD/FBD" : "LAD"} elements the simulator does not run yet: ${b.ladUnsupported.join("; ")}`, b.name);
      if (b.lad === undefined && b.xml) throw new SimError(`"${b.name}" is kept as SimaticML XML in a language the simulator does not run (GRAPH, or a data block)`, b.name);
      if (b.lad !== undefined) {
        // its STL networks are refused before anything runs, as a block of STL is
        for (const [n, net] of (b.stlNetworks ?? []).entries()) {
          const p = this.stlProgram(b, String(n), () => parseStl(net.source, 0, net.source.length));
          if (p.missing.length) throw new SimError(`"${b.name}" uses STL instructions the simulator does not run yet (network ${net.network}): ${p.missing.join(", ")}`, b.name);
        }
        try {
          s = parseBody(b.lad);
        } catch (e) {
          if (e instanceof SclSyntaxError) throw new SimError(`LAD block ${b.name} could not be translated for the simulator: ${e.message}`, b.name);
          throw e;
        }
        bodies.set(key, s);
        return s;
      }
      const doc = this.index.docs.get(this.uriOf(b))!;
      const src = doc.code ?? doc.text; // TwinCAT XML: code with the markup blanked out
      const iec = this.isIec(b);
      const range = accessor ? b.property?.[accessor] : b.bodyStart === undefined ? undefined : { start: b.bodyStart, end: b.end };
      try {
        s = range ? parseBody(src, range.start, range.end, { iec }) : [];
      } catch (e) {
        if (e instanceof SclSyntaxError) throw new SimError(`Syntax error in ${b.name} (line ${doc.lines.position(e.offset).line + 1}): ${e.message}`, b.name, e.offset);
        throw e;
      }
      bodies.set(key, s);
    }
    return s;
  }

  /** The file a block was read from. */
  private uriOf(b: BlockModel): string {
    const uri = this.index.blockUri(b);
    if (uri === undefined) throw new SimError(`"${b.name}" is not in the workspace`, b.name);
    return uri;
  }

  /** Source form of this block, including in a workspace containing both vendors' files. */
  private isIec(b: BlockModel | undefined): boolean {
    if (!b?.name) return false; // a synthetic frame for an unscoped constant
    const doc = this.index.docs.get(this.uriOf(b));
    return doc?.code !== undefined || /\.st$/i.test(doc?.uri ?? "");
  }

  private round(x: number, frame: Frame | null): number {
    if (!this.isIec(frame?.block)) return roundHalfEven(x);
    if (!Number.isFinite(x) || Number.isInteger(x)) return x;
    const abs = Math.abs(x);
    const whole = Math.floor(abs);
    return Math.sign(x) * (whole + (abs - whole >= 0.5 ? 1 : 0));
  }

  /** Where a statement of a frame is in its file (1-based line and column); none for LAD/FBD, which runs as translated text. */
  locationOf(f: Frame, offset: number): { uri: string; line: number; column: number; tiaLine?: number } | undefined {
    if (f.block.lad !== undefined) return undefined;
    let uri: string;
    try {
      uri = this.uriOf(f.block);
    } catch {
      return undefined;
    }
    const doc = this.index.docs.get(uri);
    if (!doc) return undefined;
    const p = doc.lines.position(offset);
    const tiaLine = tiaBodyLine(doc, offset);
    return { uri, line: p.line + 1, column: p.character + 1, ...(tiaLine ? { tiaLine } : {}) };
  }

  /** Where a reference's value lives in a frame (the debugger compares writes by place, not by name). */
  where(ref: LRef, frame: Frame | null): { obj: Struct | Value[]; key: string | number } | undefined {
    try {
      return this.locate(ref, frame);
    } catch {
      return undefined;
    }
  }

  /** The statement each statement of a block stands in (an IF's branch, a loop), with the branch's number (-1: ELSE). */
  parentsOf(b: BlockModel): Map<Stmt, { parent: Stmt; branch: number }> {
    const out = new Map<Stmt, { parent: Stmt; branch: number }>();
    let top: Stmt[];
    try {
      top = this.body(b);
    } catch {
      return out;
    }
    const walk = (list: Stmt[] | undefined, parent: Stmt | undefined, branch: number) => {
      for (const s of list ?? []) {
        if (parent) out.set(s, { parent, branch });
        if (s.k === "if") {
          s.branches.forEach((br, i) => walk(br.body, s, i));
          walk(s.else, s, -1);
        } else if (s.k === "case") {
          s.items.forEach((it, i) => walk(it.body, s, i));
          walk(s.else, s, -1);
        } else if (s.k === "for" || s.k === "while" || s.k === "repeat") walk(s.body, s, 0);
      }
    };
    walk(top, undefined, 0);
    return out;
  }

  /** Every statement of a block's code, nested ones too (coverage); none for code the simulator does not run. */
  statementsOf(b: BlockModel): Stmt[] {
    let top: Stmt[];
    try {
      top = b.property ? [...(b.property.get ? this.body(b, "get") : []), ...(b.property.set ? this.body(b, "set") : [])] : this.body(b);
    } catch {
      return [];
    }
    const out: Stmt[] = [];
    const walk = (list: Stmt[] | undefined) => {
      for (const s of list ?? []) {
        out.push(s);
        if (s.k === "if") {
          for (const br of s.branches) walk(br.body);
          walk(s.else);
        } else if (s.k === "case") {
          for (const it of s.items) walk(it.body);
          walk(s.else);
        } else if (s.k === "for" || s.k === "while" || s.k === "repeat") walk(s.body);
      }
    };
    walk(top);
    return out;
  }

  /** File and TIA body lines of an offset (for error messages). */
  errorLines(blockName: string, offset: number) {
    const g = this.index.global(blockName);
    const doc = g ? this.index.docs.get(g.uri) : undefined;
    return doc ? { line: doc.lines.position(offset).line + 1, tiaLine: tiaBodyLine(doc, offset) } : undefined;
  }

  // ------------------------------------------------------------------ values

  /** Constants of a block (VAR CONSTANT), evaluated once; used for array bounds and initial values. */
  /** With `accessor`, the constants a PROPERTY's GET or SET sees (its own, not the other accessor's). */
  private constants(scope: BlockModel | undefined, accessor?: "get" | "set"): Struct {
    if (!scope) return {};
    let byAccessor = this.consts.get(scope);
    if (!byAccessor) this.consts.set(scope, (byAccessor = new Map()));
    let c = byAccessor.get(accessor ?? "");
    if (!c) {
      c = {};
      byAccessor.set(accessor ?? "", c);
      if (scope.kind === "FB")
        for (const parent of this.ancestors(scope).slice(0, -1)) Object.assign(c, this.constants(parent));
      else if (scope.owner) Object.assign(c, this.constants(this.index.global(scope.owner)?.block));
      for (const v of scope.vars)
        if (v.section === "Constant" && !v.isArray && !v.members?.length && (!v.accessor || v.accessor === accessor)) c[v.name.toUpperCase()] = this.defaultValue(v, scope, accessor);
    }
    return c;
  }

  private constFrame(scope: BlockModel | undefined, accessor?: "get" | "set"): Frame {
    const block: BlockModel = scope ?? { kind: "FC", name: "", nameStart: 0, nameEnd: 0, start: 0, end: 0, vars: [], regions: [], refs: [] };
    const temps = { ...this.constants(scope, accessor) };
    // inside a GVL, its constants are also reachable qualified: ARRAY[0..GVL_Cfg.N_ITEMS - 1]
    if (scope?.kind === "GVL") temps[scope.name.toUpperCase()] = this.constants(scope);
    return { block, mem: {}, temps };
  }

  private constValue(text: string, scope: BlockModel | undefined, accessor?: "get" | "set"): number {
    const t = text.trim();
    if (/^[-+]?\d+$/.test(t)) return Number(t);
    let v: Value;
    try {
      const [s] = parseBody(`#__c := ${t};`);
      v = s?.k === "assign" ? this.eval(s.value, this.constFrame(scope, accessor)) : undefined;
    } catch {
      v = undefined;
    }
    if (typeof v !== "number" || !Number.isInteger(v)) throw new SimError(`array bound ${t} is not a constant the simulator can evaluate (literals, block constants and GVL constants are supported)`, scope?.name);
    return v;
  }

  private bounds(dim: string, scope: BlockModel | undefined, accessor?: "get" | "set"): [number, number] {
    const at = dim.indexOf("..");
    if (at < 0) {
      if (dim.trim() === "*") return [0, -1]; // Array[*] parameter: sized by the caller
      throw new SimError(`array dimension ${dim.trim()} is not a range`, scope?.name);
    }
    return [this.constValue(dim.slice(0, at), scope, accessor), this.constValue(dim.slice(at + 2), scope, accessor)];
  }

  /** With `accessor`: as a PROPERTY's GET or SET sees it (its own constants, for initial values and array bounds). */
  defaultValue(decl: Decl, scope?: BlockModel, accessor?: "get" | "set"): Value {
    if (decl.isArray) {
      const shape = splitArrayType(decl.type);
      if (!shape) return { __array: true, lo: 0, items: [] };
      const dims = shape.dims.map((d) => this.bounds(d, scope, accessor));
      // the element keeps the struct members / named type; only the outer `Array[..] of` is removed
      const element: Decl = { type: shape.element, typeRef: decl.typeRef, isArray: /^array\b/i.test(shape.element), members: decl.members };
      const build = (k: number): Value => {
        if (k === dims.length) return this.defaultValue(element, scope, accessor);
        const [lo, hi] = dims[k]!;
        return { __array: true, lo, items: Array.from({ length: Math.max(0, hi - lo + 1) }, () => build(k + 1)) };
      };
      return build(0);
    }
    if (decl.members?.length) return this.structOf(decl.members, scope, accessor);
    let v: Value;
    const t = (decl.typeRef ?? decl.type).replace(/^"|"$/g, "");
    if (/^BOOL$/i.test(t)) v = false;
    else if (INT_TYPES.test(t) || REAL_TYPES.test(t) || TIME_TYPES.test(t)) v = 0;
    else if (STRING_TYPES.test(t.replace(/\[.*$/, ""))) v = "";
    else {
      const g = this.index.global(t);
      const sys = SYSTEM_TYPES.get(t.toUpperCase());
      // TYPE T_Buf : ARRAY[0..9] OF BYTE; END_TYPE: a value of the type it names
      if (g?.block?.alias) return this.defaultValue({ ...g.block.alias, ...(decl.init !== undefined ? { init: decl.init } : {}) }, g.block);
      // a variable of an INTERFACE refers to an FB instance; until assigned it is 0, as on the PLC
      if (g?.block?.interface) return 0;
      if (g?.block?.enumValues) {
        const def = g.block.enumDefault?.toUpperCase();
        v = (g.block.enumValues.find((e) => e.name.toUpperCase() === def) ?? g.block.enumValues[0])?.value ?? 0;
      } else if (g?.block?.kind === "UDT") v = this.structOf(g.block.vars, g.block);
      else if (g?.block?.kind === "FB") v = this.newInstance(g.block.name);
      else if (STANDARD_BY_NAME.get(t.toUpperCase())?.kind === "functionBlock") v = this.newInstance(t);
      else if (sys) {
        v = Object.fromEntries(sys.map((m) => [m.name.toUpperCase(), this.defaultValue({ type: m.type, typeRef: m.typeRef ?? m.type, isArray: !!m.isArray })]));
        // a DTL nobody set is DTL#1970-01-01-00:00:00, a Thursday (WEEKDAY 5), as in TIA Portal
        if (/^DTL$/i.test(t)) Object.assign(v as Struct, { YEAR: 1970, MONTH: 1, DAY: 1, WEEKDAY: 5 });
      }
      else v = 0; // unknown elementary type (Variant, system types, …): treated as a number
    }
    if (decl.init !== undefined && !isInstance(v) && typeof v !== "object") {
      try {
        const [s] = parseBody(`#__init := ${decl.init};`);
        if (s?.k === "assign") v = this.eval(s.value, this.constFrame(scope, accessor));
      } catch {
        /* complex initializers (array lists) keep the default */
      }
    }
    return typeof v === "number" && /^REAL$/i.test(t) ? Math.fround(v) : v;
  }

  private structOf(vars: VarDecl[], scope?: BlockModel, accessor?: "get" | "set"): Struct {
    const s: Struct = {};
    for (const m of vars) s[m.name.toUpperCase()] = this.defaultValue(m, scope, accessor);
    return s;
  }

  /** Oldest ancestor first. Invalid inheritance must fail before allocating any memory. */
  private ancestors(b: BlockModel, seen = new Set<BlockModel>()): BlockModel[] {
    if (seen.has(b)) throw new SimError(`inheritance cycle at ${b.name}`, b.name);
    seen.add(b);
    const parents = (b.extends ?? []).map((name) => {
      const parent = this.index.global(name, this.uriOf(b))?.block;
      if (parent?.kind !== "FB") throw new SimError(`${b.name} extends ${name}, which is not a function block in the workspace`, b.name);
      return parent;
    });
    const chain = parents.flatMap((p) => this.ancestors(p, seen));
    seen.delete(b);
    return [...chain, b];
  }

  /** FB storage cannot redeclare inherited variables. Method locals and TEMP live in their own scope. */
  private instanceVars(b: BlockModel): { decl: VarDecl; scope: BlockModel }[] {
    // looked up on every variable access: the chain is walked once per block
    const cached = this.instanceVarCache.get(b);
    if (cached) return cached;
    const vars = new Map<string, { decl: VarDecl; scope: BlockModel }>();
    for (const scope of this.ancestors(b))
      for (const decl of scope.vars) {
        const key = decl.name.toUpperCase();
        if (decl.section !== "Temp" && decl.section !== "Constant" && !vars.has(key)) vars.set(key, { decl, scope });
      }
    const list = [...vars.values()];
    this.instanceVarCache.set(b, list);
    return list;
  }

  private callVars(b: BlockModel): VarDecl[] {
    return b.kind === "FB" && !b.owner ? this.instanceVars(b).map((v) => v.decl) : b.vars;
  }

  newInstance(fbName: string): Instance {
    const std = STANDARD_BY_NAME.get(fbName.toUpperCase());
    const stub = this.stubOf(fbName);
    if (std?.kind === "functionBlock") {
      const mem: Struct = {};
      for (const p of std.params) mem[p.name.toUpperCase()] = /Bool/i.test(p.type) ? false : 0;
      return { __fb: std.name, mem: stub ? Object.assign(mem, copyValue(stub) as Struct) : mem, std: {} };
    }
    // a stubbed FB nobody describes (a system FB, a missing block): its members are the stub's, then what calls and tests name
    if (stub && !this.index.global(fbName)?.block) return { __fb: fbName, mem: copyValue(stub) as Struct, stub: true };
    const b = this.block(fbName);
    if (b.kind !== "FB" && b.kind !== "PRG") throw new SimError(`"${fbName}" is ${b.kind}, not a function block`);
    const vars = this.instanceVars(b);
    const mem: Struct = {};
    for (const { decl, scope } of vars) mem[decl.name.toUpperCase()] = this.defaultValue(decl, scope);
    this.stubMembers(mem, vars.map((v) => v.decl));
    return { __fb: b.name, mem: stub ? Object.assign(mem, copyValue(stub) as Struct) : mem };
  }

  // ------------------------------------------------------------------ stubs (rung test: stubs:)

  /**
   * What a test stands in for, by block, instruction or technology object name (upper case, no quotes): the values
   * its outputs start with. Only what is named here is stubbed.
   */
  stubs = new Map<string, Struct>();
  /** How often each stub was called (a technology object: used) since the simulator started. */
  readonly stubCalls = new Map<string, number>();
  /** Values a test gives hardware identifiers ("Rack~Module"), system constants of a device configuration rung does not have. */
  hardwareIds = new Map<string, number>();

  private stubOf(name: string): Struct | undefined {
    return this.stubs.size ? this.stubs.get(name.replace(/^"|"$/g, "").toUpperCase()) : undefined;
  }

  private stubCalled(name: string) {
    const k = name.replace(/^"|"$/g, "").toUpperCase();
    this.stubCalls.set(k, (this.stubCalls.get(k) ?? 0) + 1);
  }

  /** Multi-instances of a stubbed type that structOf left as placeholders (a type the workspace does not have) get their stub instance. */
  private stubMembers(mem: Struct, vars: VarDecl[]) {
    if (!this.stubs.size) return;
    for (const v of vars) {
      const shape = v.isArray ? splitArrayType(v.type) : undefined;
      const type = (shape ? shape.element : (v.typeRef ?? v.type)).replace(/^"|"$/g, "");
      if (!this.stubOf(type) || this.index.global(type)?.block || STANDARD_BY_NAME.has(type.toUpperCase())) continue;
      const fill = (x: Value): Value => (isArray(x) ? { ...x, items: x.items.map(fill) } : isInstance(x) ? x : this.newInstance(type));
      mem[v.name.toUpperCase()] = fill(mem[v.name.toUpperCase()]);
    }
  }

  /** One call of a stubbed FB: the arguments reach its members, its outputs go back to the caller, no code runs. */
  private runStub(inst: Instance, args: { name?: string; out?: boolean; value: Expr }[], caller: Frame | null) {
    this.stubCalled(inst.__fb);
    const b = inst.stub ? undefined : this.index.global(inst.__fb)?.block;
    if (!inst.stub) {
      // a type with an interface (a user FB, an IEC FB): its parameters as declared
      this.bindInputs(inst.mem, b?.kind === "FB" ? b : null, args, caller);
      this.bindOutputs(inst.mem, b?.kind === "FB" ? b : null, args, caller);
      return;
    }
    for (const a of args) {
      if (!a.name) throw new SimError(`${inst.__fb} is stubbed: name its arguments (REQ := ...), the stub has no parameter list`, caller?.block.name);
      const key = a.name.toUpperCase();
      if (!a.out) inst.mem[key] = copyValue(this.eval(a.value, caller));
      else if (!(key in inst.mem)) {
        // an output first named here starts at its type's default, like a fresh FB's
        const d = a.value.k === "ref" ? this.declOf(a.value.ref, caller) : undefined;
        inst.mem[key] = d ? this.defaultValue(d) : 0;
      }
    }
    for (const a of args) if (a.out && a.value.k === "ref") this.write(a.value.ref, inst.mem[a.name!.toUpperCase()], caller);
  }

  /** A call of a stubbed FC or function: inputs are evaluated, outputs and the return value come from the stub. */
  private callStub(name: string, c: Extract<Expr, { k: "call" }>, frame: Frame | null, stub: Struct): Value {
    this.stubCalled(name);
    const b = this.index.global(name)?.block;
    // A quoted call without an exported block could be an instance DB.
    const opaque = !b && c.callee.root.kind === "global" && !name.includes("~") ? this.global(name, false) : undefined;
    const inst = opaque && opaque.obj[opaque.key];
    const values = isInstance(inst) ? inst.mem : stub;
    for (const a of c.args) {
      const key = a.name?.toUpperCase();
      const inOut = !!key && !!b?.vars.some((v) => v.section === "InOut" && v.name.toUpperCase() === key);
      if ((a.out || inOut) && a.value.k === "ref") {
        if (key && Object.hasOwn(values, key)) this.write(a.value.ref, values[key], frame);
      } else {
        const value = this.eval(a.value, frame);
        if (key && isInstance(inst)) inst.mem[key] = copyValue(value);
      }
    }
    if ("RET_VAL" in values) return copyValue(values.RET_VAL);
    return b?.returnType && !/^void$/i.test(b.returnType) ? this.defaultValue({ type: b.returnType, typeRef: b.returnType, isArray: false }, b) : 0;
  }

  /** IEC 61131-3 globals are referenced without quotes: GVL lists, their variables and PROGRAMs. */
  isIecGlobal(name: string): boolean {
    const k = this.index.global(name);
    return k?.kind === "GVAR" || k?.block?.kind === "GVL" || k?.block?.kind === "PRG";
  }

  /** Global DB memory or tag value, created on first use from the workspace. */
  private global(name: string, countUse = true): { obj: Struct; key: string } {
    const key = name.toUpperCase();
    if (!(key in this.globals)) {
      this.onMissingGlobal?.(name);
      const g = this.index.global(name);
      if (g?.kind === "GVAR") return { obj: this.global(g.gvar!.list).obj[g.gvar!.list.toUpperCase()] as Struct, key: g.name.toUpperCase() };
      if (g?.block?.kind === "GVL" || g?.block?.kind === "PRG") this.globals[key] = g.block.kind === "GVL" ? this.structOf(g.block.vars, g.block) : this.newInstance(g.block.name);
      else if (g?.block?.kind === "DB") {
        const b = g.block;
        const of = b.dbOf ? this.index.global(b.dbOf)?.block : undefined;
        const value: Value = b.dbOf ? (of?.kind === "UDT" ? this.structOf(of.vars, of) : this.newInstance(b.dbOf)) : this.structOf(b.vars, b);
        this.globals[key] = value;
        this.applyStartValues(b, value);
      } else if (g?.tag) {
        // PLC tags start at their type's default; user constants from a tag table have a value
        this.globals[key] = this.defaultValue({ type: g.tag.dataType, typeRef: g.tag.dataType, isArray: false, ...(g.tag.value !== undefined ? { init: g.tag.value } : {}) });
      }
      else if (g?.kind === "OBJECT") {
        // a stubbed technology object: its members as the stub names them, readable, settable and callable like an instance
        const stub = this.stubOf(name);
        if (!stub) throw this.objectError(name);
        this.globals[key] = { __fb: g.name, mem: copyValue(stub) as Struct, stub: true };
        if (countUse) this.stubCalled(name);
      } else if (name.includes("~")) {
        // a hardware identifier: its value is in the device configuration, which rung does not have offline
        const id = this.hardwareIds.get(key);
        if (id === undefined) throw new SimError(`"${name}" is a hardware identifier: it has no value offline; give it one in the test (stubs: { '"${name}"': 257 })`);
        this.globals[key] = id;
        this.stubCalled(name);
      } else if (!g && this.stubOf(name)) {
        // a data block the workspace does not have (a library or system FB's instance DB left out of the export):
        // its members as the stub names them, readable and settable like a technology object's
        this.globals[key] = { __fb: name.replace(/^"|"$/g, ""), mem: copyValue(this.stubOf(name)!) as Struct, stub: true };
        if (countUse) this.stubCalled(name);
      } else throw new SimError(`"${name}" is not a data block or tag in the workspace: give it a stub (stubs: { '"${name}"': { member: value } })`);
    }
    return { obj: this.globals, key };
  }

  /** DB start values from the BEGIN part (`cnt := 200;`, `T1.PT := T#2s;`) override declared defaults. */
  private applyStartValues(b: BlockModel, value: Value) {
    if (b.bodyStart === undefined) return;
    const mem = isInstance(value) ? value.mem : (value as Struct);
    // "Valve 1".delay := T#2s; names the DB's own member, as Counter := 0; does
    const own = (s: Stmt): Stmt => (s.k === "assign" && s.target.root.kind === "global" && s.target.root.name.toUpperCase() in mem ? { ...s, target: { ...s.target, root: { kind: "ident", name: s.target.root.name } } } : s);
    const stmts = this.body(b).map(own);
    if (!stmts.length) return;
    this.exec(stmts, { block: b, mem, temps: {} });
  }

  // ------------------------------------------------------------------ references

  /** Where a reference lives. A bound REFERENCE TO is followed to its target unless `raw` (REF= rebinds the variable itself). */
  private locate(ref: LRef, frame: Frame | null, raw = false, assign = false): { obj: Struct | Value[]; key: string | number } {
    let obj: Struct | Value[];
    let key: string | number;
    let path = ref.path;
    const root = ref.root.name.toUpperCase();
    const follow = () => {
      for (let v = (obj as Struct)[key as string] ?? (obj as Value[])[key as number]; isPointer(v) && v.ref; v = (obj as Struct)[key as string] ?? (obj as Value[])[key as number])
        ({ obj, key } = this.placeOf(v));
    };
    const first = path[0];
    const second = path[1];
    if (root === "THIS" && ref.root.kind === "ident" && first && "deref" in first) {
      // THIS^.x: the variable x of the instance the FB or METHOD runs on, even where a local has the same name
      if (!frame?.inst) throw new SimError("THIS^ outside a function block", frame?.block.name, ref.start);
      if (!second || !("member" in second)) throw new SimError("THIS^ needs a member, e.g. THIS^.nCount", frame.block.name, ref.start);
      obj = frame.inst.mem;
      key = second.member.toUpperCase();
      if (!(key in obj)) throw new SimError(`${second.member} is not a variable of ${frame.inst.__fb}`, frame.block.name, ref.start);
      path = path.slice(2);
    } else if (ref.root.kind === "global") ({ obj, key } = this.global(ref.root.name));
    else {
      if (!frame) throw new SimError(`#${ref.root.name} used outside a block`);
      if (root in frame.temps) obj = frame.temps;
      else if (root in frame.mem) obj = frame.mem;
      else if (root === frame.block.name.toUpperCase() && frame.block.kind === "FC") obj = frame.temps; // FC return value
      else if (root.startsWith(ENO_LOCAL)) obj = frame.temps; // ENO := ..., SAVE: the block's enable output; STL local data bits
      else if (ref.root.kind === "ident" && frame.block.kind === "DB") obj = frame.mem;
      else if (ref.root.kind === "ident" && this.isIecGlobal(ref.root.name)) ({ obj, key } = this.global(ref.root.name));
      else if (root === "ENO" && ref.root.kind === "ident" && !path.length && !this.isIec(frame.block)) {
        // SCL reads its own ENO: TRUE until the block clears it (PLCSIM Advanced V21)
        if (!(ENO_LOCAL in frame.temps)) frame.temps[ENO_LOCAL] = true;
        return { obj: frame.temps, key: ENO_LOCAL };
      } else throw new SimError(`#${ref.root.name} is not declared in ${frame.block.name}`, frame.block.name, ref.start);
      key = root;
    }
    for (const seg of path) {
      follow();
      let cur: Value = (obj as Struct)[key as string] ?? (obj as Value[])[key as number];
      if ("deref" in seg) {
        // p^: the value p points to (ADR(x))
        if (!isPointer(cur)) throw new SimError(cur === 0 || cur === undefined ? "^ on a pointer that points nowhere (0)" : "^ on a value that is not a pointer", frame?.block.name, ref.start);
        ({ obj, key } = cur.__ptr);
        continue;
      }
      const stubbed = isInstance(cur) && cur.stub ? cur.__fb : undefined;
      // Q of CTU / CTD called on IEC_COUNTER data, as a ladder box reads it, is QU / QD
      const counterQ = isInstance(cur) ? cur.std?.q : undefined;
      if (isInstance(cur)) cur = cur.mem;
      if ("member" in seg) {
        if (typeof cur !== "object" || cur === null || isArray(cur)) throw new SimError(`${seg.member}: not a structure`, frame?.block.name, ref.start);
        obj = cur as Struct;
        key = seg.member.toUpperCase();
        if (key === "Q" && !(key in obj) && typeof counterQ === "string") key = counterQ;
        if (!(key in obj) && !(stubbed && assign && seg === path.at(-1)))
          throw new SimError(stubbed ? `${seg.member} is not a member of the stub of ${stubbed}: give it a start value in the test (stubs: { ${stubbed}: { ${seg.member}: … } })` : `${seg.member} is not a member`, frame?.block.name, ref.start);
      } else if ("index" in seg) {
        for (let d = 0; d < seg.index.length; d++) {
          const arr = d === 0 ? cur : (obj as Value[])[key as number];
          if (!isArray(arr as Value)) throw new SimError("indexing a value that is not an array", frame?.block.name, ref.start);
          const a = arr as ArrayValue;
          const idx = Number(this.eval(seg.index[d]!, frame));
          if (!Number.isInteger(idx) || idx < a.lo || idx >= a.lo + a.items.length) throw new SimError(`array index ${idx} out of range ${a.lo}..${a.lo + a.items.length - 1}`, frame?.block.name, ref.start);
          obj = a.items;
          key = idx - a.lo;
        }
      } else throw new SimError("slice access (.%X, .%B, .%W, .%D) must come last", frame?.block.name, ref.start);
    }
    if (!raw) follow();
    return { obj, key };
  }

  /** An enumeration value (E_State.Idle, E_State#Idle, or a bare Idle in IEC code) where no variable has the name. */
  private enumConst(ref: LRef, frame: Frame | null): number | undefined {
    if (ref.root.kind !== "ident") return undefined;
    const root = ref.root.name.toUpperCase();
    if (frame && (root in frame.temps || root in frame.mem)) return undefined;
    const seg = ref.path[0];
    if (ref.path.length === 1 && seg && "member" in seg) {
      const u = seg.member.toUpperCase();
      return this.index.global(ref.root.name)?.block?.enumValues?.find((e) => e.name.toUpperCase() === u)?.value;
    }
    if (ref.path.length || this.isIecGlobal(ref.root.name)) return undefined;
    if (!this.bareEnums) {
      // an enumerator two types share is ambiguous without its type: left out
      const seen = new Map<string, number | null>();
      for (const g of this.index.allGlobals())
        for (const e of g.block?.enumValues ?? []) seen.set(e.name.toUpperCase(), seen.has(e.name.toUpperCase()) ? null : e.value);
      this.bareEnums = new Map([...seen].filter((x): x is [string, number] => x[1] !== null));
    }
    return this.bareEnums.get(root);
  }
  private bareEnums?: Map<string, number>;

  /** #s[i] on a STRING or WSTRING: its i-th character, counted from 1 (out of the current length is an error, as on the CPU). */
  private charAt(ref: LRef, frame: Frame | null): { base: LRef; at: number } | undefined {
    const last = ref.path[ref.path.length - 1];
    if (!last || !("index" in last) || last.index.length !== 1) return undefined;
    const base = { ...ref, path: ref.path.slice(0, -1) };
    const d = this.declOf(base, frame);
    if (!d || d.isArray || !/^W?STRING\s*(\[|$)/i.test((d.typeRef ?? d.type).trim())) return undefined;
    const at = Number(this.eval(last.index[0]!, frame));
    const length = String(this.read(base, frame) ?? "").length;
    if (!Number.isInteger(at) || at < 1 || at > length) throw new SimError(`character ${at} of a string of ${length} characters`, frame?.block.name, ref.start);
    return { base, at };
  }

  read(ref: LRef, frame: Frame | null): Value {
    const en = this.enumConst(ref, frame);
    if (en !== undefined) return en;
    const last = ref.path[ref.path.length - 1];
    if (last && "slice" in last) return sliceGet(this.read({ ...ref, path: ref.path.slice(0, -1) }, frame), last);
    const ch = this.charAt(ref, frame);
    if (ch) return String(this.read(ch.base, frame) ?? "")[ch.at - 1] ?? "";
    const p = this.propertyAt(ref, frame);
    if (p) return this.runProperty(p.inst, p.prop, "get");
    this.syncViewsOf(ref, frame);
    const { obj, key } = this.locate(ref, frame);
    const v = (obj as Struct)[key as string] ?? (obj as Value[])[key as number];
    // an FB instance is read to be called: its members refuse when the call reads them
    const why = this.marked ? this.unset.get(obj)?.get(key) ?? (isInstance(v) ? undefined : this.unsetInside(v)) : undefined;
    if (why === "temp") throw new SimError(`#${ref.root.name} is read before this cycle wrote it: a temporary has no value from before the cycle`, frame?.block.name, ref.start);
    if (why) throw new SimError(`${ref.root.kind === "global" ? `"${ref.root.name}"` : ref.root.name}: a value this sample did not capture is read`, frame?.block.name, ref.start);
    return v;
  }

  write(ref: LRef, value: Value, frame: Frame | null) {
    const last = ref.path[ref.path.length - 1];
    if (last && "slice" in last) {
      const base = { ...ref, path: ref.path.slice(0, -1) };
      const d = this.declOf(base, frame);
      const of = d && !d.isArray ? INT_WIDTH[(d.typeRef ?? d.type).replace(/^"|"$/g, "").toUpperCase()] : undefined;
      this.write(base, sliceSet(this.read(base, frame), last, value, of), frame);
      return;
    }
    const ch = this.charAt(ref, frame);
    if (ch) {
      const text = String(this.read(ch.base, frame) ?? "");
      this.write(ch.base, text.slice(0, ch.at - 1) + String(value ?? "").slice(0, 1) + text.slice(ch.at), frame);
      return;
    }
    const p = this.propertyAt(ref, frame);
    if (p) {
      this.runProperty(p.inst, p.prop, "set", value);
      return;
    }
    const { obj, key } = this.locate(ref, frame, false, true);
    // an assigned structure or array is copied, as on the PLC: #b := #a; then #a.x := 5; leaves #b.x alone
    (obj as Record<string | number, Value>)[key] =
      typeof value === "number" ? fitNumber(value, this.declOf(ref, frame)) : typeof value === "string" ? fitString(value, this.declOf(ref, frame)) : copyValue(value);
    this.unset.get(obj)?.delete(key);
    this.syncViewsOf(ref, frame);
    this.onWrite?.(obj, key, (obj as Record<string | number, Value>)[key]!, frame);
  }

  /** Before a read and after a write of a variable seen through AT: its other views follow. */
  private syncViewsOf(ref: LRef, frame: Frame | null) {
    if (!frame || ref.root.kind === "global") return;
    const groups = this.views.get(frame.block);
    if (!groups?.length) return;
    const root = ref.root.name.toUpperCase();
    for (const g of groups) if (g.names.has(root)) this.syncView(g, frame);
  }

  /** Registers every elementary leaf of fresh TEMP storage as not written yet (only while guardTemps is on). */
  private markUnset<T extends Struct | Value[]>(storage: T): T {
    if (this.guardTemps) for (const key of Object.keys(storage)) this.mark(storage, Array.isArray(storage) ? Number(key) : key, "temp");
    return storage;
  }

  /** A native sample holds some members of an instance: every leaf of `mem` counts as not captured until filled. */
  uncapturedIn(mem: Struct): void {
    for (const key of Object.keys(mem)) this.mark(mem, key, "uncaptured");
  }

  /** A copy of `value` where every leaf still marked "not captured" is null: shown as unknown, not as its default. */
  withoutUncaptured(value: Value): Value {
    const copy = (v: Value): Value => {
      if (!v || typeof v !== "object" || isPointer(v)) return v;
      if (isInstance(v)) return { ...v, mem: copy(v.mem) as Struct } as Value;
      if (isArray(v)) { const a = v as ArrayValue; return { ...a, items: a.items.map((x, i) => this.unset.get(a.items)?.get(i) === "uncaptured" ? null : copy(x)) } as unknown as Value; }
      const out: Struct = Object.create(null);
      for (const [k, x] of Object.entries(v as Struct)) out[k] = this.unset.get(v as Struct)?.get(k) === "uncaptured" ? (null as unknown as Value) : copy(x);
      return out;
    };
    return copy(value);
  }

  /** Puts a captured value at its place and takes the "not captured" mark off it. */
  fill(container: Struct | Value[], key: string | number, value: Value): void {
    (container as Record<string | number, Value>)[key] = value;
    this.unset.get(container)?.delete(key);
  }

  /** This leaf holds no known value (again): reading it refuses. */
  uncapturedAt(container: Struct | Value[], key: string | number): void {
    this.mark(container, key, "uncaptured");
  }

  /** A capture holds some members of this global: every leaf counts as not captured until the capture writes it. */
  uncaptured(name: string): void {
    this.mark(this.globals, name.toUpperCase(), "uncaptured");
  }

  private mark(container: Struct | Value[], key: string | number, why: "temp" | "uncaptured"): void {
    let v = (container as Record<string | number, Value>)[key];
    if (isInstance(v)) v = v.mem;
    if (isArray(v)) (v as ArrayValue).items.forEach((_, i) => this.mark((v as ArrayValue).items, i, why));
    else if (v && typeof v === "object" && !isPointer(v)) for (const k of Object.keys(v)) this.mark(v as Struct, k, why);
    else if (!isInstance(v)) {
      this.marked = true;
      const map = this.unset.get(container) ?? new Map();
      map.set(key, why);
      this.unset.set(container, map);
    }
  }

  private unsetInside(v: Value): "temp" | "uncaptured" | undefined {
    if (isInstance(v)) v = v.mem;
    if (!v || typeof v !== "object" || isPointer(v)) return undefined;
    const container = isArray(v) ? (v as ArrayValue).items : (v as Struct);
    const own = this.unset.get(container);
    if (own?.size) return own.values().next().value;
    for (const x of Object.values(container)) { const why = this.unsetInside(x as Value); if (why) return why; }
    return undefined;
  }

  // ------------------------------------------------------------------ static types (REAL vs integer division)

  /**
   * The elementary type an expression has, where the source says it: a variable's declaration, a typed literal
   * (WORD#16#00FF), a conversion (INT_TO_WORD), and NOT or a bit operation of those. Integer widths follow it.
   */
  private staticDecl(e: Expr, frame: Frame | null): Decl | undefined {
    const named = (t: string): Decl => ({ type: t, typeRef: t, isArray: false });
    const realOf = (values: Expr[], always = false): Decl | undefined => {
      const types = values.map((v) => this.staticDecl(v, frame)).map((d) => (d?.typeRef ?? d?.type)?.toUpperCase());
      return types.includes("LREAL") ? named("LREAL") : always || types.includes("REAL") ? named("REAL") : undefined;
    };
    switch (e.k) {
      case "ref":
        return this.declOf(e.ref, frame);
      case "lit":
        return e.type === "real" ? named(e.typeName ?? "REAL") : e.typeName && INT_WIDTH[e.typeName] ? named(e.typeName) : undefined;
      case "un":
        return this.staticDecl(e.e, frame);
      case "bin":
        if (["AND", "&", "OR", "XOR"].includes(e.op)) return this.staticDecl(e.l, frame) ?? this.staticDecl(e.r, frame);
        if (!["+", "-", "*", "/", "MOD", "**"].includes(e.op)) return undefined;
        return realOf([e.l, e.r], e.op === "**") ?? (e.op === "**" || this.isIec(frame?.block) ? undefined : this.intOperation([e.l, e.r], frame));
      case "call": {
        if (e.callee.path.length) return undefined;
        const typed = typedInstruction(e.callee.root.name);
        if (typed) return named(typed.type);
        // a shift or rotation has the width of its input: NOT SHL(IN := BYTE#16#01, N := 1) is a BYTE
        if (/^(SHL|SHR|ROL|ROR)$/i.test(e.callee.root.name)) {
          const input = e.args.find((a) => a.name?.toUpperCase() === "IN") ?? e.args.find((a) => !a.name);
          const d = input ? this.staticDecl(input.value, frame) : undefined;
          if (d) return d;
          const v = input?.value;
          if (/^(ROL|ROR)$/i.test(e.callee.root.name) && v?.k === "lit" && v.type === "int" && typeof v.value === "number" && v.value >= 0)
            return named(v.value <= 0xff ? "BYTE" : v.value <= 0xffff ? "WORD" : v.value <= 0xffff_ffff ? "DWORD" : "LWORD");
          return undefined;
        }
        const to = /_TO_([A-Z]+)$/i.exec(e.callee.root.name)?.[1]?.toUpperCase();
        if (to && (INT_WIDTH[to] || REAL_TYPES.test(to))) return named(to);
        const upper = e.callee.root.name.toUpperCase();
        // IEC EXPT always returns floating point, including integer inputs. TwinCAT documents LREAL.
        if (upper === "EXPT" && this.isIec(frame?.block)) return named("LREAL");
        if (/^(SQRT|SQR|LN|LOG|EXP|EXPT|SIN|COS|TAN|ASIN|ACOS|ATAN|NORM_X)$/.test(upper)) return realOf(e.args.map((a) => a.value), true);
        if (upper === "RUNTIME") return named("LREAL");
        if (/^(ABS|MIN|MAX|LIMIT|SEL|MUX|SCALE_X)$/.test(upper)) {
          const values = e.args.filter((a, i) => !(upper === "SEL" && (a.name?.toUpperCase() === "G" || (!a.name && i === 0))) && !(upper === "MUX" && (a.name?.toUpperCase() === "K" || (!a.name && i === 0))));
          return realOf(values.map((a) => a.value)) ?? (this.isIec(frame?.block) ? undefined : this.intOperation(values.map((a) => a.value), frame));
        }
        const b = this.index.global(e.callee.root.name)?.block;
        return b?.returnType ? named(b.returnType) : undefined;
      }
      default:
        return undefined;
    }
  }

  /**
   * The integer type an S7-1500 computes `l op r` in (PLCSIM Advanced V21): the operands' type, the wider one when
   * they differ, the other operand's for an untyped literal. Each step wraps in it: 254 + 255 of a USInt is 253
   * before MAX sees it. Unknown (no wrap) when both sides have the same width and different signs.
   */
  private intOperation(operands: Expr[], frame: Frame | null): Decl | undefined {
    const untyped = (x: Expr): boolean => (x.k === "lit" && x.type === "int" && !x.typeName) || (x.k === "un" && x.op !== "NOT" && untyped(x.e));
    let t: string | undefined;
    for (const x of operands) {
      if (untyped(x)) continue;
      const d = this.staticDecl(x, frame);
      const a = d && !d.isArray ? (d.typeRef ?? d.type).replace(/^"|"$/g, "").toUpperCase() : undefined;
      if (!a || !INT_WIDTH[a]) return undefined;
      if (t && t !== a) {
        if (INT_WIDTH[a]![0] === INT_WIDTH[t]![0]) return undefined;
        if (INT_WIDTH[a]![0] < INT_WIDTH[t]![0]) continue;
      }
      t = a;
    }
    return t ? { type: t, typeRef: t, isArray: false } : undefined;
  }

  /** Width and sign of a Siemens integer expression (undefined: real, unknown, or an IEC block). */
  private intWidth(e: Expr, frame: Frame | null): [number, boolean] | undefined {
    if (this.isIec(frame?.block)) return undefined;
    const d = this.staticDecl(e, frame);
    return d && !d.isArray ? INT_WIDTH[(d.typeRef ?? d.type).replace(/^"|"$/g, "").toUpperCase()] : undefined;
  }

  /** Declared type of a reference, when the workspace knows it. */
  declOf(ref: LRef, frame: Frame | null): Decl | undefined {
    let d: Decl | undefined;
    const name = ref.root.name.toUpperCase();
    let path = ref.path;
    const fbVar = (n: string) => (frame?.inst ? this.instanceVars(this.block(frame.inst.__fb)).find((x) => x.decl.name.toUpperCase() === n)?.decl : undefined);
    const [p0, p1] = path;
    if (name === "THIS" && p0 && "deref" in p0 && p1 && "member" in p1) {
      d = fbVar(p1.member.toUpperCase());
      path = path.slice(2);
    } else if (ref.root.kind !== "global" && frame) {
      const b = frame.block;
      d = (b.kind === "FB" && !b.owner ? [...b.vars.filter((v) => v.section === "Temp" || v.section === "Constant"), ...this.callVars(b)] : b.vars).find((x) => x.name.toUpperCase() === name && (!x.accessor || x.accessor === frame.accessor));
      if (!d && name === b.name.toUpperCase() && b.returnType) d = { type: b.returnType, typeRef: b.returnType, isArray: false };
      if (!d && b.kind === "DB" && b.dbOf) d = this.index.membersOfType(b.dbOf).find((m) => m.name.toUpperCase() === name);
      if (!d && (b.owner || b.kind === "FB")) d = fbVar(name); // a METHOD sees inherited storage too
    }
    if (!d && name !== "THIS") {
      const g = this.index.global(ref.root.name);
      if (g?.gvar) d = g.gvar.decl;
      else if (g?.tag) d = { type: g.tag.dataType, typeRef: g.tag.dataType, isArray: false };
      else if (g?.block && (g.block.kind === "DB" || g.block.kind === "GVL" || g.block.kind === "PRG")) d = { type: g.name, typeRef: g.name, isArray: false };
    }
    for (const seg of path) {
      if (!d) return undefined;
      d = targetDecl(d, /^REFERENCE\s+TO\s+/i);
      if ("deref" in seg) {
        d = targetDecl(d, /^POINTER\s+TO\s+/i);
        continue;
      }
      if ("member" in seg) {
        const u = seg.member.toUpperCase();
        const type = this.index.global(d.typeRef ?? d.type)?.block;
        d = type?.kind === "FB" ? this.instanceVars(type).find((v) => v.decl.name.toUpperCase() === u)?.decl : this.index.membersOf(d as Member).find((m) => m.name.toUpperCase() === u);
      } else if ("index" in seg) {
        const shape = d.isArray ? splitArrayType(d.type) : undefined;
        if (!shape) return undefined;
        d = { type: shape.element, typeRef: d.typeRef, isArray: /^array\b/i.test(shape.element), members: d.members };
      } else d = { type: ({ X: "Bool", B: "Byte", W: "Word", D: "DWord" } as const)[seg.slice], isArray: false }; // .%B is a Byte, .%W a Word
    }
    return d && targetDecl(d, /^REFERENCE\s+TO\s+/i);
  }

  /** Whether an operand is a DATE, a TIME_OF_DAY or a TIME, by its declaration or its literal. */
  private dateKind(e: Expr, frame: Frame | null): "DATE" | "TOD" | "TIME" | undefined {
    if (e.k === "lit") return e.typeName === "DATE" ? "DATE" : e.typeName === "TOD" ? "TOD" : e.type === "time" ? "TIME" : undefined;
    const d = e.k === "ref" ? this.staticDecl(e, frame) : undefined;
    const t = (d?.typeRef ?? d?.type)?.toUpperCase();
    return t === "DATE" ? "DATE" : t === "TOD" || t === "TIME_OF_DAY" ? "TOD" : t === "TIME" ? "TIME" : undefined;
  }

  private kindOf(e: Expr, frame: Frame | null): Kind {
    switch (e.k) {
      case "lit":
        return e.type === "real" ? "real" : e.type === "int" || e.type === "time" ? "int" : "unknown";
      case "un":
        return this.kindOf(e.e, frame);
      case "bin":
        if (e.op === "**") return "real";
        if (!["+", "-", "*", "/", "MOD"].includes(e.op)) return "unknown";
        return combine(this.kindOf(e.l, frame), this.kindOf(e.r, frame));
      case "ref":
        return kindOfType(this.declOf(e.ref, frame));
      case "call": {
        if (e.callee.path.length) return "unknown";
        const upper = e.callee.root.name.toUpperCase();
        const typed = typedInstruction(upper);
        if (typed) return kindOfType({ type: typed.type, isArray: false });
        if (/_TO_/.test(upper) && !SYSTEM_FUNCTIONS.has(upper)) return kindOfType({ type: upper.split("_TO_")[1] ?? "", isArray: false });
        if (/^(SQRT|SQR|LN|LOG|EXP|EXPT|SIN|COS|TAN|ASIN|ACOS|ATAN|NORM_X)$/.test(upper)) return "real";
        if (/^(LEN|FIND|SWAP|COUNTOFELEMENTS|LOWER_BOUND|UPPER_BOUND|T_DIFF|MOVE_BLK_VARIANT)$/.test(upper)) return "int";
        if (upper === "RUNTIME") return "real";
        if (/^(ABS|MIN|MAX|LIMIT|SEL|MUX)$/.test(upper)) {
          const values = e.args.filter((a, i) => !(upper === "SEL" && (a.name?.toUpperCase() === "G" || (!a.name && i === 0))) && !(upper === "MUX" && (a.name?.toUpperCase() === "K" || (!a.name && i === 0))));
          return values.map((a) => this.kindOf(a.value, frame)).reduce(combine, values.length ? "int" : "unknown");
        }
        const g = this.index.global(e.callee.root.name);
        if (g?.block?.kind === "FC" && g.block.returnType) return kindOfType({ type: g.block.returnType, typeRef: g.block.returnType, isArray: false });
        return "unknown";
      }
    }
  }

  // ------------------------------------------------------------------ expressions

  eval(e: Expr, frame: Frame | null, assignment?: LRef): Value {
    let value = this.evalValue(e, frame, assignment);
    // ABS(-32768) of an Int is -32768 on an S7-1500 (PLCSIM Advanced V21)
    if (e.k === "call" && !e.callee.path.length && /^ABS$/i.test(e.callee.root.name) && typeof value === "number" && Number.isInteger(value)) {
      const width = this.intWidth(e, frame);
      if (width) value = wrapBig(BigInt(value), width);
    }
    // Round each REAL intermediate before its parent expression consumes it, not just the final assignment.
    const d = typeof value === "number" ? this.staticDecl(e, frame) : undefined;
    let rounded = typeof value === "number" && d && !d.isArray && /^REAL$/i.test(d.typeRef ?? d.type) ? Math.fround(value) : value;
    if (typeof rounded === "number" && d && !d.isArray && /^L?REAL$/i.test(d.typeRef ?? d.type) && !this.isIec(frame?.block)) rounded = s7Real(e, rounded, /^REAL$/i.test(d.typeRef ?? d.type));
    this.onExpression?.(e, frame, rounded);
    return rounded;
  }

  private evalValue(e: Expr, frame: Frame | null, assignment?: LRef): Value {
    switch (e.k) {
      case "lit":
        return e.value;
      case "ref":
        return this.read(e.ref, frame);
      case "un": {
        const v = this.eval(e.e, frame);
        if (e.op === "-" && Number.isInteger(v)) {
          const w = this.intWidth(e.e, frame); // -(-128) of a SInt is -128
          if (w && !this.isIec(frame?.block)) return wrapBig(-BigInt(v as number), w);
        }
        if (e.op !== "NOT") return e.op === "-" ? -Number(v) : Number(v);
        if (typeof v !== "number") return !v;
        // in the width of the operand's type: NOT 16#00FF of a Word is 16#FF00 (worked out exactly, 64 bits too)
        if (!Number.isInteger(v)) return ~v;
        const d = this.staticDecl(e.e, frame);
        const w = d && !d.isArray ? INT_WIDTH[(d.typeRef ?? d.type).replace(/^"|"$/g, "").toUpperCase()] : undefined;
        return w ? wrapBig(~BigInt(v), w) : exactInteger(~BigInt(v));
      }
      case "bin": {
        let l = this.eval(e.l, frame);
        if (e.op === "AND" || e.op === "&") {
          const r = this.eval(e.r, frame);
          return typeof l === "number" ? bitwise("AND", l, r as number) : !!l && !!r;
        }
        if (e.op === "OR") {
          const r = this.eval(e.r, frame);
          return typeof l === "number" ? bitwise("OR", l, r as number) : !!l || !!r;
        }
        let r = this.eval(e.r, frame);
        if (typeof l === "number" && typeof r === "number") {
          const types = [this.staticDecl(e.l, frame), this.staticDecl(e.r, frame)].map((d) => (d?.typeRef ?? d?.type)?.toUpperCase());
          // Promote an integer operand before a REAL operation, including a comparison. A double
          // computation followed only by result rounding would retain bits that a REAL operand lost.
          if (types.includes("REAL") && !types.includes("LREAL")) {
            l = Math.fround(l);
            r = Math.fround(r);
          }
        }
        // a DATE (days) and a TIME_OF_DAY (ms of the day) with a TIME; an S7 CPU does not wrap a TOD at midnight
        // (PLCSIM Advanced: TOD#23:15:00 + T#1H30M = 89100000 ms)
        if ((e.op === "+" || e.op === "-") && typeof l === "number" && typeof r === "number") {
          const kl = this.dateKind(e.l, frame);
          const kr = this.dateKind(e.r, frame);
          const DAY = 86_400_000;
          if (kl === "DATE" && kr === "TIME") return e.op === "+" ? l + Math.trunc(r / DAY) : l - Math.trunc(r / DAY);
          if (kl === "TIME" && kr === "DATE" && e.op === "+") return r + Math.trunc(l / DAY);
          if (kl === "DATE" && kr === "DATE" && e.op === "-") return (l - r) * DAY;
          if (kl === "TOD" && kr === "TIME") return e.op === "+" ? l + r : l - r;
          if (kl === "TIME" && kr === "TOD" && e.op === "+") return l + r;
        }
        switch (e.op) {
          case "XOR":
            return typeof l === "number" ? bitwise("XOR", l, r as number) : !!l !== !!r;
          case "=":
            return l === r;
          case "<>":
            return l !== r;
          case "<":
            return (l as number) < (r as number);
          case ">":
            return (l as number) > (r as number);
          case "<=":
            return (l as number) <= (r as number);
          case ">=":
            return (l as number) >= (r as number);
          case "+":
            return typeof l === "string" ? l + String(r) : this.intExact(e, frame, l as number, r as number, (l as number) + (r as number), assignment);
          case "-":
            return this.intExact(e, frame, l as number, r as number, (l as number) - (r as number), assignment);
          case "*":
            return this.intExact(e, frame, l as number, r as number, (l as number) * (r as number), assignment);
          case "**":
            return Math.pow(l as number, r as number);
          case "MOD":
            // an S7 CPU gives 0 (PLCSIM Advanced); CODESYS stops with an exception
            if (r === 0 && !this.isIec(frame?.block)) return 0;
            if (r === 0) throw new SimError("integer division by zero (MOD 0)", frame?.block.name);
            return (l as number) % (r as number);
          case "/": {
            const kl = this.kindOf(e.l, frame);
            const kr = this.kindOf(e.r, frame);
            // REAL when either side is declared REAL; integer when both are declared integers;
            // otherwise (types unknown to the workspace) decide by the values
            const real = kl === "real" || kr === "real" || (!(kl === "int" && kr === "int") && !(Number.isInteger(l) && Number.isInteger(r)));
            if (real) return (l as number) / (r as number); // x / 0.0 gives ±Inf or NaN like the PLC
            if (r === 0 && !this.isIec(frame?.block)) return 0; // an S7 CPU gives 0 (PLCSIM Advanced)
            if (r === 0) throw new SimError("integer division by zero", frame?.block.name);
            // past 2^53 the quotient of two doubles rounds before it is cut: divide exactly (BigInt cuts towards 0, as SCL)
            if (!Number.isSafeInteger(l) && Number.isInteger(l) && Number.isInteger(r)) return exactInteger(BigInt(l as number) / BigInt(r as number));
            const q = Math.trunc((l as number) / (r as number));
            const w = this.intWidth(e, frame); // -32768 / -1 of an Int is -32768
            return w ? wrapBig(BigInt(q), w) : q;
          }
        }
        throw new SimError(`operator ${e.op} not supported`);
      }
      case "call":
        return this.call(e, frame);
    }
  }

  /** Wrap Siemens integer expressions at their own width and keep wide products exact through assignment. */
  private intExact(e: Extract<Expr, { k: "bin" }>, frame: Frame | null, l: number, r: number, n: number, assignment?: LRef): number {
    if (!Number.isInteger(l) || !Number.isInteger(r)) return n;
    const operationWidth = this.intWidth(e, frame);
    if (!operationWidth) {
      if (Number.isSafeInteger(n)) return n;
      const kl = this.kindOf(e.l, frame);
      const kr = this.kindOf(e.r, frame);
      if (kl === "real" || kr === "real" || (kl !== "int" && kr !== "int")) return n;
    }
    const a = BigInt(l);
    const b = BigInt(r);
    const result = e.op === "+" ? a + b : e.op === "-" ? a - b : a * b;
    if (operationWidth) return wrapBig(result, operationWidth);
    // Narrow the assignment before converting to a number, while all of its low bits are still available.
    const d = assignment && this.declOf(assignment, frame);
    const width = d && !d.isArray ? INT_WIDTH[(d.typeRef ?? d.type).toUpperCase()] : undefined;
    return width ? wrapBig(result, width) : exactInteger(result);
  }

  // ------------------------------------------------------------------ calls

  private call(c: Extract<Expr, { k: "call" }>, frame: Frame | null): Value {
    const name = c.callee.root.name;
    const upper = name.toUpperCase();
    const path = c.callee.path;
    // an STL network of a SimaticML block, where the block's translation has it
    if (upper === "__RUNG_STL" && c.callee.root.kind === "ident" && !path.length && frame) {
      this.runStlNetwork(frame, Number(this.eval(c.args[0]!.value, frame)));
      return undefined;
    }
    // METHODs: fb.M(...), and inside the FB or one of its methods M(...) or THIS^.M(...)
    if (c.callee.root.kind === "ident") {
      const [p0, p1] = path;
      if (upper === "SUPER" && p0 && "deref" in p0 && frame?.inst) {
        // SUPER is relative to the body defining this call, even on a more derived instance.
        const owner = frame.block.owner ? this.block(frame.block.owner) : frame.block;
        const parentName = owner.extends?.[0];
        if (!parentName) throw new SimError(`${owner.name} has no parent function block`, frame.block.name, c.callee.start);
        const parent = this.block(parentName);
        if (path.length === 1) {
          this.runFbBody(frame.inst, parent, c.args, frame);
          return undefined;
        }
        if (path.length === 2 && p1 && "member" in p1) {
          const m = this.callableOf(parent.name, p1.member);
          if (!m) throw new SimError(`${parent.name} has no METHOD ${p1.member}`, frame.block.name, c.callee.start);
          return this.callMethod(frame.inst, m, c, frame);
        }
      }
      if (upper === "THIS" && p0 && "deref" in p0 && p1 && "member" in p1 && path.length === 2 && frame?.inst) {
        const m = this.callableOf(frame.inst.__fb, p1.member);
        if (!m) throw new SimError(`${frame.inst.__fb} has no METHOD ${p1.member}`, frame.block.name, c.callee.start);
        return this.callMethod(frame.inst, m, c, frame);
      }
      if (!path.length && frame?.inst && !(upper in frame.temps) && !(upper in frame.mem)) {
        const m = this.callableOf(frame.inst.__fb, name);
        if (m) return this.callMethod(frame.inst, m, c, frame);
      }
      if (!path.length && (upper === "ADR" || upper === "REF") && c.args.length === 1 && c.args[0]!.value.k === "ref") return { __ptr: this.locate(c.args[0]!.value.ref, frame) };
      if (!path.length && upper === "__ISVALIDREF" && c.args[0]?.value.k === "ref") {
        const at = this.locate(c.args[0].value.ref, frame, true);
        const v = (at.obj as Struct)[at.key as string] ?? (at.obj as Value[])[at.key as number];
        return isPointer(v) && !!v.ref;
      }
    }
    const lastSeg = path[path.length - 1];
    if (lastSeg && "member" in lastSeg) {
      const base = this.read({ ...c.callee, path: path.slice(0, -1) }, frame);
      if (isInstance(base) && !base.std) {
        const m = this.callableOf(base.__fb, lastSeg.member);
        if (m) return this.callMethod(base, m, c, frame);
      }
    }
    // FB instance call: #inst(...), "Inst_DB"(...), #inst.sub(...); a plain name a variable has (IEC: inst(...)) calls
    // that instance, but SHL(...) stays the instruction when the block also has a Word called shl
    const local = frame && (upper in frame.mem || upper in frame.temps) ? (frame.mem[upper] ?? frame.temps[upper]) : undefined;
    const calledByName = local !== undefined && (isInstance(local) || !(STANDARD_BY_NAME.has(upper) || /^\w+_TO_\w+$/.test(upper)));
    if (c.callee.root.kind !== "ident" || c.callee.path.length || calledByName) {
      const target = c.callee.root.kind === "global" && !c.callee.path.length ? this.index.global(name) : undefined;
      // a stubbed FC, or a block the workspace does not have, called by its name
      const stubbed = c.callee.root.kind === "global" && !c.callee.path.length ? this.stubOf(name) : undefined;
      if (stubbed && (!target || target.block?.kind === "FC")) return this.callStub(name, c, frame, stubbed);
      if (target?.block?.kind === "FC") return this.callFc(target.block, c, frame);
      if (c.callee.root.kind === "global" && !c.callee.path.length && !target && !stubbed) {
        // "Belt_DB"(Start := …): the FBs whose interface has every parameter named are the instance DB's possible types
        const named = c.args.map((a) => a.name?.toUpperCase());
        const fbs = named.length && named.every(Boolean)
          ? this.index.allGlobals().filter((g) => g.kind === "FB" && g.block && named.every((n) => g.block!.vars.some((v) => ["Input", "Output", "InOut"].includes(v.section) && v.name.toUpperCase() === n))).map((g) => g.name)
          : [];
        if (fbs.length) throw new SimError(`"${name}" is not in the workspace: it is an instance DB of ${fbs.map((f) => `"${f}"`).join(" or ")}. Add it with rung new db ${name} --of ${fbs[0]} (or the quick fix in the editor), or pull it from TIA Portal`, frame?.block.name, c.callee.start);
        throw new SimError(`${name} is not in the workspace: use stubs: { ${name}: { RET_VAL: 0 } }`, frame?.block.name, c.callee.start);
      }
      if (target?.kind === "OBJECT") {
        if (!stubbed) throw this.objectError(name);
        const { obj, key } = this.global(name, false);
        this.runStub(obj[key] as Instance, c.args, frame);
        return undefined;
      }
      // instruction called on typed instance data: #t.TON(...) on an IEC_TIMER, #c.CTU(...) on an IEC_COUNTER
      const last = c.callee.path[c.callee.path.length - 1];
      if (last && "member" in last) {
        const base = this.read({ ...c.callee, path: c.callee.path.slice(0, -1) }, frame);
        const method = last.member.toUpperCase();
        const std = isInstance(base) && base.std ? STANDARD_BY_NAME.get(base.__fb.toUpperCase()) : undefined;
        if (isInstance(base) && base.std && (std?.methods?.includes(method) || (/^(TON|TOF|TP|CTU|CTD|CTUD)$/.test(method) && std?.name.replace(/_(L?TIME|[UD]?INT)$/i, "") === method))) {
          this.bindInputs(base.mem, null, c.args, frame);
          this.stdStep(base, method);
          this.bindOutputs(base.mem, null, c.args, frame);
          return undefined;
        }
      }
      const inst = this.read(c.callee, frame);
      if (!isInstance(inst)) {
        const d = this.declOf(c.callee, frame);
        const type = (d?.typeRef ?? d?.type)?.replace(/^"|"$/g, "");
        if (type && !this.index.global(type)?.block && !d?.members?.length) throw new SimError(STANDARD_BY_NAME.has(type.toUpperCase()) || /^(RDREC|WRREC|MB_CLIENT|MC_)/i.test(type) ? `${name} (${type}) is not simulated: use stubs: { ${type}: {} }` : `${type} is not in the workspace: use stubs: { ${type}: {} }`, frame?.block.name, c.callee.start);
        throw new SimError(`${name} is not a function block instance`, frame?.block.name, c.callee.start);
      }
      this.runInstance(inst, c.args, frame);
      return undefined;
    }
    const stubbed = path.length ? undefined : this.stubOf(name);
    if (stubbed) return this.callStub(name, c, frame, stubbed);
    const typed = path.length ? undefined : typedInstruction(name);
    if (typed) return this.call({ ...c, callee: { ...c.callee, root: { ...c.callee.root, name: typed.base } } }, frame);
    const std = STANDARD_BY_NAME.get(upper);
    const args = c.args.map((a) => this.eval(a.value, frame));
    const named = (n: string, i: number) => {
      const a = c.args.findIndex((x) => x.name?.toUpperCase() === n);
      return a >= 0 ? this.eval(c.args[a]!.value, frame) : args[i];
    };
    // Strg_TO_Chars and Chars_TO_Strg are instructions, not conversions of one value
    if (std?.kind === "function" || (/_TO_/.test(upper) && !SYSTEM_FUNCTIONS.has(upper))) {
      const n = (x: Value) => Number(x);
      switch (upper) {
        case "ABS":
          return Math.abs(n(args[0]));
        case "SQRT":
          return Math.sqrt(n(args[0]));
        case "SQR":
          return n(args[0]) ** 2;
        case "LN":
          return Math.log(n(args[0]));
        case "LOG":
          return Math.log10(n(args[0]));
        case "EXP":
          return Math.exp(n(args[0]));
        case "EXPT": {
          const base = n(named("IN1", 0));
          const exponent = n(named("IN2", 1));
          if (base === 0 && exponent < 0) throw new SimError("EXPT: zero raised to a negative exponent is platform dependent and is not simulated", frame?.block.name, c.callee.start);
          const powerArg = c.args.find((a) => a.name?.toUpperCase() === "IN2") ?? c.args[1];
          if (!this.isIec(frame?.block) && powerArg && this.kindOf(powerArg.value, frame) === "real" && base <= 0) return NaN;
          return Math.pow(base, exponent);
        }
        case "SIN":
          return Math.sin(n(args[0]));
        case "COS":
          return Math.cos(n(args[0]));
        case "TAN":
          return Math.tan(n(args[0]));
        case "ASIN":
          return Math.asin(n(args[0]));
        case "ACOS":
          return Math.acos(n(args[0]));
        case "ATAN":
          return Math.atan(n(args[0]));
        case "MIN":
          return Math.min(...args.map(n));
        case "MAX":
          return Math.max(...args.map(n));
        case "LIMIT":
          return Math.min(Math.max(n(named("IN", 1)), n(named("MN", 0))), n(named("MX", 2)));
        case "SEL":
          return named("G", 0) ? named("IN1", 2) : named("IN0", 1);
        case "MUX": {
          // IN<K> by name (in any order) or the K-th after K; INELSE when K selects none
          const k = n(named("K", 0));
          const byName = c.args.some((a) => a.name);
          const inputs = byName ? c.args.filter((a) => /^IN\d+$/i.test(a.name ?? "")).length : c.args.length - 1;
          const at = byName ? c.args.findIndex((a) => a.name?.toUpperCase() === `IN${k}`) : Number.isInteger(k) && k >= 0 && k < inputs ? 1 + k : -1;
          const other = c.args.findIndex((a) => a.name?.toUpperCase() === "INELSE");
          if (at >= 0 || other >= 0) return args[at >= 0 ? at : other];
          throw new SimError(`MUX: K = ${k} selects no input (IN0..IN${inputs - 1}) and there is no INELSE`, frame?.block.name, c.callee.start);
        }
        case "TRUNC":
          return Math.trunc(n(args[0]));
        case "FRAC": {
          const x = n(args[0]);
          return x - Math.trunc(x);
        }
        case "ROUND":
          return this.round(n(args[0]), frame);
        case "CEIL":
          return Math.ceil(n(args[0]));
        case "FLOOR":
          return Math.floor(n(args[0]));
        case "NORM_X":
          return (n(named("VALUE", 1)) - n(named("MIN", 0))) / (n(named("MAX", 2)) - n(named("MIN", 0)));
        case "SCALE_X":
          return n(named("VALUE", 1)) * (n(named("MAX", 2)) - n(named("MIN", 0))) + n(named("MIN", 0));
        case "LEN":
          return String(args[0]).length;
        case "CONCAT": {
          // IN1, IN2, ... in the order of their numbers, however the call lists them
          const order = c.args.map((a, i) => ({ i, k: Number(/^IN(\d+)$/i.exec(a.name ?? "")?.[1] ?? i + 1) }));
          return order.sort((x, y) => x.k - y.k).map((x) => String(args[x.i])).join("");
        }
        case "LEFT":
          return String(named("IN", 0)).slice(0, Math.max(0, n(named("L", 1))));
        case "RIGHT": {
          const l = n(named("L", 1));
          return l > 0 ? String(named("IN", 0)).slice(-l) : "";
        }
        case "MID":
          // a P below 1 gives '' (PLCSIM Advanced V21), never characters counted from the end
          return n(named("P", 2)) < 1 ? "" : String(named("IN", 0)).substr(n(named("P", 2)) - 1, n(named("L", 1)));
        case "FIND":
          return this.isIec(frame?.block) && String(named("IN2", 1)) === "" ? 0 : String(named("IN1", 0)).indexOf(String(named("IN2", 1))) + 1;
        case "ROL":
        case "ROR": {
          const v = n(named("IN", 0));
          const by = n(named("N", 1));
          if (!Number.isInteger(v) || !Number.isInteger(by) || by < 0) throw new SimError(`${upper}: IN and N must be integers (N at least 0)`, frame?.block.name, c.callee.start);
          const d = this.staticDecl(c, frame);
          const w = d && !d.isArray ? INT_WIDTH[(d.typeRef ?? d.type).toUpperCase()] : undefined;
          if (!w) throw new SimError(`${upper}: IN's width is unknown; use a typed operand`, frame?.block.name, c.callee.start);
          const width = BigInt(w[0]);
          const count = BigInt(by % w[0]);
          const bits = BigInt.asUintN(w[0], BigInt(v));
          return wrapBig(upper === "ROL" ? (bits << count) | (bits >> (width - count)) : (bits >> count) | (bits << (width - count)), w);
        }
        case "SHL":
        case "SHR": {
          // in the width of IN's type (JavaScript shifts 32 bits and takes the count modulo 32)
          const v = n(named("IN", 0));
          const by = n(named("N", 1));
          if (!Number.isInteger(v) || !Number.isInteger(by) || by < 0) throw new SimError(`${upper}: IN and N must be integers (N at least 0)`, frame?.block.name, c.callee.start);
          // cut to IN's width before it becomes a number: LWORD 1 shifted left by 64 is 0, not 2^64
          const input = c.args.find((a) => a.name?.toUpperCase() === "IN") ?? c.args.find((a) => !a.name);
          const d = input ? this.staticDecl(input.value, frame) : undefined;
          const w = d && !d.isArray ? INT_WIDTH[(d.typeRef ?? d.type).replace(/^"|"$/g, "").toUpperCase()] : undefined;
          // The recorded CODESYS simulation target masks DWORD counts; Siemens keeps full counts.
          const count = BigInt(this.isIec(frame?.block) && w?.[0] === 32 ? by % 32 : Math.min(by, 64));
          const shifted = upper === "SHL" ? BigInt(v) << count : BigInt(v) >> count;
          return w ? wrapBig(shifted, w) : exactInteger(shifted);
        }
      }
      const to = upper.split("_TO_")[1] ?? "";
      if (/^(BOOL)$/.test(to)) return !!args[0] && args[0] !== 0;
      if (REAL_TYPES.test(to)) return fitNumber(conversionNumber(args[0]), { type: to, isArray: false });
      // a character and its code: CHAR_TO_INT('q') = 113, INT_TO_CHAR(81) = 'Q'
      const from = upper.split("_TO_")[0] ?? "";
      if (upper === "DTL_TO_TOD") {
        const value = args[0];
        if (!value || typeof value !== "object" || isArray(value) || !("YEAR" in value))
          throw new SimError("DTL_TO_TOD: IN must be a DTL", frame?.block.name, c.callee.start);
        return msOfDtl(value, "IN") % 86_400_000;
      }
      if (/^W?CHAR$/.test(to) && INT_TYPES.test(from) && typeof args[0] === "number") return String.fromCharCode(args[0]);
      if (/^W?CHAR$/.test(from) && INT_TYPES.test(to) && typeof args[0] === "string") return wrapInteger(args[0].charCodeAt(0) || 0, { type: to, isArray: false });
      if (STRING_TYPES.test(to)) {
        if (this.isIec(frame?.block)) return typeof args[0] === "boolean" ? (args[0] ? "TRUE" : "FALSE") : String(args[0]);
        // as an S7 CPU writes them (PLCSIM Advanced): a signed whole number with its sign, a REAL as +2.250000E+0
        const v = args[0];
        if (typeof v === "number" && /^(SINT|INT|DINT|LINT)$/.test(from)) return `${v < 0 ? "" : "+"}${v}`;
        if (typeof v === "number" && from === "REAL") return `${v < 0 ? "" : "+"}${Math.fround(v).toExponential(6).toUpperCase()}`;
        if (typeof v === "number" && from === "LREAL") return `${v < 0 ? "" : "+"}${v.toExponential(13).toUpperCase()}`;
        // a STRING holds bytes: each character keeps its low byte (PLCSIM Advanced: € is ¬, 日 is å)
        if (typeof v === "string" && from === "WSTRING" && to === "STRING") return String.fromCharCode(...[...v].map((ch) => ch.charCodeAt(0) & 0xff));
        return String(v);
      }
      // the value of the target type: WORD_TO_INT(16#FFFF) is -1 also inside an expression
      if (INT_TYPES.test(to)) {
        let n = typeof args[0] === "boolean" ? (args[0] ? 1 : 0) : this.round(conversionNumber(args[0]) * (from === "LTIME" && !this.isIec(frame?.block) ? 1_000_000 : 1), frame);
        // a text that is no number is 0 on an S7 CPU (PLCSIM Advanced: STRING_TO_INT('Grüße') = 0)
        if (Number.isNaN(n) && typeof args[0] === "string" && !this.isIec(frame?.block)) n = 0;
        const fit = wrapInteger(n, { type: to, isArray: false });
        // a real out of the target's range: an S7 CPU leaves the result undefined (PLCSIM Advanced gave REAL_TO_INT(32767.6) = -205)
        if (fit !== n && REAL_TYPES.test(upper.split("_TO_")[0] ?? "") && !this.isIec(frame?.block))
          throw new SimError(`${upper}(${typeof args[0] === "number" ? realText(args[0]) : String(args[0])}): out of the range of ${to}; a CPU leaves the result undefined (ENO = FALSE): limit the value first`, frame?.block.name, c.callee.start);
        return fit;
      }
      // rung keeps every duration in ms; an LTIME as a number is nanoseconds on an S7 CPU (LTIME_TO_LINT(LT#3s) = 3000000000)
      if (TIME_TYPES.test(to)) return typeof args[0] === "boolean" ? (args[0] ? 1 : 0) : to === "LTIME" && INT_TYPES.test(from) && !this.isIec(frame?.block) ? conversionNumber(args[0]) / 1_000_000 : this.round(conversionNumber(args[0]), frame);
      throw new SimError(`function ${name} is not supported by the simulator`, frame?.block.name, c.callee.start);
    }
    const g = this.index.global(name);
    if (g?.block?.kind === "FC") return this.callFc(g.block, c, frame);
    if (SYSTEM_FUNCTIONS.has(upper)) {
      try {
        return this.systemCall(upper, c, frame);
      } catch (e) {
        if (e instanceof Unsupported) throw new SimError(`${upper}: ${e.message}`, frame?.block.name, c.callee.start);
        throw e;
      }
    }
    throw new SimError(`${name} is not simulated: ${NOT_SIMULATED}; a test can stand in for it with stubs: { ${name}: {} }`, frame?.block.name, c.callee.start);
  }

  /**
   * A system instruction the simulator runs (SYSTEM_FUNCTIONS), as the TIA Portal help describes it for the
   * S7-1200/1500. What it does not model the way the PLC would stops the call with an Unsupported message.
   */
  private systemCall(upper: string, c: Extract<Expr, { k: "call" }>, frame: Frame | null): Value {
    // SCL names every argument or none: then they follow the order of the parameters
    const named = c.args.some((a) => a.name);
    const argOf = (param: string, pos: number): Arg => {
      const a = named ? c.args.find((x) => x.name?.toUpperCase() === param) : c.args[pos];
      if (!a) throw new Unsupported(`${param} is missing`);
      return a;
    };
    const input = (param: string, pos: number) => this.eval(argOf(param, pos).value, frame);
    const number = (param: string, pos: number) => Number(input(param, pos));
    const variable = (param: string, pos: number): LRef => {
      const a = argOf(param, pos);
      if (a.value.k !== "ref") throw new Unsupported(`${param} must be a variable`);
      return a.value.ref;
    };
    const typeOf = (e: Expr) => {
      const d = e.k === "ref" ? this.declOf(e.ref, frame) : this.staticDecl(e, frame);
      return (d?.typeRef ?? d?.type)?.replace(/^"|"$/g, "").toUpperCase();
    };
    /** The kind and value (ms) of a time argument: a DTL by its members, the others by their declared type. */
    const timeOf = (param: string, pos: number): { kind: TimeKind | undefined; ms: number } => {
      const e = argOf(param, pos).value;
      const v = this.eval(e, frame);
      if (v && typeof v === "object" && !isArray(v) && "YEAR" in v) return { kind: "DTL", ms: msOfDtl(v as Struct, param) };
      return { kind: timeKindOfType(typeOf(e)), ms: Number(v) };
    };
    type Place = { obj: Struct | Value[]; key: string | number };
    type Declared = Pick<VarDecl, "type" | "typeRef" | "isArray" | "members">;
    const get = (at: Place): Value => (at.obj as Record<string | number, Value>)[at.key];
    // as write() stores a value, into a place that a VARIANT names
    const put = (at: Place, v: Value, d: Declared | undefined) => {
      (at.obj as Record<string | number, Value>)[at.key] = typeof v === "number" ? fitNumber(v, d) : typeof v === "string" ? fitString(v, d) : copyValue(v);
      this.unset.get(at.obj)?.delete(at.key);
      this.onWrite?.(at.obj, at.key, get(at), frame);
    };
    /** Where an operand is and its declared type; for a VARIANT parameter, the caller's variable it is bound to. */
    const bound = (param: string, pos: number, allowNull = false): { at: Place; decl: Declared | undefined; unbound?: true } => {
      const e = argOf(param, pos).value;
      if (e.k !== "ref") return { at: { obj: [this.eval(e, frame)], key: 0 }, decl: this.staticDecl(e, frame) };
      const raw = this.locate(e.ref, frame, true);
      const v = get(raw);
      if (isPointer(v) && v.variant) return { at: this.placeOf(v), decl: v.variant.decl };
      const decl = this.declOf(e.ref, frame);
      if (decl && /^variant$/i.test(decl.type.trim())) {
        if (allowNull) return { at: raw, decl, unbound: true };
        throw new Unsupported(`${param} is a VARIANT that points nowhere (the call gave it no variable)`);
      }
      return { at: isPointer(v) && v.ref ? this.placeOf(v) : raw, decl };
    };
    /** VariantGet, VariantPut and MOVE_BLK_VARIANT copy between one data type only. */
    const sameType = (a: Declared | undefined, b: Declared | undefined, what: [string, string]) => {
      if (!a || !b) throw new Unsupported(`the data type of ${!a ? what[0] : what[1]} is not known here`);
      if (typeTag(a.type) !== typeTag(b.type)) throw new Unsupported(`${what[0]} is ${a.type} and ${what[1]} is ${b.type}: it copies between one data type only`);
    };
    /** The element an IN or OUT of MOVE_BLK / FILL_BLK names (#a[2]): its array and position there. */
    const element = (param: string, pos: number) => {
      const at = this.locate(variable(param, pos), frame);
      if (!Array.isArray(at.obj)) throw new Unsupported(`${param} must be an element of an array, such as #buffer[0]`);
      return { items: at.obj, from: at.key as number };
    };
    switch (upper) {
      case "READ_LITTLE":
      case "WRITE_LITTLE":
      case "READ_BIG":
      case "WRITE_BIG":
      case "SERIALIZE":
      case "DESERIALIZE": {
        const serial = upper === "SERIALIZE" || upper === "DESERIALIZE";
        const reading = upper.startsWith("READ_") || upper === "DESERIALIZE";
        const little = upper.endsWith("_LITTLE");
        const arrayName = reading ? "SRC_ARRAY" : "DEST_ARRAY";
        const dataName = reading ? "DEST_VARIABLE" : "SRC_VARIABLE";
        const outputRef = variable(reading ? dataName : arrayName, 1);
        const array = bound(arrayName, reading ? 0 : 1, true);
        const buffer = get(array.at);
        const shape = array.decl && splitArrayType(array.decl.type);
        const chars = serial && shape?.element.toUpperCase() === "CHAR";
        const ret = (word: number) => word - 0x10000; // RET_VAL is a signed INT
        if (array.unbound && serial) return ret(reading ? 0x8150 : 0x8250);
        if (!isArray(buffer) || shape?.dims.length !== 1 || !(shape.element.toUpperCase() === "BYTE" || chars))
          return ret(serial ? (reading ? 0x8154 : 0x8254) : 0x80b4);
        const posRef = variable("POS", 2);
        const pos = this.locate(posRef, frame);
        const start = Number(get(pos));
        if (!Number.isInteger(start) || start < 0 || start >= buffer.items.length) return ret(0x8382);

        const data = bound(dataName, reading ? 1 : 0, true);
        const value = get(data.at);
        if (serial && data.unbound) return ret(reading ? 0x8250 : 0x8150);
        const decl = data.decl;
        const name = decl && (decl.typeRef ?? decl.type).replace(/^"|"$/g, "");
        const membersOf = (t: string) => {
          const udt = this.index.global(t)?.block;
          return udt?.kind === "UDT" ? udt.vars : SYSTEM_TYPES.get(t.toUpperCase());
        };
        if (!decl || !name || (!serial && (decl.isArray || decl.members?.length || membersOf(name) || /^(BOOL|VARIANT|W?STRING)/i.test(name))))
          throw new Unsupported(`${dataName} must have a supported ${serial ? "data" : "elementary"} type`);
        const containsBuffer = (v: Value): boolean =>
          v === buffer || (isArray(v) ? v.items.some(containsBuffer) : !!v && typeof v === "object" && !isPointer(v) && !isInstance(v) && Object.values(v).some(containsBuffer));
        if (serial && (data.at.obj === buffer.items || containsBuffer(value))) return ret(0x80b0);
        try {
          const size = byteLength(value, decl, membersOf);
          if (start + size > buffer.items.length) return ret(serial ? (reading ? 0x8153 : 0x8253) : 0x8383);
          if (reading) {
            const bytes = new Uint8Array(size);
            for (let i = 0; i < size; i++) {
              const v = buffer.items[start + i];
              bytes[i] = chars ? String(v).charCodeAt(0) : Number(v);
            }
            if (little) bytes.reverse();
            put(data.at, decode(bytes, copyValue(value), decl, membersOf, false) as Value, decl);
          } else {
            const bytes = encode(value, decl, membersOf, false);
            if (little) bytes.reverse();
            for (let i = 0; i < bytes.length; i++)
              put({ obj: buffer.items, key: start + i }, chars ? String.fromCharCode(bytes[i]!) : bytes[i], undefined);
          }
          put(pos, start + size, this.declOf(posRef, frame));
          this.syncViewsOf(outputRef, frame);
          return 0;
        } catch (e) {
          if (e instanceof LayoutUnsupported) throw new Unsupported(e.message);
          throw e;
        }
      }
      case "SWAP": {
        // a WORD, DWORD or LWORD; an integer of that width is converted implicitly, bit for bit (an Int tag of a CAN frame)
        const e = argOf("IN", 0).value;
        const last = e.k === "ref" ? e.ref.path[e.ref.path.length - 1] : undefined;
        const bits = last && "slice" in last ? SLICE_WIDTH[last.slice] : INT_WIDTH[typeOf(e) ?? ""]?.[0];
        if (!bits || bits < 16) throw new Unsupported(`IN must be 16, 32 or 64 bits wide (a WORD, DWORD, LWORD or an integer of that width)${typeOf(e) ? `; it is ${typeOf(e)}` : "; its type is not known here: assign it to one first"}`);
        return swapBytes(Number(this.eval(e, frame)), bits);
      }
      case "COUNTOFELEMENTS": {
        // every element of every dimension; an ARRAY of BOOL also counts the fill bits of its last byte, which rung does not model
        const v = input("OPERAND", 0);
        if (!isArray(v)) throw new Unsupported("OPERAND is not an array");
        const count = (a: ArrayValue): number => (a.items.length && isArray(a.items[0]!) ? a.items.length * count(a.items[0] as ArrayValue) : a.items.length);
        const leaf = (a: Value): Value => (isArray(a) ? leaf(a.items[0]) : a);
        if (typeof leaf(v) === "boolean") throw new Unsupported("an ARRAY of BOOL is counted with its fill bits on the PLC; that is not simulated");
        return count(v);
      }
      case "RD_SYS_T":
      case "RD_LOC_T": {
        // rung's clock has no time zone and no daylight saving time: system and local time are the same
        const out = variable("OUT", 0);
        const now = this.clockStart + this.time;
        const kind = timeKindOfType(typeOf({ k: "ref", ref: out }));
        if (kind === "DTL") this.write(out, { ...dtlOf(now) }, frame);
        else if (kind === "DT" || kind === "LDT") this.write(out, now, frame);
        else throw new Unsupported("OUT must be a DTL, DT or LDT variable");
        return 0;
      }
      case "STRG_TO_CHARS":
      case "CHARS_TO_STRG": {
        // Chars is an array of Char or Byte; pChars counts elements from its first one
        const chars = variable("CHARS", upper === "STRG_TO_CHARS" ? 3 : 0);
        const arr = this.read(chars, frame);
        if (!isArray(arr)) throw new Unsupported("Chars must be an array of Char or Byte");
        const element = splitArrayType((this.declOf(chars, frame)?.type ?? "").replace(/^"|"$/g, ""))?.element.toUpperCase() ?? "";
        const asByte = /^(BYTE|USINT|SINT)$/.test(element);
        const from = number("PCHARS", 1);
        if (!Number.isInteger(from) || from < 0 || from > arr.items.length) throw new Unsupported(`pChars ${from} is outside Chars (${arr.items.length} elements)`);
        if (upper === "STRG_TO_CHARS") {
          const text = String(input("STRG", 0) ?? "");
          if (from + text.length > arr.items.length) throw new Unsupported(`'${text}' does not fit Chars from element ${from}`);
          for (let i = 0; i < text.length; i++) arr.items[from + i] = asByte ? text.charCodeAt(i) & 0xff : text[i]!;
          this.write(variable("CNT", 2), text.length, frame);
        } else {
          // Cnt 0: up to the first NUL character or the end of the array
          const cnt = number("CNT", 2);
          const items = arr.items.slice(from, cnt > 0 ? from + cnt : undefined).map((x) => (typeof x === "number" ? String.fromCharCode(x & 0xff) : String(x ?? "")));
          const end = cnt > 0 ? items.length : items.findIndex((x) => x === "\0" || x === "");
          this.write(variable("STRG", 3), items.slice(0, end < 0 ? items.length : end).join(""), frame);
        }
        return 0;
      }
      case "HTA": {
        // the first N bytes of IN as upper-case hex digits, in memory order (a DWORD most significant byte first)
        const e = argOf("IN", 0).value;
        const v = this.eval(e, frame);
        const count = number("N", 1);
        const width = INT_WIDTH[typeOf(e) ?? ""]?.[0];
        const bytes = isArray(v) ? v.items.map((x) => Number(x) & 0xff) : width ? [...Array(width / 8)].map((_, i) => Number((BigInt.asUintN(width, BigInt(Number(v))) >> BigInt(width - 8 * (i + 1))) & 0xffn)) : undefined;
        if (!bytes) throw new Unsupported("IN must be a bit string, an integer or an array of bytes");
        if (!Number.isInteger(count) || count < 0 || count > bytes.length) throw new Unsupported(`N is ${count}: IN has ${bytes.length} bytes`);
        this.write(variable("OUT", 2), bytes.slice(0, count).map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join(""), frame);
        return 0;
      }
      case "RUNTIME": {
        // seconds of virtual time since the last call with this MEM; code runs in no time, so 0 within one cycle
        const mem = variable("MEM", 0);
        const before = Number(this.read(mem, frame) ?? 0);
        this.write(mem, this.time / 1000, frame);
        return (this.time - before * 1000) / 1000; // in milliseconds first: 0.35 - 0.1 is not 0.25 in floating point
      }
      case "T_DIFF": {
        const a = timeOf("IN1", 0);
        const b = timeOf("IN2", 1);
        if (!a.kind || a.kind !== b.kind) throw new Unsupported(`IN1 and IN2 must be variables of one kind (DTL, DT, LDT, TOD or LTOD)${a.kind || b.kind ? `: they are ${a.kind ?? "?"} and ${b.kind ?? "?"}` : ""}`);
        return timeDiff(a.kind, a.ms, b.ms);
      }
      case "T_ADD":
      case "T_SUB": {
        const a = timeOf("IN1", 0);
        const by = argOf("IN2", 1).value;
        const byKind = timeKindOfType(typeOf(by));
        if (byKind && byKind !== "TIME" && byKind !== "LTIME") throw new Unsupported(`IN2 is ${byKind}: it must be a duration (TIME or LTIME)`);
        if (!a.kind) throw new Unsupported("IN1 must be a variable of a time type (TIME, LTIME, TOD, LTOD, DT, LDT or DTL)");
        const r = timeShift(a.kind, a.ms, Number(this.eval(by, frame)), upper === "T_SUB");
        return a.kind === "DTL" ? { ...dtlOf(r) } : r;
      }
      case "IS_ARRAY":
        return isArray(input("OPERAND", 0));
      case "LOWER_BOUND":
      case "UPPER_BOUND": {
        let arr = input("ARR", 0);
        const dim = number("DIM", 1);
        if (!isArray(arr)) throw new Unsupported("ARR is not an array");
        if (!Number.isInteger(dim) || dim < 1) throw new Unsupported(`DIM ${dim} is not a dimension (1 is the first)`);
        for (let d = 1; d < dim; d++) {
          const inner: Value = arr.items[0];
          if (!isArray(inner)) throw new Unsupported(`DIM ${dim}: the array has ${d} dimension${d > 1 ? "s" : ""}`);
          arr = inner;
        }
        return upper === "LOWER_BOUND" ? arr.lo : arr.lo + arr.items.length - 1;
      }
      case "MOVE_BLK":
      case "UMOVE_BLK":
      case "FILL_BLK":
      case "UFILL_BLK": {
        const count = number("COUNT", 1);
        if (!Number.isInteger(count) || count < 0) throw new Unsupported(`COUNT ${count} is not a number of elements`);
        const to = element("OUT", 2);
        const past = (p: string, at: { items: Value[]; from: number }) => {
          if (at.from + count > at.items.length) throw new Unsupported(`COUNT ${count} from ${p} runs past the end of its array (${at.items.length - at.from} elements from there)`);
        };
        past("OUT", to);
        let values: Value[];
        if (upper.endsWith("FILL_BLK")) {
          const v = input("IN", 0);
          values = Array.from({ length: count }, () => copyValue(v));
        } else {
          const from = element("IN", 0);
          past("IN", from);
          if (from.items === to.items && from.from < to.from + count && to.from < from.from + count && count) throw new Unsupported("IN and OUT overlap in one array: an overlapping copy is not simulated");
          values = from.items.slice(from.from, from.from + count).map(copyValue);
        }
        values.forEach((v, k) => { to.items[to.from + k] = v; this.onWrite?.(to.items, to.from + k, v, frame); });
        return undefined;
      }
      case "VAL_STRG": {
        const e = argOf("IN", 0).value;
        const kind = this.kindOf(e, frame);
        if (kind === "unknown") throw new Unsupported("IN must be a variable of an integer or floating-point type");
        const raw = Number(this.eval(e, frame));
        // a REAL is single precision on the PLC: 12.345 is 12.3450003 there, and rounds up
        const text = valStrg(typeOf(e) === "REAL" ? Math.fround(raw) : raw, kind === "int", number("SIZE", 1), number("PREC", 2), number("FORMAT", 3));
        const p = number("P", 4);
        const out = variable("OUT", 5);
        const old = String(this.read(out, frame) ?? "");
        // the text goes into OUT from position P; what is already at P and after is not modelled
        if (!Number.isInteger(p) || p < 1 || old.length !== p - 1)
          throw new Unsupported(old.length > p - 1 ? `OUT already has characters at P ${p} and after: clear it first (writing into the middle of a string is not simulated)` : `P ${p} is past the end of OUT (${old.length} characters)`);
        const max = Number(/\[\s*(\d+)\s*\]/.exec(this.declOf(out, frame)?.type ?? "")?.[1] ?? 254);
        if ((old + text).length > max) throw new Unsupported(`the result '${old + text}' does not fit OUT (${max} characters)`);
        this.write(out, old + text, frame);
        return undefined;
      }
      case "TYPEOF": {
        const { decl } = bound("OPERAND", 0);
        if (!decl) throw new Unsupported("the data type of OPERAND is not known here");
        if (decl.isArray) throw new Unsupported("OPERAND is an ARRAY: TypeOfElements gives the data type of its elements");
        return typeTag(decl.type);
      }
      case "TYPEOFELEMENTS": {
        const { decl } = bound("OPERAND", 0);
        const shape = decl?.isArray ? splitArrayType(decl.type) : undefined;
        if (!shape) throw new Unsupported(decl ? `OPERAND is not an ARRAY (it is ${decl.type})` : "the data type of OPERAND is not known here");
        return typeTag(shape.element);
      }
      case "VARIANTGET": {
        // the value of the variable SRC points to, into DST
        const src = bound("SRC", 0);
        const dst = variable("DST", 1);
        sameType(src.decl, this.declOf(dst, frame), ["SRC", "DST"]);
        this.write(dst, get(src.at), frame);
        return undefined;
      }
      case "VARIANTPUT": {
        // SRC into the variable DST points to
        const e = argOf("SRC", 0).value;
        const dst = bound("DST", 1);
        sameType(e.k === "ref" ? this.declOf(e.ref, frame) : this.staticDecl(e, frame), dst.decl, ["SRC", "DST"]);
        put(dst.at, this.eval(e, frame), dst.decl);
        return undefined;
      }
      case "MOVE_BLK_VARIANT": {
        // SRC_INDEX and DEST_INDEX count from 0, whatever the arrays' low bounds; a variable that is no array is one element
        const count = number("COUNT", 1);
        const si = number("SRC_INDEX", 2);
        const di = number("DEST_INDEX", 3);
        const elements = (b: { at: Place; decl: Declared | undefined }, p: string) => {
          const v = get(b.at);
          if (!isArray(v)) return { items: [v], decl: b.decl, array: false };
          if (v.items.length && isArray(v.items[0]!)) throw new Unsupported(`${p} is a multi-dimensional ARRAY: not simulated`);
          const shape = b.decl ? splitArrayType(b.decl.type) : undefined;
          return { items: v.items, decl: shape ? { type: shape.element, isArray: false } : undefined, array: true };
        };
        const src = elements(bound("SRC", 0), "SRC");
        const target = bound("DEST", 4);
        const dst = elements(target, "DEST");
        sameType(src.decl, dst.decl, ["an element of SRC", "an element of DEST"]);
        for (const [p, n] of [["COUNT", count], ["SRC_INDEX", si], ["DEST_INDEX", di]] as const)
          if (!Number.isInteger(n) || n < 0) throw new Unsupported(`${p} ${n} is not a whole number of 0 or more`);
        if (si + count > src.items.length) throw new Unsupported(`SRC_INDEX ${si} and COUNT ${count} run past SRC (${src.items.length} element${src.items.length === 1 ? "" : "s"})`);
        if (di + count > dst.items.length) throw new Unsupported(`DEST_INDEX ${di} and COUNT ${count} run past DEST (${dst.items.length} element${dst.items.length === 1 ? "" : "s"})`);
        if (src.items === dst.items && si < di + count && di < si + count && count) throw new Unsupported("SRC and DEST overlap in one array: an overlapping copy is not simulated");
        const values = src.items.slice(si, si + count).map(copyValue);
        if (dst.array) values.forEach((v, k) => { dst.items[di + k] = v; this.onWrite?.(dst.items, di + k, v, frame); });
        else if (count) put(target.at, values[0], target.decl);
        return 0;
      }
      case "IS_NULL":
      case "NOT_NULL": {
        // a REF_TO or VARIANT that points nowhere: a REF_TO nobody assigned, a VARIANT the call gave no variable
        const e = argOf("OPERAND", 0).value;
        const d = e.k === "ref" ? this.declOf(e.ref, frame) : undefined;
        if (e.k !== "ref" || !d || !/^(variant$|ref_to\b)/i.test(d.type.trim())) throw new Unsupported("OPERAND must be a REF_TO or VARIANT variable");
        const none = !isPointer(get(this.locate(e.ref, frame, true)));
        return upper === "IS_NULL" ? none : !none;
      }
      case "DELETE":
        if (this.isIec(frame?.block)) {
          const s = String(input("IN", 0));
          const l = number("L", 1);
          const p = number("P", 2);
          if (!Number.isInteger(l) || !Number.isInteger(p) || l < 0 || p < 1) throw new Unsupported("L must be nonnegative and P at least 1");
          return s.slice(0, p - 1) + s.slice(p - 1 + l);
        }
        return deleteChars(String(input("IN", 0)), number("L", 1), number("P", 2));
      case "INSERT":
        if (this.isIec(frame?.block)) {
          const s = String(input("IN1", 0));
          const p = number("P", 2);
          if (!Number.isInteger(p) || p < 0 || p > s.length) throw new Unsupported(`P ${p} is not within IN1 (0 to ${s.length})`);
          return s.slice(0, p) + String(input("IN2", 1)) + s.slice(p);
        }
        return insertChars(String(input("IN1", 0)), String(input("IN2", 1)), number("P", 2));
      case "REPLACE":
        if (this.isIec(frame?.block)) {
          const s = String(input("IN1", 0));
          const l = number("L", 2);
          const p = number("P", 3);
          if (!Number.isInteger(l) || !Number.isInteger(p) || l < 0 || p < 0) throw new Unsupported("L and P must be nonnegative");
          return p === 0 ? String(input("IN2", 1)) + s : s.slice(0, p - 1) + String(input("IN2", 1)) + s.slice(p - 1 + l);
        }
        return replaceChars(String(input("IN1", 0)), String(input("IN2", 1)), number("L", 2), number("P", 3));
    }
    throw new SimError(`${upper} is not simulated: ${NOT_SIMULATED}`, frame?.block.name, c.callee.start);
  }

  /** Guards against endless recursion; JS would otherwise die with a RangeError. */
  private enter<T>(b: BlockModel, run: () => T): T {
    if (++this.depth > MAX_CALL_DEPTH) {
      this.depth--;
      throw new SimError(`call depth limit (${MAX_CALL_DEPTH}) exceeded in ${b.name} (endless recursion?)`, b.name);
    }
    try {
      return run();
    } finally {
      this.depth--;
    }
  }

  /** Executes a block body: RETURN ends this call only; EXIT/CONTINUE outside a loop are errors. */
  private runBody(b: BlockModel, frame: Frame, accessor?: "get" | "set") {
    const views = this.viewsOf(b);
    if (views.length && b.stl) throw new SimError(`${b.name} declares a variable AT another in STL: not simulated; stub ${b.name}`, b.name);
    if (b.stl) return this.runStlBody(b, frame);
    this.frames.push(frame);
    try {
      for (const g of views) this.syncView(g, frame);
      this.exec(this.body(b, accessor), frame);
    } catch (e) {
      if (e instanceof Return) return;
      if (e instanceof Exit || e instanceof Continue) throw new SimError(`${e instanceof Exit ? "EXIT" : "CONTINUE"} outside of a loop in ${b.name}`, b.name);
      if (e instanceof Goto) throw new SimError(`GOTO ${e.label}: ${b.name} has no label ${e.label}: in a statement list around the GOTO`, b.name, e.at);
      throw e;
    } finally {
      // the outputs the caller reads show the last write, through whichever view it went
      try {
        for (const g of views) this.syncView(g, frame);
      } finally {
        this.frames.pop();
      }
    }
  }

  /** x AT y in a block: y and the variables declared AT it, one memory seen as several types. */
  private viewsOf(b: BlockModel): ViewGroup[] {
    let groups = this.views.get(b);
    if (groups) return groups;
    groups = [];
    for (const v of b.vars) {
      if (!v.at || v.at.startsWith("%")) continue;
      const name = v.at.replace(/^#|^"|"$/g, "").toUpperCase();
      const base = b.vars.find((x) => x.name.toUpperCase() === name);
      if (!base) throw new SimError(`${v.name} AT ${v.at}: ${b.name} has no variable ${v.at}`, b.name);
      let g = groups.find((x) => x.members[0] === base);
      if (!g) groups.push((g = { members: [base], names: new Set([name]) }));
      g.members.push(v);
      g.names.add(v.name.toUpperCase());
    }
    this.views.set(b, groups);
    return groups;
  }

  /**
   * Makes the variables of a view group agree: the one whose bytes changed since the last sync is copied into the
   * others (standard S7 layout, layout.ts). Runs when the block starts and ends and before each read of one of them.
   */
  private syncView(g: ViewGroup, frame: Frame) {
    const key = (d: VarDecl) => d.name.toUpperCase();
    const store = key(g.members[0]!) in frame.temps ? frame.temps : frame.mem;
    const membersOf = (t: string) => {
      const udt = this.index.global(t)?.block;
      return udt?.kind === "UDT" ? udt.vars : SYSTEM_TYPES.get(t.toUpperCase());
    };
    let bytes: Uint8Array[];
    try {
      bytes = g.members.map((m) => encode(store[key(m)], m, membersOf));
    } catch (e) {
      if (e instanceof LayoutUnsupported) throw new SimError(`${frame.block.name}: ${g.members.slice(1).map((m) => `${m.name} AT ${m.at}`).join(", ")}: ${e.message}; stub ${frame.block.name} or test the blocks around it`, frame.block.name);
      throw e;
    }
    const images = this.viewImages.get(store) ?? new Map<string, Uint8Array>();
    this.viewImages.set(store, images);
    const old = images.get(key(g.members[0]!));
    const same = (a: Uint8Array, b: Uint8Array) => a.every((x, i) => i >= b.length || x === b[i]);
    const changed = old ? bytes.findIndex((b) => !same(b, old)) : 0;
    if (changed < 0) return;
    const image = new Uint8Array(bytes[0]!.length);
    if (old) image.set(old.subarray(0, image.length));
    image.set(bytes[changed]!.subarray(0, image.length));
    images.set(key(g.members[0]!), image);
    g.members.forEach((m, i) => {
      if (i === changed && bytes[i]!.length <= image.length) return;
      store[key(m)] = decode(image, store[key(m)], m, membersOf) as Value;
      this.clearUnset(store, key(m));
    });
  }

  /** Takes the "not written yet" marks off a variable and everything in it. */
  private clearUnset(container: Struct | Value[], key: string | number) {
    this.unset.get(container)?.delete(key);
    let v = (container as Record<string | number, Value>)[key];
    if (isInstance(v)) v = v.mem;
    if (isArray(v)) (v as ArrayValue).items.forEach((_, i) => this.clearUnset((v as ArrayValue).items, i));
    else if (v && typeof v === "object" && !isPointer(v)) for (const k of Object.keys(v)) this.clearUnset(v as Struct, k);
  }

  /** An STL block (stl.ts): parsed once, and refused before it runs when it uses instructions outside the subset. */
  private runStlBody(b: BlockModel, frame: Frame) {
    const p = this.stlProgram(b, "", () => parseStl(this.index.docs.get(this.uriOf(b))!.text, b.bodyStart ?? b.start, b.end));
    if (p.missing.length) throw new SimError(`"${b.name}" uses STL instructions the simulator does not run yet: ${p.missing.join(", ")}`, b.name);
    const state = stlState();
    runStl(p, this.stlHost(b, frame, (message, offset) => new SimError(message, b.name, offset)), { state });
    // ENO is the BR bit at the end of the block (SAVE puts the RLO there)
    frame.temps[ENO_LOCAL] = state.br;
  }

  /** STL network `n` of a SimaticML block (its translation calls __RUNG_STL(n)), in the block's own frame. */
  private runStlNetwork(frame: Frame, n: number) {
    const b = frame.block;
    const net = b.stlNetworks?.[n];
    if (!net) throw new SimError(`${b.name} has no STL network ${n}`, b.name);
    const p = this.stlProgram(b, String(n), () => parseStl(net.source, 0, net.source.length));
    const fail = (message: string) => new SimError(`STL network ${net.network}: ${message}`, b.name);
    if (p.missing.length) throw fail(`uses STL instructions the simulator does not run yet: ${p.missing.join(", ")}`);
    const previous = frame.stl;
    // SCL/LAD compiler code is not executed as STL, so its ACCUs and RLO are unknown; a new string starts with /FC = 0.
    const state = previous?.network === net.network - 1 ? previous.state : stlState(net.network === 1);
    frame.stl = { network: net.network, state };
    const next = b.stlNetworks?.[n + 1];
    // a string still open at the end of the block ends with it, as in an .awl block
    const goesOn = net.last || next?.network === net.network + 1;
    const ended = runStl(p, this.stlHost(b, frame, fail), {
      state,
      endOpen: goesOn ? undefined : "the logic string is still open at the end of the network and cannot continue in STL: not simulated",
    });
    if (ended) throw new Return();
  }

  /** The parsed STL of a block (key: "" for an .awl body, the network for a SimaticML block), with #RET_VAL as the FC's return value. */
  private stlProgram(b: BlockModel, key: string, parse: () => StlProgram): StlProgram {
    let byKey = this.stlPrograms.get(b);
    if (!byKey) this.stlPrograms.set(b, (byKey = new Map()));
    let p = byKey.get(key);
    if (!p) {
      p = parse();
      if (b.returnType && !b.vars.some((v) => v.name.toUpperCase() === "RET_VAL")) {
        const own = (r: LRef): LRef => (r.root.kind === "local" && r.root.name.toUpperCase() === "RET_VAL" ? { ...r, root: { kind: "local", name: b.name } } : r);
        for (const c of p.code) {
          if (c.operand.kind === "var") c.operand.ref = own(c.operand.ref);
          if (c.operand.kind === "call") for (const q of c.operand.call.params) if (q.value.k === "ref") q.value = { ...q.value, ref: own(q.value.ref) };
        }
      }
      byKey.set(key, p);
    }
    return p;
  }

  /**
   * A CALL of STL through the normal call path, so stubs stand in too. STL writes every parameter with :=; the
   * callee's interface says which are outputs (a block of the workspace or the catalogue); for a type nothing
   * describes they are inputs. RET_VAL := #x takes an FC's return value.
   */
  private stlCall(sc: StlCall, frame: Frame, at: number) {
    const callee: LRef = sc.instance ?? { root: { kind: "global", name: sc.block! }, path: [], start: at };
    const d = sc.instance && !sc.block ? this.declOf(sc.instance, frame) : undefined;
    const type = (sc.block ?? d?.typeRef ?? d?.type)?.replace(/^"|"$/g, "");
    const b = type ? this.index.global(type)?.block : undefined;
    const std = type ? STANDARD_BY_NAME.get(type.toUpperCase()) : undefined;
    // a block nothing describes (a library FC the workspace does not have): what its stub names is an output
    const stub = !b && !std && type ? this.stubOf(type) : undefined;
    const output = (n: string) => {
      const u = n.toUpperCase();
      const v = b?.vars.find((x) => x.name.toUpperCase() === u);
      if (v) return v.section === "Output";
      if (std) return std.params.find((q) => q.name.toUpperCase() === u)?.dir === "out";
      return !!stub && typeof stub === "object" && Object.keys(stub).some((k) => k.toUpperCase() === u);
    };
    const args: Arg[] = [];
    let ret: LRef | undefined;
    for (const q of sc.params) {
      const isRet = q.name.toUpperCase() === "RET_VAL";
      if ((isRet || output(q.name)) && q.value.k !== "ref") throw new SimError(`CALL: ${q.name} is an output and needs a variable`, frame.block.name, at);
      if (isRet) ret = (q.value as Extract<Expr, { k: "ref" }>).ref;
      else args.push({ name: q.name, ...(output(q.name) ? { out: true } : {}), value: q.value });
    }
    const r = this.call({ k: "call", callee, args }, frame);
    if (ret) this.write(ret, r, frame);
  }

  private stlHost(b: BlockModel, frame: Frame, error: (message: string, offset: number) => SimError): StlHost {
    const at = (ref: LRef) => `${ref.root.kind === "global" ? `"${ref.root.name}"` : ref.root.name}${JSON.stringify(ref.path)}`.toUpperCase();
    return {
      read: (ref) => this.read(ref, frame),
      write: (ref, v) => this.write(ref, v, frame),
      typeOf: (ref) => {
        const d = this.declOf(ref, frame);
        return d && !d.isArray && !d.members?.length ? (d.typeRef ?? d.type).replace(/^"|"$/g, "").toUpperCase() : undefined;
      },
      tagAt: (address) => {
        const a = parseAbsolute(address)?.address;
        const g = a ? this.index.allGlobals().find((s) => s.tag?.address && parseAbsolute(s.tag.address)?.address === a) : undefined;
        return g ? { root: { kind: "global", name: g.name }, path: [], start: 0 } : undefined;
      },
      localBit: (address) => {
        if (b.vars.some((v) => v.section === "Temp")) return undefined;
        const name = `${ENO_LOCAL}L${address.slice(2)}`; // a local no source can name, one per bit
        if (!(name.toUpperCase() in frame.temps)) frame.temps[name.toUpperCase()] = false;
        return { root: { kind: "local", name }, path: [], start: 0 };
      },
      now: () => this.time,
      timer: (ref) => {
        let t = this.s5timers.get(at(ref));
        if (!t) this.s5timers.set(at(ref), (t = { running: false, start: 0, preset: 0, last: false }));
        return t;
      },
      call: (c, offset) => this.stlCall(c, frame, offset),
      tick: (offset) => this.tick(frame, offset),
      fail: (message, offset) => {
        throw error(message, offset);
      },
    };
  }

  private callFc(b: BlockModel, c: Extract<Expr, { k: "call" }>, caller: Frame | null, capture?: Struct): Value {
    return this.enter(b, () => {
      const mem: Struct = this.structOf(b.vars.filter((v) => v.section === "Input" || v.section === "Output" || v.section === "InOut"), b);
      const temps: Struct = this.markUnset(this.structOf(b.vars.filter((v) => v.section === "Temp"), b));
      Object.assign(temps, this.constants(b));
      for (const t of b.ladTemps ?? []) temps[t.toUpperCase()] = false;
      this.bindInputs(mem, b, c.args, caller);
      const frame: Frame = { block: b, mem, temps };
      temps[b.name.toUpperCase()] = b.returnType && !/^void$/i.test(b.returnType) ? this.defaultValue({ type: b.returnType, typeRef: b.returnType, isArray: false }, b) : undefined;
      this.runBody(b, frame);
      this.bindOutputs(mem, b, c.args, caller);
      if (capture) Object.assign(capture, mem, { [ENO_LOCAL]: temps[ENO_LOCAL] ?? true });
      return temps[b.name.toUpperCase()];
    });
  }

  private bindInputs(mem: Struct, b: BlockModel | null, args: { name?: string; out?: boolean; value: Expr }[], caller: Frame | null) {
    const vars = b ? this.callVars(b) : [];
    const params = vars.filter((v) => v.section === "Input" || v.section === "InOut");
    args.forEach((a, i) => {
      // a VARIANT or ARRAY[*] parameter, an output one too, is bound to the caller's variable before the call
      const byRef = (k: string | undefined) => {
        const d = k ? vars.find((v) => v.name.toUpperCase() === k) : undefined;
        return !!d && (/^variant$/i.test(d.type.trim()) || !!splitArrayType(d.type)?.dims.some((x) => x.trim() === "*"));
      };
      if (a.out) {
        const k = a.name?.toUpperCase();
        if (byRef(k)) mem[k!] = this.bindReference(a.value, caller);
        return;
      }
      const key = (a.name ?? params[i]?.name)?.toUpperCase();
      if (!key) throw new SimError("positional argument without matching parameter", caller?.block.name);
      if (!(key in mem)) throw new SimError(`${a.name ?? key} is not an input of ${b?.name ?? "the block"}`, caller?.block.name);
      if (byRef(key)) {
        mem[key] = this.bindReference(a.value, caller);
        return;
      }
      // an input gets a copy; an IN_OUT is the caller's variable itself (by reference)
      const inOut = vars.some((v) => v.section === "InOut" && v.name.toUpperCase() === key);
      const value = this.eval(a.value, caller);
      const d = params.find((p) => p.name.toUpperCase() === key);
      mem[key] = inOut ? value : typeof value === "number" && d && !d.isArray && /^REAL$/i.test(d.typeRef ?? d.type) ? Math.fround(value) : copyValue(value);
      this.onWrite?.(mem, key, mem[key]!, caller);
    });
  }

  /**
   * What a VARIANT or ARRAY[*] parameter holds: where the caller's variable is and its declared type (TypeOf reads
   * it). A parameter of the caller passed on is passed as it is; a constant or expression gets a place of its own.
   */
  /** Where a pointer points: a VARIANT's variable found again from its root, else the place it was made for. */
  private placeOf(p: Pointer): { obj: Struct | Value[]; key: string | number } {
    return p.via ? this.locate(p.via.ref, p.via.frame as Frame | null) : p.__ptr;
  }

  private bindReference(e: Expr, caller: Frame | null): Pointer {
    if (e.k === "ref") {
      // the array indices evaluated once, as the PLC evaluates an actual parameter once (an index may call an FC)
      const ref = { ...e.ref, path: e.ref.path.map((s) => ("index" in s ? { index: s.index.map((x): Expr => ({ k: "lit", value: Number(this.eval(x, caller)), type: "int" })) } : s)) };
      const at = this.locate(ref, caller, true);
      const raw = (at.obj as Struct)[at.key as string] ?? (at.obj as Value[])[at.key as number];
      if (isPointer(raw) && raw.variant) return raw;
      const decl = this.declOf(e.ref, caller);
      // found again from its root at every use, with those indices: an assignment to the structure or array around
      // it ("DB".point := "DB".other) replaces the storage, not the variable
      return { __ptr: this.locate(ref, caller), ref: true, variant: decl ? { decl } : {}, via: { ref, frame: caller } };
    }
    const decl = this.staticDecl(e, caller);
    return { __ptr: { obj: [this.eval(e, caller)], key: 0 }, ref: true, variant: decl ? { decl } : {} };
  }

  private bindOutputs(mem: Struct, b: BlockModel | null, args: { name?: string; out?: boolean; value: Expr }[], caller: Frame | null) {
    const vars = b ? this.callVars(b) : [];
    const params = vars.filter((v) => v.section === "Input" || v.section === "InOut");
    args.forEach((a, i) => {
      const key = (a.name ?? (a.out ? undefined : params[i]?.name))?.toUpperCase();
      if (!key) return;
      const bound = mem[key];
      if (isPointer(bound) && bound.variant) return; // a VARIANT or ARRAY[*] wrote into the caller's variable itself
      const isInOut = vars.some((v) => v.section === "InOut" && v.name.toUpperCase() === key);
      if ((a.out || isInOut) && a.value.k === "ref") this.write(a.value.ref, mem[key], caller);
    });
  }

  /** Runs one call of an FB instance (user FB or standard FB). */
  runInstance(inst: Instance, args: { name?: string; out?: boolean; value: Expr }[] = [], caller: Frame | null = null) {
    if (inst.stub || this.stubOf(inst.__fb)) return this.runStub(inst, args, caller);
    if (inst.std) {
      const iec = this.isIec(caller?.block);
      const aliases: Record<string, string> = /^CT(U|D|UD)(_|$)/i.test(inst.__fb) ? { RESET: "R", LOAD: "LD" } : /^SR$/i.test(inst.__fb) ? { SET1: "S1", RESET: "R" } : /^RS$/i.test(inst.__fb) ? { SET: "S", RESET1: "R1" } : {};
      const inputs = iec ? args.map((a) => ({ ...a, name: a.name && (aliases[a.name.toUpperCase()] ?? a.name) })) : args;
      this.bindInputs(inst.mem, null, inputs, caller);
      this.stdStep(inst, undefined, iec);
      this.bindOutputs(inst.mem, null, args, caller);
      return;
    }
    this.runFbBody(inst, this.block(inst.__fb), args, caller);
  }

  private runFbBody(inst: Instance, b: BlockModel, args: { name?: string; out?: boolean; value: Expr }[], caller: Frame | null) {
    this.enter(b, () => {
      this.bindInputs(inst.mem, b, args, caller);
      const temps = this.markUnset(this.structOf(b.vars.filter((v) => v.section === "Temp"), b));
      Object.assign(temps, this.constants(b));
      for (const t of b.ladTemps ?? []) temps[t.toUpperCase()] = false;
      this.runBody(b, { block: b, mem: inst.mem, temps, inst });
      this.bindOutputs(inst.mem, b, args, caller);
    });
  }

  /** A METHOD of a user FB: its own inputs, outputs and locals for each call; the instance's variables shared. */
  private callMethod(inst: Instance, m: BlockModel, c: Extract<Expr, { k: "call" }>, caller: Frame | null): Value {
    return this.enter(m, () => {
      const own = { ...this.constants(m), ...this.structOf(m.vars, m) };
      this.bindInputs(own, m, c.args, caller);
      own[m.name.toUpperCase()] = m.returnType && !/^void$/i.test(m.returnType) ? this.defaultValue({ type: m.returnType, typeRef: m.returnType, isArray: false }, m) : undefined;
      this.runBody(m, { block: m, mem: inst.mem, temps: own, inst });
      this.bindOutputs(own, m, c.args, caller);
      return own[m.name.toUpperCase()];
    });
  }

  /**
   * A PROPERTY of a function block instance: fb.Speed, THIS^.Speed, or Speed inside the FB or its methods (where no
   * variable has the name). Reading it runs its GET, writing its SET.
   */
  private propertyAt(ref: LRef, frame: Frame | null): { inst: Instance; prop: BlockModel } | undefined {
    if (!this.methods) this.methodTable();
    if (!this.hasProperties) return undefined;
    let inst: Instance | undefined;
    let name: string;
    const last = ref.path[ref.path.length - 1];
    if (!ref.path.length) {
      if (!frame?.inst || ref.root.kind !== "ident") return undefined;
      const u = ref.root.name.toUpperCase();
      if (u in frame.temps || u in frame.mem) return undefined;
      inst = frame.inst;
      name = ref.root.name;
    } else {
      if (!last || !("member" in last)) return undefined;
      const base = { ...ref, path: ref.path.slice(0, -1) };
      const first = base.path[0];
      if (ref.root.name.toUpperCase() === "THIS" && base.path.length === 1 && first && "deref" in first) inst = frame?.inst;
      else {
        let v: Value;
        try {
          v = this.read(base, frame);
        } catch {
          return undefined; // not an instance: the normal path reports what is wrong
        }
        if (!isInstance(v)) return undefined;
        inst = v;
      }
      name = last.member;
    }
    if (!inst) return undefined;
    const prop = this.methodOf(inst.__fb, name);
    return prop?.property ? { inst, prop } : undefined;
  }

  private runProperty(inst: Instance, prop: BlockModel, accessor: "get" | "set", value?: Value): Value {
    if (!prop.property?.[accessor])
      throw new SimError(`${prop.owner}.${prop.name} has no ${accessor.toUpperCase()}: it ${accessor === "set" ? "is read-only" : "can only be written"}`, prop.name);
    return this.enter(prop, () => {
      const own = { ...this.constants(prop, accessor), ...this.structOf(prop.vars.filter((v) => !v.accessor || v.accessor === accessor), prop, accessor) };
      const key = prop.name.toUpperCase();
      const decl = { type: prop.returnType ?? "INT", typeRef: prop.returnType, isArray: false };
      own[key] = accessor === "set" ? (typeof value === "number" ? fitNumber(value, decl) : value) : this.defaultValue(decl, prop);
      this.runBody(prop, { block: prop, mem: inst.mem, temps: own, inst, accessor }, accessor);
      return own[key];
    });
  }

  /** A METHOD to call: a PROPERTY of the same name is read or written, never called. */
  private callableOf(fb: string, name: string): BlockModel | undefined {
    const m = this.methodOf(fb, name);
    return m?.property ? undefined : m;
  }

  private hasProperties = false;
  private methods?: Map<string, BlockModel>;
  private methodTable(): Map<string, BlockModel> {
    if (!this.methods) {
      this.methods = new Map();
      for (const g of this.index.allGlobals())
        if (g.block?.owner) {
          this.methods.set(`${g.block.owner}.${g.block.name}`.toUpperCase(), g.block);
          if (g.block.property) this.hasProperties = true;
        }
    }
    return this.methods;
  }

  /** METHOD `name` of the function block `fb`. */
  private methodOf(fb: string, name: string): BlockModel | undefined {
    const methods = this.methodTable();
    const direct = methods.get(`${fb}.${name}`.toUpperCase());
    if (direct) return direct;
    const b = this.index.global(fb)?.block;
    if (!b?.extends?.length) return undefined;
    for (const parent of this.ancestors(b).reverse().slice(1)) {
      const inherited = methods.get(`${parent.name}.${name}`.toUpperCase());
      if (inherited) return inherited;
    }
    return undefined;
  }

  /** One step of a standard FB; `method` is the instruction called on IEC_TIMER/IEC_COUNTER data. */
  private stdStep(inst: Instance, method?: string, iec = false) {
    if (this.stdReplay) return this.stdReplay(inst);
    const m = inst.mem;
    const s = inst.std!;
    const now = this.time;
    // CTU and CTD on IEC_COUNTER data report through QU / QD instead of Q
    const setQ = (fallback: "QU" | "QD", v: boolean) => void ("Q" in m ? (m.Q = v) : ((m[fallback] = v), (s.q = fallback)));
    const kind = (method ?? inst.__fb)
      .toUpperCase()
      .replace(/_(L?TIME)$/, "")
      .replace(/_(SINT|INT|DINT|LINT|USINT|UINT|UDINT|ULINT)$/, "");
    switch (kind) {
      case "TON": {
        if (m.IN && !s.prev) s.start = now;
        if (m.IN) {
          m.ET = Math.min(now - (s.start as number), m.PT as number);
          m.Q = (m.ET as number) >= (m.PT as number);
        } else {
          m.ET = 0;
          m.Q = false;
        }
        s.prev = !!m.IN;
        break;
      }
      case "TONR": {
        // ET adds up the time IN is TRUE and stays while IN is FALSE; R clears it
        if (m.R) {
          s.acc = 0;
          m.ET = 0;
          m.Q = false;
          s.prev = false;
          break;
        }
        const acc = (s.acc as number | undefined) ?? 0;
        if (m.IN && !s.prev) s.start = now;
        if (m.IN) m.ET = Math.min(acc + now - (s.start as number), m.PT as number);
        else if (s.prev) s.acc = m.ET = Math.min(acc + now - (s.start as number), m.PT as number);
        m.Q = (m.ET as number) >= (m.PT as number);
        s.prev = !!m.IN;
        break;
      }
      case "TOF": {
        if (m.IN) {
          m.Q = true;
          m.ET = 0;
          s.running = false;
        } else if (s.prev) {
          s.start = now;
          s.running = true;
        }
        if (!m.IN && s.running) {
          m.ET = Math.min(now - (s.start as number), m.PT as number);
          m.Q = (m.ET as number) < (m.PT as number);
          if (!m.Q) s.running = false;
        }
        s.prev = !!m.IN;
        break;
      }
      case "TP": {
        if (m.IN && !s.prev && !s.running) {
          s.start = now;
          s.running = true;
        }
        if (s.running) {
          m.ET = Math.min(now - (s.start as number), m.PT as number);
          if ((m.ET as number) >= (m.PT as number)) s.running = false;
        } else if (!m.IN) m.ET = 0;
        m.Q = !!s.running;
        s.prev = !!m.IN;
        break;
      }
      case "CTU":
        if (m.R) m.CV = 0;
        else if (m.CU && !s.prev) m.CV = (m.CV as number) + 1;
        setQ("QU", (m.CV as number) >= (m.PV as number));
        s.prev = !!m.CU;
        break;
      case "CTD":
        if (m.LD) m.CV = m.PV;
        else if (m.CD && !s.prevD && (!iec || (m.CV as number) > 0)) m.CV = (m.CV as number) - 1;
        setQ("QD", (m.CV as number) <= 0);
        s.prevD = !!m.CD;
        break;
      case "CTUD":
        if (m.R) m.CV = 0;
        else if (m.LD) m.CV = m.PV;
        else {
          const up = m.CU && !s.prevU;
          const down = m.CD && !s.prevD;
          if (!iec || !(up && down)) {
            if (up) m.CV = (m.CV as number) + 1;
            if (down && (!iec || (m.CV as number) > 0)) m.CV = (m.CV as number) - 1;
          }
        }
        m.QU = (m.CV as number) >= (m.PV as number);
        m.QD = (m.CV as number) <= 0;
        s.prevU = !!m.CU;
        s.prevD = !!m.CD;
        break;
      case "R_TRIG":
        m.Q = !!m.CLK && !s.prev;
        s.prev = !!m.CLK;
        break;
      case "F_TRIG":
        m.Q = !m.CLK && !!s.prev;
        s.prev = !!m.CLK;
        break;
      case "SR":
        m.Q1 = !!m.S1 || (!m.R && !!m.Q1);
        break;
      case "RS":
        m.Q1 = !m.R1 && (!!m.S || !!m.Q1);
        break;
      default:
        throw new SimError(`${inst.__fb}${method ? `.${method}` : ""} is not simulated`);
    }
  }

  // ------------------------------------------------------------------ statements

  private exec(stmts: Stmt[], f: Frame) {
    for (let i = 0; i < stmts.length; i++) {
      try {
        this.stmt(stmts[i]!, f);
      } catch (e) {
        // GOTO: on after the label when it is in this list; the jump leaves every list inside it
        const to = e instanceof Goto ? stmts.findIndex((s) => s.k === "label" && s.name.toUpperCase() === e.label.toUpperCase()) : -1;
        if (to < 0) throw e;
        i = to;
      }
    }
  }

  private interfaceTyped(ref: LRef, f: Frame): boolean {
    const d = this.declOf(ref, f);
    return !!d && !d.isArray && !!this.index.global((d.typeRef ?? d.type).replace(/^"|"$/g, ""))?.block?.interface;
  }

  /** Counts a statement or loop iteration against the per-call step budget. */
  private tick(f: Frame, at: number) {
    if (++this.steps > this.maxStepsPerCall) throw new SimError("step limit exceeded (endless loop?)", f.block.name, at);
  }

  private stmt(s: Stmt, f: Frame) {
    this.onStatement?.(s, f);
    try {
      this.tick(f, s.at);
      switch (s.k) {
        case "empty":
          return;
        case "assign":
          // itf := fbInstance; with an INTERFACE variable: it refers to the instance, as REF= does
          if (s.value.k === "ref" && this.interfaceTyped(s.target, f)) {
            const at = this.locate(s.target, f, true);
            (at.obj as Record<string | number, Value>)[at.key] = { __ptr: this.locate(s.value.ref, f), ref: true };
            return;
          }
          return this.write(s.target, this.eval(s.value, f, s.target), f);
        case "bind": {
          const at = this.locate(s.target, f, true);
          (at.obj as Record<string | number, Value>)[at.key] = { __ptr: this.locate(s.source, f), ref: true };
          return;
        }
        case "call":
          this.call(s.call, f);
          return;
        case "if": {
          for (const b of s.branches)
            if (this.eval(b.cond, f)) {
              this.exec(b.body, f);
              return;
            }
          if (s.else) this.exec(s.else, f);
          return;
        }
        case "case": {
          const v = this.eval(s.sel, f) as number;
          for (const item of s.items)
            for (const l of item.labels) {
              const lo = this.eval(l.lo, f) as number;
              const hi = l.hi ? (this.eval(l.hi, f) as number) : lo;
              if (v >= lo && v <= hi) {
                this.exec(item.body, f);
                return;
              }
            }
          if (s.else) this.exec(s.else, f);
          return;
        }
        case "for": {
          const counter = this.declOf(s.v, f);
          if (counter && !counter.isArray && /^L?REAL$/i.test(counter.typeRef ?? counter.type) && !this.isIec(f.block))
            throw new SimError(`Invalid data type in the FOR instruction: the counter #${s.v.root.name} is a ${counter.type}, and TIA Portal takes only an integer`, f.block.name, s.at);
          const by = s.by ? (this.eval(s.by, f) as number) : 1;
          const to = this.eval(s.to, f) as number;
          this.write(s.v, this.eval(s.from, f), f);
          while (by >= 0 ? (this.read(s.v, f) as number) <= to : (this.read(s.v, f) as number) >= to) {
            this.tick(f, s.at);
            try {
              this.exec(s.body, f);
            } catch (e) {
              if (e instanceof Exit) break;
              if (!(e instanceof Continue)) throw e;
            }
            this.write(s.v, (this.read(s.v, f) as number) + by, f);
          }
          return;
        }
        case "while":
          while (this.eval(s.cond, f)) {
            this.tick(f, s.at);
            try {
              this.exec(s.body, f);
            } catch (e) {
              if (e instanceof Exit) break;
              if (!(e instanceof Continue)) throw e;
            }
          }
          return;
        case "repeat":
          do {
            this.tick(f, s.at);
            try {
              this.exec(s.body, f);
            } catch (e) {
              if (e instanceof Exit) break;
              if (!(e instanceof Continue)) throw e;
            }
          } while (!this.eval(s.until, f));
          return;
        case "label":
          return;
        case "goto":
          throw new Goto(s.label, s.at);
        case "exit":
          throw new Exit();
        case "continue":
          throw new Continue();
        case "return":
          throw new Return();
      }
    } catch (e) {
      if (e instanceof SimError && e.offset === undefined) throw new SimError(e.message, e.block ?? f.block.name, s.at);
      throw e;
    } finally {
      this.onStatementEnd?.(s, f);
    }
  }

  /** Top-level call of a block from a test: FB instance or FC with argument values. */
  callBlock(target: Instance | string, inputs: Record<string, Value> = {}): { returnValue?: Value; outputs: Struct } {
    this.steps = 0;
    this.depth = 0;
    const lit = (v: Value): Expr => ({ k: "lit", value: v as never, type: typeof v === "boolean" ? "bool" : typeof v === "string" ? "string" : "real", typeName: "LREAL" });
    const args = Object.entries(inputs).map(([name, value]) => ({ name, value: lit(value) }));
    try {
      if (typeof target === "string") {
        const b = this.block(target);
        const call = { k: "call" as const, callee: { root: { kind: "global" as const, name: b.name }, path: [], start: 0 }, args };
        const mem: Struct = {};
        const r = this.callFc(b, call, null, mem);
        return { returnValue: r, outputs: mem };
      }
      this.runInstance(target, args);
      return { outputs: target.mem };
    } catch (e) {
      if (e instanceof RangeError) throw new SimError(`call depth exceeded (endless recursion?): ${e.message}`);
      throw e;
    }
  }
}

/** Public helper: TIME text or number of ms. */
export function toMs(v: unknown): number {
  if (typeof v === "number") return v;
  const s = String(v).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/i.exec(s);
  if (m) return Number(m[1]) * ({ ms: 1, s: 1000, m: 60_000, h: 3_600_000 } as Record<string, number>)[m[2]!.toLowerCase()]!;
  if (/^(T|TIME|LT|LTIME)#/i.test(s)) {
    return [...s.slice(s.indexOf("#") + 1).matchAll(/(\d+(?:\.\d+)?)(ms|d|h|m|s)/gi)].reduce((acc, x) => acc + Number(x[1]) * ({ ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as Record<string, number>)[x[2]!.toLowerCase()]!, 0);
  }
  throw new SimError(`not a duration: ${s}`);
}
