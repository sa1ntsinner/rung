// SPDX-License-Identifier: MIT
import { expect, it, vi } from "vitest";
import type { TextDocument } from "vscode";
import type { RungWorkspace } from "../src/workspace";

vi.mock("../src/settings", () => ({ readSettings: () => ({ codeLens: true }) }));
vi.mock("vscode", () => ({
  EventEmitter: class { event = () => ({ dispose() {} }); fire() {} dispose() {} },
  languages: { registerCodeLensProvider: () => ({ dispose() {} }) },
  workspace: { onDidChangeConfiguration: () => ({ dispose() {} }) },
  Range: class {},
  Position: class {},
  CodeLens: class { constructor(_range: unknown, readonly command: { title: string }) {} },
}));

import { BlockCodeLens } from "../src/codelens";

it("offers Create test for a plain workspace block and keeps TIA actions off it", () => {
  const ws = { hasConfig: false, rel: () => "Motor.scl", onDidChange: () => ({ dispose() {} }) } as unknown as RungWorkspace;
  const lens = new BlockCodeLens(ws);
  lens.useTests({ hasTests: () => false, onDidChangeBlocks: () => ({ dispose() {} }) });
  const doc = { uri: { fsPath: "/exports/Motor.scl" }, getText: () => 'FUNCTION_BLOCK "Motor"\nBEGIN\nEND_FUNCTION_BLOCK' } as TextDocument;
  expect(lens.provideCodeLenses(doc).map(l => l.command?.title)).toEqual(["Declarations", "Create test"]);
  lens.dispose();
});
