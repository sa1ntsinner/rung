// SPDX-License-Identifier: MIT
// The clipboard the extension writes (Report a Problem, Why? as Markdown). Under its e2e suites (RUNG_E2E_SUITE,
// set by test-e2e/runTest.ts) the text stays in memory: a test run never touches the person's own clipboard.
import * as vscode from "vscode";

let held = "";
const inTest = () => !!process.env.RUNG_E2E_SUITE;

export const clipboard = {
  writeText: async (text: string): Promise<void> => {
    if (inTest()) held = text;
    else await vscode.env.clipboard.writeText(text);
  },
  readText: async (): Promise<string> => (inTest() ? held : vscode.env.clipboard.readText()),
};
