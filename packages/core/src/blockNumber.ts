// SPDX-License-Identifier: BUSL-1.1
// The block number a file declares. TIA Portal takes a declared number another block of the same kind already has,
// without a word (seen live on V20, SD and SimaticML), and a source naming its block absolutely (FUNCTION FC 10)
// replaces whatever block has that number. The bridge refuses both (BlockNumbers.cs); sync and the editor say it first.

/** FC, FB, OB, or DB: every kind of data block shares one range of numbers. */
export type BlockNumberKind = "FC" | "FB" | "OB" | "DB";

export interface DeclaredNumber {
  kind: BlockNumberKind;
  number: number;
  /** how the file declares it, as the person would look for it */
  as: string;
}

const SD_HEADER = /^\s*\{([^{}]*)\}\s*(FUNCTION_BLOCK|FUNCTION|ORGANIZATION_BLOCK|DATA_BLOCK)\b/i;
// As in BlockNumbers.cs, comments can separate the tokens or contain a previous declaration.
const SOURCE_COMMENT = /\/\/[^\r\n]*|\(\*[\s\S]*?(?:\*\)|$)|\(\/\*[\s\S]*?(?:\*\/\)|$)/g;
const SOURCE_HEADER = /^\s*(?:FUNCTION_BLOCK|FUNCTION|ORGANIZATION_BLOCK|DATA_BLOCK)\s+(FB|FC|OB|DB)\s*(\d+)\b/im;
const KEYWORD: Record<string, BlockNumberKind> = { FUNCTION: "FC", FUNCTION_BLOCK: "FB", ORGANIZATION_BLOCK: "OB", DATA_BLOCK: "DB" };

/** The kind of a block as the bridge lists it (blockType FC, FB, OB, GlobalDB, InstanceDB, ArrayDB). */
export function blockNumberKind(blockType: string | undefined): BlockNumberKind | undefined {
  if (!blockType) return undefined;
  if (/DB$/.test(blockType)) return "DB";
  return blockType === "FC" || blockType === "FB" || blockType === "OB" ? blockType : undefined;
}

/** What number a block file of this form declares, if any (SD's S7_BlockNumber, SimaticML's Number, FUNCTION FC 10). */
export function declaredBlockNumber(form: string, text: string): DeclaredNumber | undefined {
  if (form === "s7dcl") {
    const header = SD_HEADER.exec(text);
    const n = header && /\bS7_BlockNumber\s*:=\s*"\s*\+?(\d+)\s*"/i.exec(header[1]!);
    return n ? { kind: KEYWORD[header[2]!.toUpperCase()]!, number: Number(n[1]), as: `S7_BlockNumber := "${n[1]}"` } : undefined;
  }
  if (form === "xml") {
    // the block's own attributes, not those of its interface members
    const block = /<SW\.Blocks\.(\w+)\b[^>]*>\s*<AttributeList>([\s\S]*?)<\/AttributeList>/.exec(text.replace(/<Interface>[\s\S]*?<\/Interface>/, ""));
    const kind = block && blockNumberKind(block[1]);
    const n = block && /<Number>\s*\+?(\d+)\s*<\/Number>/.exec(block[2]!);
    return kind && n ? { kind, number: Number(n[1]), as: `<Number>${n[1]}</Number>` } : undefined;
  }
  if (form === "scl" || form === "awl" || form === "db") {
    const m = SOURCE_HEADER.exec(text.replace(SOURCE_COMMENT, " "));
    return m ? { kind: m[1]!.toUpperCase() as BlockNumberKind, number: Number(m[2]), as: `${m[1]!.toUpperCase()} ${m[2]}` } : undefined;
  }
  return undefined;
}
