// SPDX-License-Identifier: BUSL-1.1
import { parse } from "smol-toml";

/** Locate a setting in TOML already accepted by smol-toml. Missing settings point to their enclosing table. */
export function tomlLine(text: string, setting: readonly string[]): number {
  const tokens = text.matchAll(/"""(?:\\[\s\S]|"(?!"")|[^"\\])*"{3,5}|'''(?:'(?!'')|[^'])*'{3,5}|"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'|#[^\r\n]*|\n|[A-Za-z0-9_-]+|[^\s]/g);
  let token = tokens.next().value;
  const take = () => {
    const current = token;
    token = tokens.next().value;
    return current!;
  };
  const peek = () => token?.[0];
  const trivia = (part: string) => part === "\n" || part.startsWith("#");
  const readKey = (parent: readonly string[]) => {
    const key = [...parent];
    do {
      const part = take()[0];
      key.push(part.startsWith('"') || part.startsWith("'") ? Object.keys(parse(`${part} = 0`))[0]! : part);
      if (peek() !== ".") break;
      take();
    } while (token);
    return key;
  };

  let offset = 0;
  let best = 0;
  function remember(key: string[], at: number) {
    let shared = 0;
    while (shared < setting.length && key[shared] === setting[shared]) shared++;
    // Prefer a table/assignment itself over any of its children or siblings.
    const score = shared * 2 + Number(shared === key.length);
    if (shared && score > best) { best = score; offset = at; }
  }

  function assignment(table: string[]) {
    const at = token!.index;
    const key = readKey(table);
    remember(key, at);
    take(); // =
    if (peek() === "{") {
      take();
      while (token && peek() !== "}") {
        if (trivia(peek()!) || peek() === ",") take();
        else assignment(key);
      }
      if (token) take();
    } else if (peek() === "[") {
      // Validation of an array points to the setting that owns the array.
      let depth = 0;
      do {
        const part = take()[0];
        if (part === "[") depth++;
        if (part === "]") depth--;
      } while (depth && token);
    } else {
      while (token && peek() !== "\n" && peek() !== "," && peek() !== "}" && !peek()!.startsWith("#")) take();
    }
  }

  let table: string[] = [];
  while (token) {
    const part = peek()!;
    if (trivia(part)) take();
    else if (part === "[") {
      const at = take().index;
      if (peek() === "[") take();
      table = readKey([]);
      remember(table, at);
      while (peek() === "]") take();
    } else assignment(table);
  }
  return text.slice(0, offset).split("\n").length;
}
