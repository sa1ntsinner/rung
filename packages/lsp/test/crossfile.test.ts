// SPDX-License-Identifier: BUSL-1.1
// Diagnostics of other files follow an edit (found by the workflow monkey): a file's problems can come from
// another file (a call that misses a new input, an instance DB renamed away), and the Problems view lists closed
// files too. Without rung watch the server polls .rung/diagnostics.json; an unchanged poll publishes nothing.
import { describe, it, expect } from "vitest";
import { mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Editor, cliLint } from "./workflows/lsp-harness.js";

const FC = 'FUNCTION "Calc" : Int\nVERSION : 0.1\n   VAR_INPUT\n      x : Int;\n   END_VAR\n\nBEGIN\n\t#Calc := #x;\nEND_FUNCTION\n';
const FB = 'FUNCTION_BLOCK "Pump"\nVERSION : 0.1\n   VAR_INPUT\n      start : Bool;\n   END_VAR\n   VAR\n      v : Int;\n   END_VAR\n\nBEGIN\n\t#v := "Calc"(x := 1);\nEND_FUNCTION_BLOCK\n';
const IDB = 'DATA_BLOCK "Pump_DB"\nVERSION : 0.1\nNON_RETAIN\n"Pump"\n\nBEGIN\n\nEND_DATA_BLOCK\n';
const MAIN = 'ORGANIZATION_BLOCK "Main"\nVERSION : 0.1\n\nBEGIN\n\t"Pump_DB"(start := TRUE);\nEND_ORGANIZATION_BLOCK\n';

function workspace() {
  const root = mkdtempSync(join(tmpdir(), "rung-crossfile-"));
  const blocks = join(root, "plc", "PLC_1", "blocks");
  mkdirSync(blocks, { recursive: true });
  writeFileSync(join(root, "rung.toml"), 'format = 1\n[project]\npath = "C:\\\\x\\\\x.ap20"\ntiaVersion = "V20"\n');
  writeFileSync(join(blocks, "Calc.scl"), FC);
  writeFileSync(join(blocks, "Pump.scl"), FB);
  writeFileSync(join(blocks, "Pump_DB.db"), IDB);
  writeFileSync(join(blocks, "Main.scl"), MAIN);
  return root;
}
const messages = (ed: Editor, rel: string) => (ed.published.get(ed.uri(rel).replace(/^file:\/\/\/([a-z])%3A/, (_, d: string) => `file:///${d.toUpperCase()}:`)) ?? []).map((d) => d.message);

describe("diagnostics of other files follow an edit", () => {
  it("a new input of an FC shows at its call in a closed file (rung watch running)", async () => {
    const root = workspace();
    const ed = await Editor.open(root, { vscodeUris: true });
    try {
      expect(messages(ed, "plc/PLC_1/blocks/Pump.scl")).toEqual([]);
      await ed.openDoc("plc/PLC_1/blocks/Calc.scl");
      await ed.change("plc/PLC_1/blocks/Calc.scl", FC.replace("      x : Int;", "      x : Int;\n      y : Int;"));
      await ed.settle(1200);
      expect(messages(ed, "plc/PLC_1/blocks/Pump.scl").join()).toMatch(/leaves out y/);
      // undo: the call is fine again
      await ed.change("plc/PLC_1/blocks/Calc.scl", FC);
      await ed.settle(1200);
      expect(messages(ed, "plc/PLC_1/blocks/Pump.scl")).toEqual([]);
    } finally {
      await ed.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("a file deleted on disk: its own problems go, its users' appear", async () => {
    const root = workspace();
    writeFileSync(join(root, "plc", "PLC_1", "blocks", "Calc.scl"), FC.replace("#Calc := #x;", "#Calc := #nope;"));
    const ed = await Editor.open(root);
    try {
      expect(messages(ed, "plc/PLC_1/blocks/Calc.scl").join()).toMatch(/#nope/);
      unlinkSync(join(root, "plc", "PLC_1", "blocks", "Calc.scl"));
      unlinkSync(join(root, "plc", "PLC_1", "blocks", "Pump_DB.db"));
      await ed.settle(1500);
      expect(messages(ed, "plc/PLC_1/blocks/Calc.scl")).toEqual([]);
      expect(messages(ed, "plc/PLC_1/blocks/Main.scl").join()).toMatch(/"Pump_DB" is not in the workspace/);
      expect(messages(ed, "plc/PLC_1/blocks/Pump.scl").join()).toMatch(/Calc/);
    } finally {
      await ed.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("closing a buffer with unsaved edits shows the file's own problems again", async () => {
    const root = workspace();
    const ed = await Editor.open(root);
    try {
      await ed.openDoc("plc/PLC_1/blocks/Pump.scl");
      await ed.change("plc/PLC_1/blocks/Pump.scl", FB.replace("#v := ", "#nope := "));
      await ed.settle(800);
      expect(messages(ed, "plc/PLC_1/blocks/Pump.scl").join()).toMatch(/#nope is not declared/);
      await ed.closeDoc("plc/PLC_1/blocks/Pump.scl"); // the edit is thrown away
      await ed.settle(1200);
      expect(messages(ed, "plc/PLC_1/blocks/Pump.scl")).toEqual([]);
    } finally {
      await ed.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("without rung watch, an idle server publishes nothing again", async () => {
    const root = workspace();
    const ed = await Editor.open(root, { watch: false });
    try {
      await ed.settle(800);
      let n = 0;
      ed.client.onNotification("textDocument/publishDiagnostics", () => n++);
      await new Promise((r) => setTimeout(r, 4500));
      expect(n).toBe(0);
      // a new .rung/diagnostics.json is still picked up
      mkdirSync(join(root, ".rung"), { recursive: true });
      writeFileSync(join(root, ".rung", "diagnostics.json"), JSON.stringify({ items: [{ path: "plc/PLC_1/blocks/Pump.scl", severity: "error", code: "COMPILE", message: "compiler says no", line: 2 }] }));
      await new Promise((r) => setTimeout(r, 3000));
      expect(n).toBe(1);
    } finally {
      await ed.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("a block created while the editor runs is listed where rung lint lists it", async () => {
    const root = workspace();
    const blocks = join(root, "plc", "PLC_1", "blocks");
    writeFileSync(join(blocks, "Pump2.scl"), FB.replace('"Pump"', '"Pump2"'));
    const user = 'FUNCTION_BLOCK "User"\nVERSION : 0.1\n   VAR_INPUT\n      start : Bool;\n   END_VAR\n\nBEGIN\n\t"Gone_DB"(start := #start);\nEND_FUNCTION_BLOCK\n';
    writeFileSync(join(blocks, "User.scl"), user);
    const ed = await Editor.open(root);
    try {
      // a third FB with the input, created after the server read the folder (seed 1 of the monkey)
      writeFileSync(join(blocks, "A_First.scl"), FB.replace('"Pump"', '"A_First"'));
      await ed.settle(1500);
      const lint = (await cliLint(root)).get("plc/PLC_1/blocks/User.scl")!.map((d) => d.message);
      expect(lint.join()).toMatch(/"A_First" or "Pump" or "Pump2" or "User"/);
      expect(messages(ed, "plc/PLC_1/blocks/User.scl")).toEqual(lint);
    } finally {
      await ed.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("an FB deleted on disk: its instance DB shows TIA Portal's compile error, as rung lint does", async () => {
    const root = workspace();
    const ed = await Editor.open(root);
    try {
      expect(messages(ed, "plc/PLC_1/blocks/Pump_DB.db")).toEqual([]);
      unlinkSync(join(root, "plc", "PLC_1", "blocks", "Pump.scl"));
      await ed.settle(1500);
      const lint = (await cliLint(root)).get("plc/PLC_1/blocks/Pump_DB.db")!.map((d) => d.message);
      expect(lint).toEqual(['"Pump" is not in this PLC: TIA Portal refuses to compile "Pump_DB" (data type "Pump" no longer exists)']);
      expect(messages(ed, "plc/PLC_1/blocks/Pump_DB.db")).toEqual(lint);
    } finally {
      await ed.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
