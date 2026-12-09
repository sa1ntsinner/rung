// SPDX-License-Identifier: MIT
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

const shown: string[] = [];
const info: string[] = [];
vi.mock("vscode", () => {
  const uri = (fsPath: string) => ({ fsPath, toString: () => fsPath });
  return {
    EventEmitter: class {
      event = () => ({ dispose() {} });
      fire() {}
      dispose() {}
    },
    Uri: { file: uri, joinPath: (u: { fsPath: string }, ...p: string[]) => uri(join(u.fsPath, ...p)), from: () => uri("preview") },
    window: {
      createTreeView: () => ({ visible: false, onDidChangeVisibility: () => ({ dispose() {} }), dispose() {} }),
      showTextDocument: async (u: { fsPath: string }) => void shown.push(u.fsPath),
      showInformationMessage: async (m: string) => void info.push(m),
    },
    workspace: { registerTextDocumentContentProvider: () => ({ dispose() {} }) },
    commands: { executeCommand: async () => undefined },
  };
});
import { ChangesView } from "../src/views/changesView";

it("a file deleted here, waiting, says what to do instead of opening a file that is gone", async () => {
  const root = mkdtempSync(join(tmpdir(), "rung-changes-"));
  const view = new ChangesView({ root, hasConfig: true } as never, {} as never, { onEvent: () => ({ dispose() {} }) } as never);
  const detail = "deleted here: rung confirm-delete plc/PLC_1/blocks/Fx_Pump.scl deletes it in TIA Portal, or restore the file";
  await view.open({ address: "plc:PLC_1/blocks/Fx_Pump", path: "plc/PLC_1/blocks/Fx_Pump.scl", action: "pending-delete", detail });
  expect(shown).toEqual([]);
  expect(info).toEqual(["Deleted here: rung confirm-delete plc/PLC_1/blocks/Fx_Pump.scl deletes it in TIA Portal, or restore the file"]);
  view.dispose();
});
