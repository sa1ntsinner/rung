// SPDX-License-Identifier: BUSL-1.1
import { isUtf8 } from "node:buffer";
import { readFile } from "node:fs/promises";

// Windows-1252 differs from Latin-1 only between 0x80 and 0x9f.
const c1 = "€\x81‚ƒ„…†‡ˆ‰Š‹Œ\x8dŽ\x8f\x90‘’“”•–—˜™š›œ\x9džŸ";

export function decodeSclSource(bytes: Buffer): { text: string; encode: (text: string) => Buffer } {
  if (isUtf8(bytes)) return { text: bytes.toString("utf8"), encode: text => Buffer.from(text, "utf8") };
  // shortcut: the ANSI fallback uses Western European Windows-1252, add explicit encoding selection if other code pages are needed.
  return {
    text: bytes.toString("latin1").replace(/[\x80-\x9f]/g, c => c1[c.charCodeAt(0) - 0x80]!),
    encode: text => Buffer.from(text.replace(/[^\x00-\xff]/g, c => {
      const byte = c1.indexOf(c);
      if (byte < 0) throw new Error("Cannot write this character in Windows-1252");
      return String.fromCharCode(0x80 + byte);
    }), "latin1"),
  };
}

export async function readSourceText(path: string): Promise<string> {
  return /\.(scl|db|udt|awl)$/i.test(path) ? decodeSclSource(await readFile(path)).text : readFile(path, "utf8");
}
