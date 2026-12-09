// SPDX-License-Identifier: BUSL-1.1
// The text edits a declaration table makes (rung/declarationEdit): each replaces only its own span, in TIA's export
// style, and carries the old text so a stale apply can be refused. Nothing else in the file changes.
import { ATTR_DEFAULT, EXPOSURE, parseAttributes } from "./attributes.js";
import type { DeclModel, DeclRow, DeclSection } from "./declarations.js";
import { ELEMENTARY_TYPES, KEYWORDS } from "./catalog.js";
import { parseAbsolute } from "./assignments.js";

export type DeclOp =
  | { op: "setStart"; row: string; value: string | null }
  | { op: "setComment"; row: string; value: string | null }
  /** on/off as asked; an attribute TIA knows a default for is removed when the value is that default. default: remove. */
  | { op: "setAttr"; row: string; key: string; state: "on" | "off" | "default" }
  | { op: "setType"; row: string; type: string }
  /** after the row `after` (at its level), at the end of struct `into`, else at the end of `section` */
  | { op: "insertRows"; after?: string; into?: string; section?: string; rows: NewRow[] }
  | { op: "deleteRow"; row: string }
  /** a PLC tag's address in a tag table */
  | { op: "setAddress"; row: string; value: string | null };

export interface NewRow {
  name: string;
  type: string;
  start?: string;
  comment?: string;
  /** a PLC tag's address (a tag table) */
  address?: string;
}

export interface PlannedEdit {
  start: number;
  end: number;
  /** the text the edit replaces, as the plan saw it */
  old: string;
  text: string;
}

export type EditPlan = { ok: true; version: number; edits: PlannedEdit[] } | { ok: false; reason: string };

function find(rows: DeclRow[], id: string): DeclRow | undefined {
  for (const r of rows) {
    if (r.id === id) return r;
    const c = r.children && find(r.children, id);
    if (c) return c;
  }
  return undefined;
}

const lineStart = (text: string, at: number) => text.lastIndexOf("\n", at - 1) + 1;
/** just past the line's EOL (or the text's end) */
const lineEnd = (text: string, at: number) => {
  const n = text.indexOf("\n", at);
  return n < 0 ? text.length : n + 1;
};
const indentOf = (text: string, at: number) => /^[ \t]*/.exec(text.slice(lineStart(text, at)))![0];
const eolOf = (text: string) => (text.includes("\r\n") ? "\r\n" : "\n");
const PLAIN_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** names SCL reserves: TIA refuses them unquoted ("Timer" is the S5 timer type) */
export const RESERVED = new Set(
  [...KEYWORDS, ...ELEMENTARY_TYPES, "TIMER", "COUNTER", "S5TIME", "POINTER", "ANY", "BLOCK_DB", "BLOCK_FB", "BLOCK_FC", "BLOCK_SDB", "DT", "TOD", "LTOD", "DATE_AND_TIME", "STRING", "WSTRING", "VOID", "NULL", "REF_TO", "REF", "DB_ANY", "AT", "VERSION", "TITLE", "NAME", "AUTHOR", "FAMILY"].map((k) =>
    k.toUpperCase(),
  ),
);

function parentOf(model: DeclModel, id: string): { siblings: DeclRow[]; parent?: DeclRow } | undefined {
  const walk = (rows: DeclRow[], parent?: DeclRow): { siblings: DeclRow[]; parent?: DeclRow } | undefined => {
    for (const r of rows) {
      if (r.id === id) return { siblings: rows, ...(parent ? { parent } : {}) };
      const c = r.children && walk(r.children, r);
      if (c) return c;
    }
    return undefined;
  };
  for (const s of model.sections) {
    const f = walk(s.rows);
    // top-level names are unique across the whole interface
    if (f) return f.parent ? f : { siblings: model.sections.flatMap((x) => x.rows) };
  }
  return undefined;
}

/** The section a row (at any depth) is declared in. */
function sectionOf(model: DeclModel, id: string): DeclSection | undefined {
  const top = id.split("/")[0];
  return model.sections.find((s) => s.rows.some((r) => r.id === top));
}

/** What TIA allows for a default value in a section, or why not. */
function startRule(model: DeclModel, section: DeclSection | undefined, start: string | undefined): string | undefined {
  if (!section) return undefined;
  if (model.block?.kind === "TAGS") {
    if (start && section.title === "Tags") return "A PLC tag has no start value; a constant has one (VAR_GLOBAL CONSTANT).";
    if (!start && section.title === "Constants") return "A constant needs a value.";
    return undefined;
  }
  if (start && section.title === "Temp") return "Temporary variables have no default value.";
  if (!start && section.title === "Constant") return "A constant needs a value.";
  if (start && model.block?.kind === "FC" && (section.title === "Input" || section.title === "Output" || section.title === "InOut")) return "A function's parameters have no default value.";
  return undefined;
}

const ARRAY_OF = /^Array\s*\[[^[\]]+\]\s*of\s+/i;
/** a structure, plain or as an array's element */
export const STRUCT_TYPE = /^(Array\s*\[[^[\]]+\]\s*of\s+)?Struct$/i;

/** Why a data type is not one SCL can declare (a name, "UDT", String[n], Array[..] of …), or undefined. */
export function typeError(type: string): string | undefined {
  let t = type.trim();
  while (ARRAY_OF.test(t)) t = t.replace(ARRAY_OF, "");
  if (/^"[^"]+"$/.test(t) || /^[A-Za-z_][A-Za-z0-9_]*(\s*\[[^[\]]+\])?$/.test(t)) return undefined;
  return `"${type.trim()}" is not a data type.`;
}

/** Why a text is no address a PLC tag can have, or undefined. */
function addressError(a: string): string | undefined {
  return parseAbsolute(a) ? undefined : `"${a}" is not an address: %I0.0, %Q1.7, %MW10, %MD20…`;
}

/** A row as TIA exports it (a tag with its address), or why it cannot be written. */
function rowText(r: NewRow, indent: string, address?: string): string | { reason: string } {
  const name = r.name.trim();
  const type = r.type.trim();
  const start = r.start?.trim();
  const comment = r.comment?.trim();
  if (!name) return { reason: "A declaration needs a name." };
  if (!type) return { reason: `"${name}" needs a data type.` };
  if ([name, type, start ?? "", comment ?? ""].some((v) => /[\r\n]/.test(v))) return { reason: "A value cannot span lines." };
  if (name.includes('"')) return { reason: `A name cannot contain '"'.` };
  const typeBad = typeError(type);
  if (typeBad) return { reason: typeBad };
  if (STRUCT_TYPE.test(type)) return { reason: "Add the declaration first, then set its type to Struct." };
  if (start && /;|\/\/|\(\*|\/\*/.test(start.replace(/'(?:[^']|'')*'/g, "''"))) return { reason: `"${start}" is not a start value.` };
  const quoted = PLAIN_NAME.test(name) && !RESERVED.has(name.toUpperCase()) ? name : `"${name}"`;
  if (address !== undefined) {
    const bad = addressError(address);
    if (bad) return { reason: bad };
    return `${indent}${quoted} AT ${parseAbsolute(address)!.address} : ${type};${comment ? `   // ${comment}` : ""}`;
  }
  const instr = instruction(type);
  return `${indent}${quoted}${instr ? ` ${instructionPragma(instr)}` : ""} : ${instr ?? type}${start ? ` := ${start}` : ""};${comment ? `   // ${comment}` : ""}`;
}

/** TIA's full name of an instruction FB type (TON → TON_TIME, CTU → CTU_INT), undefined for any other type. */
export function instruction(type: string): string | undefined {
  const t = type.trim().toUpperCase();
  if (/^(TON|TOF|TP|TONR)$/.test(t)) return `${t}_TIME`;
  if (/^(CTU|CTD|CTUD)$/.test(t)) return `${t}_INT`;
  if (/^(TON|TOF|TP|TONR)_(TIME|LTIME)$/.test(t) || /^(CTU|CTD|CTUD)_(SINT|INT|DINT|LINT|USINT|UINT|UDINT|ULINT)$/.test(t) || /^[RF]_TRIG$/.test(t)) return t;
  return undefined;
}
/** what TIA's export writes on an instruction instance (V20) */
const instructionPragma = (instr: string) => `{InstructionName := '${instr}'; LibVersion := '1.0'}`;
const INSTRUCTION_KEYS = new Set(["INSTRUCTIONNAME", "LIBVERSION"]);
const EXPOSURE_KEYS = new Set(Object.values(EXPOSURE).map((k) => k.toUpperCase()));

/** TIA's order of interface sections, the keyword each is written with, and which blocks have it. */
const SECTION_ORDER = ["Input", "Output", "InOut", "Static", "Temp", "Constant"];
const SECTION_KEYWORD: Record<string, string> = { Input: "VAR_INPUT", Output: "VAR_OUTPUT", InOut: "VAR_IN_OUT", Static: "VAR", Temp: "VAR_TEMP", Constant: "VAR CONSTANT" };
const SECTIONS_OF: Record<string, string[]> = { FB: SECTION_ORDER, FC: ["Input", "Output", "InOut", "Temp", "Constant"], OB: ["Input", "Temp", "Constant"] };

/** A section the block does not have yet, with its first declarations (TIA drops an empty one), where TIA puts it. */
function planNewSection(text: string, model: DeclModel, title: string, rows: NewRow[]): EditPlan {
  const kind = model.block?.kind ?? "";
  if (!SECTIONS_OF[kind]?.includes(title)) return { ok: false, reason: `${kind || "This block"} has no ${title} section.` };
  if (model.sections.some((s) => s.title === title)) return { ok: false, reason: `The block has a ${title} section already.` };
  if (!rows.length) return { ok: false, reason: "A new section comes with a declaration." };
  const eol = eolOf(text);
  const order = SECTION_ORDER.indexOf(title);
  const after = model.sections.find((s) => SECTION_ORDER.indexOf(s.title) > order);
  const before = [...model.sections].reverse().find((s) => SECTION_ORDER.indexOf(s.title) < order);
  let at: number;
  if (after) at = lineStart(text, after.range.start);
  else if (before) {
    // TIA leaves a blank line after each section: the new one goes after it
    at = lineEnd(text, before.range.end - 1);
    if (/^[ \t]*\r?\n/.test(text.slice(at))) at = lineEnd(text, at);
  } else {
    // no sections yet: after the block's VERSION line (or its header and attributes)
    const block = model.block!.range;
    // comments blanked out (same offsets): a VERSION or BEGIN in a comment is no place for a section
    const head = text.slice(block.start, block.end).replace(/\(\*[\s\S]*?\*\)|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|'(?:[^']|'')*'/g, (m) => m.replace(/[^\r\n]/g, " "));
    const version = /^[ \t]*VERSION\s*:.*$/m.exec(head);
    const begin = /^[ \t]*BEGIN\b/m.exec(head);
    at = version ? lineEnd(text, block.start + version.index) : begin ? block.start + begin.index : lineEnd(text, block.start);
  }
  const lines: string[] = [];
  const taken = new Set(model.sections.flatMap((s) => s.rows).map((r) => r.name.toLowerCase()));
  for (const r of rows) {
    const rule = startRule(model, { title } as DeclSection, r.start?.trim());
    if (rule) return { ok: false, reason: rule };
    const t = rowText(r, "      ");
    if (typeof t !== "string") return { ok: false, reason: t.reason };
    const key = r.name.trim().toLowerCase();
    if (taken.has(key)) return { ok: false, reason: `The block already has "${r.name.trim()}".` };
    taken.add(key);
    lines.push(t);
  }
  // as TIA exports it: a blank line after each section
  const body = [`   ${SECTION_KEYWORD[title]} `, ...lines, "   END_VAR", ""].map((l) => l + eol).join("");
  return { ok: true, version: model.version, edits: [{ start: at, end: at, old: "", text: body }] };
}

function planRows(text: string, model: DeclModel, op: Extract<DeclOp, { op: "insertRows" }>): EditPlan {
  if (op.section?.startsWith("new:")) return planNewSection(text, model, op.section.slice(4), op.rows);
  let at: number;
  let indent: string;
  let siblings: DeclRow[];
  if (op.after) {
    const p = parentOf(model, op.after);
    const row = p && p.siblings.find((r) => r.id === op.after);
    if (!p || !row) return { ok: false, reason: `No declaration ${op.after}` };
    siblings = p.siblings;
    // below the row's own line(s), its trailing comment included
    at = lineEnd(text, Math.max(row.ranges.whole.end, row.ranges.comment?.end ?? 0) - 1);
    indent = indentOf(text, row.ranges.whole.start);
  } else if (op.into) {
    const p = parentOf(model, op.into);
    const row = p && p.siblings.find((r) => r.id === op.into);
    if (!row || row.kind !== "struct") return { ok: false, reason: `No structure ${op.into}` };
    siblings = row.children ?? [];
    const close = text.slice(row.ranges.type.end, row.ranges.whole.end).search(/END_STRUCT\s*;?\s*$/i);
    if (close < 0) return { ok: false, reason: "The structure has no END_STRUCT yet" };
    at = lineStart(text, row.ranges.type.end + close);
    const first = row.children?.[0];
    indent = first ? indentOf(text, first.ranges.whole.start) : indentOf(text, row.ranges.whole.start) + "   ";
  } else {
    const s = model.sections.find((x) => x.id === op.section);
    if (!s) return { ok: false, reason: `No section ${op.section}` };
    siblings = model.sections.flatMap((x) => x.rows);
    at = lineStart(text, s.body.end);
    // END_VAR on the header's line ("VAR END_VAR"): open a line
    const last = s.rows[s.rows.length - 1];
    indent = last ? indentOf(text, last.ranges.whole.start) : indentOf(text, s.range.start) + "   ";
    if (at <= s.body.start) return { ok: false, reason: "Put END_VAR on a line of its own first" };
  }
  if (!op.rows.length) return { ok: true, version: model.version, edits: [] };
  const taken = new Set(siblings.map((r) => r.name.toLowerCase()));
  const section = op.after ? sectionOf(model, op.after) : op.into ? sectionOf(model, op.into) : model.sections.find((x) => x.id === op.section);
  const lines: string[] = [];
  // a new tag gets the next free bit memory; more than one needs its own addresses
  const tags = model.block?.kind === "TAGS" && section?.title === "Tags";
  if (tags && op.rows.filter((r) => !r.address).length > 1) return { ok: false, reason: "Paste tags with their addresses, or add them one at a time (each gets the next free bit memory)." };
  for (const r of op.rows) {
    const rule = startRule(model, section, r.start?.trim());
    if (rule) return { ok: false, reason: rule };
    const address = tags ? (r.address ?? model.nextAddress) : undefined;
    if (tags && !address) return { ok: false, reason: "No free bit memory is known for a new tag: give it an address." };
    const t = rowText(r, indent, address);
    if (typeof t !== "string") return { ok: false, reason: t.reason };
    const key = r.name.trim().toLowerCase();
    if (taken.has(key)) return { ok: false, reason: `The block already has "${r.name.trim()}".` };
    taken.add(key);
    lines.push(t);
  }
  const eol = eolOf(text);
  // the last line of the file may have no EOL
  const lead = at === text.length && at > 0 && text[at - 1] !== "\n" ? eol : "";
  return { ok: true, version: model.version, edits: [{ start: at, end: at, old: "", text: lead + lines.map((l) => l + eol).join("") }] };
}

export function planDeclarationEdit(text: string, model: DeclModel, op: DeclOp): EditPlan {
  if (!model.editable) return { ok: false, reason: model.reason ?? "Read only" };
  if (op.op === "insertRows") return planRows(text, model, op);
  const row = model.sections.map((s) => find(s.rows, op.row)).find(Boolean);
  if (!row) return { ok: false, reason: `No declaration ${op.row}` };
  const none: EditPlan = { ok: true, version: model.version, edits: [] };
  const edit = (start: number, end: number, t: string): EditPlan => ({ ok: true, version: model.version, edits: [{ start, end, old: text.slice(start, end), text: t }] });

  if (op.op === "setType") {
    if (row.kind === "struct") return { ok: false, reason: "A structure's members are edited one by one" };
    const bad = !op.type.trim() ? "A declaration needs a data type." : typeError(op.type);
    if (bad) return { ok: false, reason: bad };
    // a new structure: TIA compiles no empty one, so it opens with one member (as Add names one)
    if (STRUCT_TYPE.test(op.type.trim())) {
      if (row.children?.length) return { ok: false, reason: "This declaration already has members." };
      const tail = Math.max(row.ranges.whole.end, row.ranges.comment?.end ?? 0);
      if (text.slice(tail, lineEnd(text, tail)).trim()) return { ok: false, reason: "Another declaration follows on this line; put it on a line of its own first" };
      const eol = eolOf(text);
      const indent = indentOf(text, row.ranges.whole.start);
      const at = lineEnd(text, tail - 1);
      const lead = at === text.length && text[at - 1] !== "\n" ? eol : "";
      return {
        ok: true,
        version: model.version,
        edits: [
          // the type and what followed it (a start value): a structure has none of its own
          { start: row.ranges.type.start, end: row.ranges.whole.end, old: text.slice(row.ranges.type.start, row.ranges.whole.end), text: op.type.trim().replace(/struct$/i, "Struct") },
          { start: at, end: at, old: "", text: `${lead}${indent}   Tag_1 : Bool;${eol}${indent}END_STRUCT;${eol}` },
        ],
      };
    }
    const instr = instruction(op.type);
    const v = instr ?? op.type.trim();
    const edits: PlannedEdit[] = [];
    const put = (start: number, end: number, t: string) => {
      if (text.slice(start, end) !== t) edits.push({ start, end, old: text.slice(start, end), text: t });
    };
    // an instruction instance carries its InstructionName; any other type does not
    const a = row.ranges.attrs;
    const others = a ? parseAttributes(text, a).entries.filter((e) => !INSTRUCTION_KEYS.has(e.key.toUpperCase())).map((e) => text.slice(e.entry.start, e.entry.end)) : [];
    const pragma = instr ? `${instructionPragma(instr).slice(0, -1)}${others.map((o) => `; ${o}`).join("")}}` : others.length ? `{ ${others.join("; ")}}` : "";
    if (a) {
      const s = text[a.start - 1] === " " ? a.start - 1 : a.start;
      put(s, a.end, pragma ? ` ${pragma}` : "");
    } else if (pragma) put(row.ranges.name.end, row.ranges.name.end, ` ${pragma}`);
    put(row.ranges.type.start, row.ranges.type.end, v);
    return { ok: true, version: model.version, edits };
  }

  if (op.op === "setAddress") {
    if (model.block?.kind !== "TAGS" || sectionOf(model, row.id)?.title !== "Tags") return { ok: false, reason: "Only a PLC tag has an address." };
    const v = op.value?.trim();
    if (!v) return { ok: false, reason: "A PLC tag needs an address." };
    const bad = addressError(v);
    if (bad) return { ok: false, reason: bad };
    const a = parseAbsolute(v)!.address;
    if (row.ranges.address) return text.slice(row.ranges.address.start, row.ranges.address.end) === a ? none : edit(row.ranges.address.start, row.ranges.address.end, a);
    const at = row.ranges.attrs?.end ?? row.ranges.name.end;
    return edit(at, at, ` AT ${a}`);
  }

  if (op.op === "deleteRow") {
    const { start, end } = row.ranges.whole;
    const tail = Math.max(end, row.ranges.comment?.end ?? 0);
    const from = lineStart(text, start);
    const to = lineEnd(text, tail - 1);
    const before = text.slice(from, start);
    const after = text.slice(tail, to).trim();
    // the declaration has its lines to itself: they go whole
    if (!before.trim() && !after) return edit(from, to, "");
    // it shares a line with another declaration: only its own text goes
    if (after) {
      let e = tail;
      while (text[e] === " " || text[e] === "\t") e++;
      return edit(start, e, "");
    }
    // last on a shared line: from the spaces before it to the line's end, the EOL stays
    let s = start;
    while (s > from && (text[s - 1] === " " || text[s - 1] === "\t")) s--;
    const eolLen = /\r?\n$/.exec(text.slice(tail, to))?.[0].length ?? 0;
    return edit(s, to - eolLen, "");
  }

  if (op.op === "setStart") {
    if (row.kind === "struct") return { ok: false, reason: "Structs have no start value; set it on a member" };
    const v = op.value?.trim();
    const rule = startRule(model, sectionOf(model, row.id), v);
    if (rule) return { ok: false, reason: rule };
    if (v) {
      const bad = rowText({ name: row.name, type: "Int", start: v }, "");
      if (typeof bad !== "string") return { ok: false, reason: bad.reason };
    }
    if (row.ranges.start) {
      if (v) return edit(row.ranges.start.start, row.ranges.start.end, v);
      // " := value" goes, back to the end of the type
      return edit(row.ranges.type.end, row.ranges.start.end, "");
    }
    if (!v) return none;
    if (text[row.ranges.whole.end - 1] !== ";") return { ok: false, reason: "The declaration has no ';' yet" };
    return edit(row.ranges.type.end, row.ranges.type.end, ` := ${v}`);
  }

  if (op.op === "setComment") {
    const v = op.value?.trim();
    if (v && /[\r\n]/.test(v)) return { ok: false, reason: "A comment is one line." };
    if (row.ranges.comment) {
      // the comment keeps its kind: a block comment may have code after it on the line
      const old = text.slice(row.ranges.comment.start, row.ranges.comment.end);
      const block = old.startsWith("(*") ? ["(* ", " *)"] : old.startsWith("/*") ? ["/* ", " */"] : undefined;
      if (v && block && v.includes(block[1]!.trim())) return { ok: false, reason: `A comment in ${block[0]!.trim()} ${block[1]!.trim()} cannot contain "${block[1]!.trim()}".` };
      if (v) return edit(row.ranges.comment.start, row.ranges.comment.end, block ? `${block[0]}${v}${block[1]}` : `// ${v}`);
      let s = row.ranges.comment.start;
      while (s > 0 && (text[s - 1] === " " || text[s - 1] === "\t")) s--;
      return edit(s, row.ranges.comment.end, "");
    }
    if (!v) return none;
    // a // comment would hide what else stands on the line (a second declaration)
    const eol = text.indexOf("\n", row.ranges.whole.end);
    if (text.slice(row.ranges.whole.end, eol < 0 ? text.length : eol).trim()) return { ok: false, reason: "Another declaration follows on this line; put it on a line of its own first" };
    // TIA's export puts three spaces before a declaration's comment
    return edit(row.ranges.whole.end, row.ranges.whole.end, `   // ${v}`);
  }

  // setAttr: written as TIA writes it, an entry only for a value other than TIA's default
  if (!PLAIN_NAME.test(op.key)) return { ok: false, reason: `"${op.key}" is not an attribute name.` };
  if (!row.hmi && EXPOSURE_KEYS.has(op.key.toUpperCase())) return { ok: false, reason: "Temporaries and constants have no HMI/OPC UA attributes." };
  const def = ATTR_DEFAULT[op.key.toUpperCase()];
  const remove = op.state === "default" || (def !== undefined && (op.state === "on") === def);
  const value = op.state === "on" ? "'True'" : "'False'";
  const a = row.ranges.attrs;
  if (!a) {
    if (remove) return none;
    return edit(row.ranges.name.end, row.ranges.name.end, ` { ${op.key} := ${value}}`);
  }
  const list = parseAttributes(text, a);
  const entry = list.entries.find((e) => e.key.toUpperCase() === op.key.toUpperCase());
  if (entry) {
    if (!remove) return entry.raw === value ? none : edit(entry.value_.start, entry.value_.end, value);
    if (list.entries.length === 1) {
      // the whole pragma and the space before it
      const s = text[a.start - 1] === " " ? a.start - 1 : a.start;
      return edit(s, a.end, "");
    }
    const idx = list.entries.indexOf(entry);
    if (idx < list.entries.length - 1) return edit(entry.entry.start, list.entries[idx + 1]!.entry.start, "");
    return edit(list.entries[idx - 1]!.entry.end, entry.entry.end, "");
  }
  if (remove) return none;
  const last = list.entries[list.entries.length - 1];
  const at = last ? last.entry.end : a.start + 1;
  return edit(at, at, last ? `; ${op.key} := ${value}` : ` ${op.key} := ${value}`);
}
