// SPDX-License-Identifier: MIT
import { expect, it, vi } from "vitest";

vi.mock("vscode", () => ({
  EventEmitter: class {
    event = () => ({ dispose() {} });
    fire() {}
    dispose() {}
  },
  workspace: { onDidChangeConfiguration: () => ({ dispose() {} }), getConfiguration: () => ({ get: (_k: string, d: unknown) => d }) },
}));
import { OnlineMonitor } from "../src/online";

it("keeps rung's error for a PLC whose state could not be read, not the hint after it", async () => {
  const ws = { hasConfig: true, devices: () => ["PLC_1"], onDidChange: () => ({ dispose() {} }) };
  const output = "rung: BRIDGE_EXITED: rung-bridge exited with code 3: bridge stopped\nhint: rung check shows whether TIA Portal, Openness and the bridge are in place\n";
  const online = new OnlineMonitor(ws as never, { capture: async () => ({ code: 1, output }) } as never);
  await online.refresh("PLC_1");
  expect(online.get("PLC_1").error).toBe("rung: BRIDGE_EXITED: rung-bridge exited with code 3: bridge stopped");
  online.dispose();
});
