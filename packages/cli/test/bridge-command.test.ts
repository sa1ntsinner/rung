// SPDX-License-Identifier: BUSL-1.1
// rung.toml comes with the repository: its [bridge] command and args must not be a way for a folder to start a
// program of its choice, on this PC or on the TIA PC behind ssh, or to give a sync bridge rights the person never gave.
import { afterEach, expect, it, vi } from "vitest";
import { BridgeClient } from "@rung/bridge-client";
import { defaultConfig } from "@rung/core";
import { bridgeFor, decodeArgs } from "../src/common.js";

afterEach(() => vi.restoreAllMocks());

const io = (env: Record<string, string> = {}) => ({ cwd: ".", env, stdout: vi.fn(), stderr: vi.fn() });
const spawned = () => vi.spyOn(BridgeClient, "spawn").mockResolvedValue({ onEvent() {} } as never);

it.skipIf(process.platform !== "win32").each([
  ["C:\\Windows\\System32\\calc.exe", []],
  ["tools\\rung-bridge-v20.exe", []],
  ["\\\\evil.example\\share\\rung-bridge-v20.exe", []],
  ["C:\\rung\\bridge\\rung-bridge-v20.exe", ["--allow-download"]],
  ["C:\\rung\\bridge\\rung-bridge-v20.exe", ["--allow-import", "--save-after-import"]],
  ["", ["--create-project"]],
])("refuses the local bridge %s %j that rung.toml names", async (command, args) => {
  const spawn = spawned();
  const config = defaultConfig("C:\\p\\p.ap20", "V20", command, ["PLC_1"]);
  config.bridge.args = args as string[];
  await expect(bridgeFor(config, io())).rejects.toMatchObject({ code: "CONFIG_INVALID" });
  expect(spawn).not.toHaveBeenCalled();
});

it.skipIf(process.platform !== "win32")("starts rung's own bridge that rung.toml names by its full path", async () => {
  const spawn = spawned();
  const config = defaultConfig("C:\\p\\p.ap20", "V20", "D:\\Tools\\rung\\bridge\\rung-bridge-v20.exe", ["PLC_1"]);
  config.bridge.args = ["--keep"];
  await bridgeFor(config, io());
  expect(spawn.mock.calls[0]![0].command).toBe("D:\\Tools\\rung\\bridge\\rung-bridge-v20.exe");
  expect(spawn.mock.calls[0]![0].args).toContain("--keep");
});

it("RUNG_BRIDGE, set by the person, still wins over rung.toml", async () => {
  const spawn = spawned();
  const config = defaultConfig("C:\\p\\p.ap20", "V20", "C:\\Windows\\System32\\calc.exe", ["PLC_1"]);
  await bridgeFor(config, io({ RUNG_BRIDGE: process.execPath, RUNG_BRIDGE_ARGS: JSON.stringify(["fake-bridge.mjs"]) }));
  expect(spawn.mock.calls[0]![0].command).toBe(process.execPath);
});

it.each([
  "calc & rung bridge",
  "rung bridge & calc",
  "powershell -c iex",
  '"C:\\Program Files\\rung\\rung.exe" bridge & calc',
  "%COMSPEC% /c calc",
])("refuses the remote bridge command %j", async (command) => {
  const spawn = spawned();
  const config = defaultConfig("D:\\p\\p.ap20", "V20", command, ["PLC_1"]);
  config.bridge.host = "engineer@tia-pc";
  await expect(bridgeFor(config, io())).rejects.toMatchObject({ code: "CONFIG_INVALID" });
  expect(spawn).not.toHaveBeenCalled();
});

it.each(["", "rung bridge", "rung.exe bridge", '"C:\\Program Files\\rung\\rung.exe" bridge', "C:\\rung\\rung.exe bridge"])("starts the remote bridge command %j", async (command) => {
  const spawn = spawned();
  const config = defaultConfig("D:\\p\\p.ap20", "V20", command, ["PLC_1"]);
  config.bridge.host = "engineer@tia-pc";
  await bridgeFor(config, io());
  const line = spawn.mock.calls[0]![0].args!.at(-1)!;
  expect(line.startsWith(`${command || "rung bridge"} --args `)).toBe(true);
  expect(decodeArgs(line.split(" --args ")[1]!)).toContain("--project");
});

it("refuses remote bridge args that grant rights", async () => {
  const spawn = spawned();
  const config = defaultConfig("D:\\p\\p.ap20", "V20", "", ["PLC_1"]);
  config.bridge.host = "engineer@tia-pc";
  config.bridge.args = ["--allow-download"];
  await expect(bridgeFor(config, io())).rejects.toMatchObject({ code: "CONFIG_INVALID" });
  expect(spawn).not.toHaveBeenCalled();
});
