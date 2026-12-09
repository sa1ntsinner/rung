// SPDX-License-Identifier: MIT
import { expect, it, vi } from "vitest";

const { info, editor } = vi.hoisted(() => {
const info: string[] = [];
const TEXT = "FUNCTION_BLOCK \"Fx_Motor\"\nBEGIN\n\t#running := #start;\nEND_FUNCTION_BLOCK\n";
// the cursor on an empty line: no word under it, and getText() without a range is the whole file
const editor = {
  selection: { active: { line: 4, character: 0 } },
  document: { uri: { toString: () => "file:///Fx_Motor.scl" }, getWordRangeAtPosition: () => undefined, getText: (r?: unknown) => (r ? "word" : TEXT) },
};
return { info, editor };
});
vi.mock("vscode", () => ({
  window: { activeTextEditor: editor, showInformationMessage: async (m: string) => void info.push(m) },
  workspace: {},
  QuickPickItemKind: { Separator: -1 },
}));
import { pickUsages, whoWrites } from "../src/commands/usages";

it("names no file's whole text when the cursor is on no name", async () => {
  await pickUsages({ request: async () => ({ writes: [], reads: [] }) } as never);
  expect(info).toEqual(["rung finds no use of this in the workspace."]);
  const shown: string[] = [];
  await whoWrites({ show: async (_u: unknown, _p: unknown, word: string) => void shown.push(word) } as never);
  expect(shown).toEqual(["this"]);
});
