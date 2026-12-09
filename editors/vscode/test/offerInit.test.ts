// SPDX-License-Identifier: MIT
// A command that needs a rung workspace, run in a folder without rung.toml, offers the way in instead of a dead end.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RungWorkspace } from "../src/workspace";
import type { RungCli } from "../src/runner/cli";
import type { Connector } from "../src/online";

const ui = vi.hoisted(() => ({ showWarningMessage: vi.fn(), executeCommand: vi.fn() }));
vi.mock("vscode", () => ({ window: ui, commands: { executeCommand: ui.executeCommand }, TreeItem: class {}, EventEmitter: class { event = () => {}; fire() {} }, ThemeIcon: class {}, ThemeColor: class {}, TreeItemCollapsibleState: {} }));
vi.mock("../src/runner/cli", () => ({ RungCli: { summary: (s: string) => s.trim() } }));
import { interfacesCommand } from "../src/commands/interfaces";

beforeEach(() => vi.resetAllMocks());

describe("no rung.toml", () => {
  it("offers Open TIA Project… and runs it when picked", async () => {
    ui.showWarningMessage.mockResolvedValue("Open TIA Project…");
    const ws = { root: "/folder", hasConfig: false } as unknown as RungWorkspace;
    await interfacesCommand(ws, {} as RungCli, {} as Connector, undefined);
    await new Promise((r) => setTimeout(r, 0));
    expect(ui.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining("no rung.toml"), "Open TIA Project…");
    expect(ui.executeCommand).toHaveBeenCalledWith("rung.init");
  });
});
