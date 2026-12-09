// SPDX-License-Identifier: BUSL-1.1
import type { FeatureDiagnostic } from "./features.js";
import { firstFrom, type Token } from "./lexer.js";
import { unquote, type BlockModel } from "./parser.js";
import type { Doc, WorkspaceIndex } from "./workspace.js";

const INT_BITS = new Map([
  ["SINT", 8], ["INT", 16], ["DINT", 32], ["LINT", 64],
  ["USINT", -8], ["UINT", -16], ["UDINT", -32], ["ULINT", -64],
]);
const real = (type: string) => type === "REAL" || type === "LREAL" || type === "FLOAT";
const PRECEDENCE = new Map([["+", 1], ["-", 1], ["*", 2], ["/", 2], ["MOD", 2], ["**", 3]]);
const ENDS = new Set([")", "]", ",", ";", "=", "<>", "<", ">", "<=", ">=", "AND", "&", "OR", "XOR", "THEN", "DO", "TO", "BY", "OF"]);

interface Numeric {
  value: number;
  type: string;
  uncertain?: boolean;
}

function checked(value: number, type: string): Numeric | undefined {
  if (real(type)) {
    if (type === "REAL") value = Math.fround(value);
    return Number.isFinite(value) ? { value, type } : undefined;
  }
  if (!Number.isSafeInteger(value)) return undefined;
  if (type) {
    const bits = INT_BITS.get(type);
    if (!bits) return undefined;
    const limit = 2 ** (bits < 0 ? -bits : bits - 1);
    if (value < (bits < 0 ? 0 : -limit) || value >= limit) return undefined;
  }
  return { value, type };
}

function literal(raw: string): Numeric | undefined {
  const text = raw.trim().toUpperCase().replace(/_/g, "");
  const typed = /^([A-Z]+)#/.exec(text);
  const type = typed?.[1] ?? "";
  const digits = text.slice(typed?.[0].length ?? 0);
  const based = /^([+-]?)(?:2#([01]+)|8#([0-7]+)|16#([0-9A-F]+))$/.exec(digits);
  if (based) {
    if (type && !INT_BITS.has(type)) return undefined;
    const value = based[2] ? parseInt(based[2], 2) : based[3] ? parseInt(based[3], 8) : parseInt(based[4]!, 16);
    return checked(based[1] === "-" ? -value : value, type);
  }
  if (!/^[+-]?\d+(?:\.\d+)?(?:E[+-]?\d+)?$/.test(digits)) return undefined;
  const fractional = /[.E]/.test(digits);
  if (fractional && type && !real(type)) return undefined;
  return checked(Number(digits), type || (fractional ? "FLOAT" : ""));
}

function fold(op: string, a: Numeric, b: Numeric): Numeric | undefined {
  const floating = real(a.type) || real(b.type) || op === "**";
  const mixed = Boolean(a.type && b.type && a.type !== b.type);
  let type = a.type || b.type;
  if (floating) {
    type = [a.type, b.type].includes("LREAL") ? "LREAL" : [a.type, b.type].includes("REAL") ? "REAL" : "FLOAT";
  } else {
    // shortcut: skip mixed signedness and overflowing intermediates until lint models PLC integer promotion and wrapping.
    const leftBits = INT_BITS.get(a.type) ?? 0;
    const rightBits = INT_BITS.get(b.type) ?? 0;
    if (leftBits * rightBits < 0) return undefined;
    if (Math.abs(rightBits) > Math.abs(leftBits)) type = b.type;
    if (!checked(a.value, type) || !checked(b.value, type)) return undefined;
  }
  const l = type === "REAL" ? Math.fround(a.value) : a.value;
  const r = type === "REAL" ? Math.fround(b.value) : b.value;
  let value: number;
  switch (op) {
    case "+": value = l + r; break;
    case "-": value = l - r; break;
    case "*": value = l * r; break;
    case "/":
      if (r === 0) return undefined;
      value = floating ? l / r : Math.trunc(l / r);
      break;
    case "MOD":
      if (floating || r === 0) return undefined;
      value = l % r;
      break;
    case "**": value = l ** r; break;
    default: return undefined;
  }
  const result = checked(value, type);
  if (result) result.uncertain = a.uncertain || b.uncertain || mixed;
  return result;
}

/** Read the right operand of each division, without parsing or executing the rest of the statement. */
export function zeroDivisors(index: WorkspaceIndex, doc: Doc, block: BlockModel): FeatureDiagnostic[] {
  if (block.bodyStart === undefined) return [];
  const all = doc.parsed!.tokens;
  const from = firstFrom(all, block.bodyStart);
  if (from < 0) return [];
  const to = firstFrom(all, block.end);
  const tokens = all.slice(from, to < 0 ? all.length : to).filter((t) => t.kind !== "comment" && t.kind !== "pragma");
  const out: FeatureDiagnostic[] = [];

  function constant(t: Token): Numeric | undefined {
    const name = unquote(t.text);
    const local = t.kind === "local" ? block.vars.find((v) => v.name.toUpperCase() === name.toUpperCase() && v.section === "Constant") : undefined;
    const tag = t.kind === "global" ? index.global(name)?.tag : undefined;
    const init = local?.init ?? tag?.value;
    const type = (local?.type ?? tag?.dataType)?.toUpperCase();
    const n = init === undefined ? undefined : literal(init);
    // shortcut: read literal initializers, extend when the PLC's constant declarations carry expressions.
    const value = n && type && (real(type) || !real(n.type)) ? checked(n.value, type) : undefined;
    return value && { ...value, uncertain: true };
  }

  let next = 0;
  function read(min: number, depth: number): Numeric | undefined {
    const t = tokens[next++];
    if (!t || depth >= 64) return undefined;
    let value: Numeric | undefined;
    if (t.text === "(") {
      value = read(1, depth + 1);
      if (tokens[next++]?.text !== ")") return undefined;
    } else if (t.text === "+" || t.text === "-") {
      const n = read(4, depth + 1);
      value = n && checked(t.text === "-" ? -n.value : n.value, n.type);
      if (value) value.uncertain = n?.uncertain;
    } else {
      value = t.kind === "number" ? literal(t.text) : constant(t);
    }
    while (value) {
      const op = tokens[next]?.upper ?? "";
      const p = PRECEDENCE.get(op);
      if (p === undefined || p < min) break;
      next++;
      const right = read(op === "**" ? p : p + 1, depth + 1);
      value = right && fold(op, value, right);
    }
    return value;
  }

  let regionLineEnd = -1;
  for (let i = 0; i < tokens.length; i++) {
    const op = tokens[i]!;
    if (op.start < regionLineEnd) continue;
    if (op.kind === "ident" && (op.upper === "REGION" || op.upper === "END_REGION") && tokens[i - 1]?.text !== ".") {
      const eol = doc.text.indexOf("\n", op.end);
      regionLineEnd = eol < 0 ? block.end : eol;
    }
    if (op.text !== "/") continue;
    const eq = tokens[i + 1];
    next = i + (eq?.text === "=" && eq.start === op.end ? 2 : 1);
    const start = tokens[next]?.start;
    const divisor = read(3, 0); // multiplication and division associate left to right
    const after = tokens[next];
    if (start === undefined || divisor?.value !== 0 || (after && !PRECEDENCE.has(after.upper) && !ENDS.has(after.upper))) continue;
    out.push({ start, end: tokens[next - 1]!.end, severity: divisor.uncertain || real(divisor.type) ? "warning" : "error",
      code: "DIVISION_BY_ZERO", message: "Division by zero" });
  }
  return out;
}
