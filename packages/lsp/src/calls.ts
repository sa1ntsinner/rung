// SPDX-License-Identifier: BUSL-1.1
// Block calls against the block they call, like TIA Portal's "Update block call": an argument the callee no
// longer has, and parameters an FC call leaves out (TIA wants every input and in/out of an FC supplied).
import { INSTRUCTION_BY_NAME, STANDARD_BY_NAME } from "./catalog.js";
import { firstFrom, type Token } from "./lexer.js";
import type { BlockModel, Ref } from "./parser.js";
import type { FeatureDiagnostic } from "./features.js";
import { scopedTo, type Doc, type WorkspaceIndex } from "./workspace.js";

export interface CallParam {
  name: string;
  section: "Input" | "Output" | "InOut";
  type: string;
  documentation?: string;
}

export interface CallArg {
  name?: string;
  nameStart?: number;
  nameEnd?: number;
  out?: boolean;
  /** The whole argument, `Name := value` */
  start: number;
  end: number;
}

export interface CallSite {
  ref: Ref;
  callee: { name: string; kind: "FC" | "FB" | "std"; params: CallParam[]; returnType?: string; documentation?: string };
  open: number;
  /** Offset of the closing parenthesis, or the end of an unfinished call. */
  close: number;
  args: CallArg[];
}

const SECTIONS = new Set(["Input", "Output", "InOut"]);
const ALWAYS = new Set(["EN", "ENO"]);

export function paramsOf(index: WorkspaceIndex, typeName: string): CallSite["callee"] | undefined {
  const g = index.global(typeName);
  const b: BlockModel | undefined = g?.block;
  if (b && (b.kind === "FC" || b.kind === "FB"))
    return { name: b.name, kind: b.kind, returnType: b.returnType, documentation: b.comment, params: b.vars.filter((v) => SECTIONS.has(v.section)).map((v) => ({ name: v.name, section: v.section as CallParam["section"], type: v.type, documentation: v.comment })) };
  const std = STANDARD_BY_NAME.get(typeName.toUpperCase()) ?? INSTRUCTION_BY_NAME.get(typeName.toUpperCase());
  if (std)
    return { name: std.name, kind: "std", returnType: std.returns, documentation: std.doc, params: std.params.map((p) => ({ name: p.name, section: p.dir === "in" ? "Input" : p.dir === "out" ? "Output" : "InOut", type: p.type, documentation: p.note })) };
  return undefined;
}

function calleeOf(index: WorkspaceIndex, block: BlockModel, ref: Ref, decl: (name: string) => { type: string; typeRef?: string } | undefined): CallSite["callee"] | undefined {
  if (ref.members.length) return undefined;
  if (ref.kind === "global") {
    const g = index.global(ref.name)?.block;
    if (g?.kind === "FC") return paramsOf(index, g.name);
    if (g?.kind === "DB" && g.dbOf) return paramsOf(index, g.dbOf); // "Motor_DB"(...): the FB of the instance DB
    return undefined;
  }
  if (ref.kind === "local") {
    const d = decl(ref.name); // #inst(...): a multi-instance
    const t = d && (d.typeRef ?? d.type).replace(/^"|"$/g, "");
    return t ? paramsOf(index, t) : undefined;
  }
  return (STANDARD_BY_NAME.get(ref.name.toUpperCase()) ?? INSTRUCTION_BY_NAME.get(ref.name.toUpperCase()))?.kind === "function" ? paramsOf(index, ref.name) : undefined;
}

/** The argument list after a call reference, split at top-level commas. */
function argsAfter(tokens: Token[], from: number, incomplete: boolean): { open: number; close: number; args: CallArg[] } | undefined {
  let i = firstFrom(tokens, from);
  if (i < 0 || tokens[i]!.text !== "(") return undefined;
  const args: CallArg[] = [];
  const open = tokens[i]!.start;
  let slotStart = tokens[i]!.end;
  let depth = 0;
  let cur: CallArg | undefined;
  let prevEnd = tokens[i]!.end;
  for (; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (incomplete && (t.kind === "eof" || t.text === ";" || /^END_/.test(t.upper))) {
      args.push({ ...(cur ?? { start: slotStart }), end: t.start });
      return { open, close: t.start, args };
    }
    if (t.text === "(" || t.text === "[") {
      depth++;
      if (depth === 1) {
        prevEnd = t.end;
        continue;
      }
    } else if (t.text === ")" || t.text === "]") {
      depth--;
      if (depth === 0) {
        if (cur || incomplete) args.push({ ...(cur ?? { start: slotStart }), end: incomplete ? t.start : prevEnd });
        return { open, close: t.start, args };
      }
    } else if (depth === 1 && t.text === ",") {
      if (cur || incomplete) args.push({ ...(cur ?? { start: slotStart }), end: incomplete ? t.start : prevEnd });
      cur = undefined;
      slotStart = t.end;
      prevEnd = t.end;
      continue;
    }
    if (depth >= 1) {
      if (!cur) {
        cur = { start: t.start, end: t.end };
        const next = tokens[i + 1];
        // a parameter whose name is no plain identifier is written quoted: #m("Start request" := TRUE)
        if (depth === 1 && (t.kind === "ident" || t.kind === "global") && (next?.text === ":=" || next?.text === "=>" || (incomplete && next?.text === ":")))
          Object.assign(cur, { name: t.text.replace(/^"|"$/g, ""), nameStart: t.start, nameEnd: t.end, out: next!.text === "=>" });
      }
      prevEnd = t.end;
    }
  }
  return undefined;
}

export function callSites(index: WorkspaceIndex, uri: string, decl: (block: BlockModel, name: string) => { type: string; typeRef?: string } | undefined, incomplete = false): CallSite[] {
  index = scopedTo(index, uri); // names mean the objects of this file's PLC
  const doc = index.docs.get(uri);
  if (!doc?.parsed || !/\.scl$/i.test(uri)) return [];
  const tokens = doc.parsed.tokens.filter((t) => t.kind !== "comment" && t.kind !== "pragma");
  const out: CallSite[] = [];
  for (const block of doc.parsed.blocks)
    for (const ref of block.refs) {
      if (ref.access !== "call") continue;
      const callee = calleeOf(index, block, ref, (n) => decl(block, n));
      if (!callee) continue;
      const a = argsAfter(tokens, ref.end, incomplete);
      if (a) out.push({ ref, callee, ...a });
    }
  return out;
}

/** EN and ENO are supplied by TIA Portal. An SCL FC call uses IF for conditional execution. */
export function enableDiagnostics(index: WorkspaceIndex, doc: Doc, block: BlockModel, all: Token[], decl: (name: string) => { type: string; typeRef?: string } | undefined): FeatureDiagnostic[] {
  const out: FeatureDiagnostic[] = [];
  for (const v of block.vars) {
    if (!v.src || !SECTIONS.has(v.section) || !ALWAYS.has(v.name.toUpperCase())) continue;
    const confirmed = block.kind !== "OB" && doc.text[v.src.name.start] !== '"';
    out.push({ ...v.src.name, severity: confirmed ? "error" : "warning", code: "RESERVED_PARAMETER",
      message: confirmed ? `Tag #${v.name} not defined. Rename this parameter.` : `Rename "${v.name}" to avoid a conflict with EN/ENO in TIA Portal.` });
  }
  if (block.bodyStart === undefined || !all.some((t) => (t.kind === "ident" && t.upper === "EN") || (t.kind === "global" && t.upper === '"EN"'))) return out;
  const tokens = all.filter((t) => t.kind !== "comment" && t.kind !== "pragma");
  for (const ref of block.refs) {
    if (ref.callOpen === undefined || ref.start < block.bodyStart) continue;
    const call = argsAfter(tokens, ref.callOpen, false);
    for (const arg of call?.args ?? []) {
      if (arg.name?.toUpperCase() !== "EN" || arg.out) continue;
      const start = arg.nameStart!;
      const confirmed = doc.text[start] !== '"' && calleeOf(index, block, ref, decl)?.kind === "FC";
      out.push({ start, end: arg.nameEnd!, severity: confirmed ? "error" : "warning", code: "EN_ARGUMENT",
        message: confirmed ? "TIA Portal rejects EN := in an SCL call. Use IF to call conditionally." : "TIA Portal may reject EN := in this SCL call. Use IF to call conditionally." });
    }
  }
  return out;
}

export function orderedParams(callee: CallSite["callee"]): CallParam[] {
  return ["Input", "InOut", "Output"].flatMap((section) => callee.params.filter((p) => p.section === section));
}

/** Parameters an FC call must supply but does not: TIA Portal wants every input, in/out and output of an FC (named calls only). */
/** IEC timers: TIA Portal refuses a call without IN or PT ("Parameter 'PT' has to be used"), a reset call too. */
const TIMER = /^(TON|TOF|TP|TONR)(_L?TIME)?$/i;

export function missingParams(site: CallSite): CallParam[] {
  if (site.args.some((a) => !a.name)) return [];
  const given = new Set(site.args.map((a) => a.name!.toUpperCase()));
  if (site.callee.kind === "std" && TIMER.test(site.callee.name)) return site.callee.params.filter((p) => (p.name === "IN" || p.name === "PT") && !given.has(p.name));
  if (site.callee.kind !== "FC") return [];
  return site.callee.params.filter((p) => !given.has(p.name.toUpperCase()));
}

export function unknownArgs(site: CallSite): CallArg[] {
  const known = new Set(site.callee.params.map((p) => p.name.toUpperCase()));
  // CONCAT, MIN, MAX, MUX, ... take as many inputs as the call names: IN1, IN2, IN3, ...
  const extensible = (n: string) => site.callee.kind === "std" && /^IN\d+$/i.test(n);
  return site.args.filter((a) => a.name && !known.has(a.name.toUpperCase()) && !ALWAYS.has(a.name.toUpperCase()) && !extensible(a.name));
}

/** A value that compiles for a new input: FALSE, 0, 0.0, T#0s, ''; for anything else a variable to declare. */
export function defaultArgument(p: CallParam): string {
  const t = p.type.replace(/^"|"$/g, "").toUpperCase();
  if (p.section === "InOut") return `#${p.name}`;
  if (t === "BOOL") return "FALSE";
  if (/^(U?S?INT|U?D?INT|U?LINT|BYTE|WORD|DWORD|LWORD)$/.test(t)) return "0";
  if (/^L?REAL$/.test(t)) return "0.0";
  if (t === "TIME") return "T#0s";
  if (t === "LTIME") return "LT#0s";
  if (/^W?STRING/.test(t)) return "''";
  return `#${p.name}`;
}
