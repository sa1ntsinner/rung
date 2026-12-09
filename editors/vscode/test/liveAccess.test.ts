// SPDX-License-Identifier: MIT
import { expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { LiveAccess } from "../src/liveAccess";
import { parseRungToml } from "../src/core/rungToml";
vi.mock("vscode", () => ({ window: { showInputBox: vi.fn(), showWarningMessage: vi.fn(), showQuickPick: vi.fn() } }));

it("keeps an inherited PLC password off an unapproved address", async () => {
  const secrets = { get: async () => undefined, store: vi.fn() };
  const ws = { root: "C:/plant", config: parseRungToml('devices=["A"]\n[live.plc.A]\ntransport="s7commplus"\naddress="192.168.250.10"'), devices: () => ["A"], reload: async () => {} };
  vi.stubEnv("RUNG_PLC_PASSWORD", "fixture");
  vi.stubEnv("RUNG_PLC_HOSTS", "192.168.250.1");
  const confirm = vi.mocked(vscode.window.showWarningMessage).mockReset();
  try {
    const access = new LiveAccess(ws as never, secrets as never);
    const connection = (await access.select())!;
    expect(await access.environment(connection)).toBeUndefined();
    confirm.mockResolvedValueOnce("Allow" as never);
    expect(await access.environment(connection)).toMatchObject({
      RUNG_PLC_PASSWORD: "fixture", RUNG_PLC_PASSWORD_ADDRESS: "192.168.250.10",
    });
    expect(secrets.store).toHaveBeenCalledWith("plc-host:192.168.250.10", "approved");
  } finally { vi.unstubAllEnvs(); confirm.mockReset(); }
});

it("shares credentials between views but isolates PLC, target and workspace changes", async () => {
  const values = new Map<string, string>();
  const secrets = { get: async (key: string) => values.get(key), store: async (key: string, value: string) => { values.set(key, value); }, delete: async (key: string) => { values.delete(key); } };
  const ws = { root: "C:/plant", config: parseRungToml('devices=["A","B"]\n[live.plc.A]\ntransport="s7commplus"\naddress="192.168.250.1"\n[live.plc.B]\ntransport="s7commplus"\naddress="192.168.250.2"'), devices: () => ["A", "B"], reload: vi.fn(async () => {}) };
  const access = new LiveAccess(ws as never, secrets as never);
  const a = (await access.select("A"))!;
  expect(ws.reload).toHaveBeenCalledOnce();
  vi.mocked(vscode.window.showInputBox).mockResolvedValueOnce("alpha");
  vi.mocked(vscode.window.showWarningMessage).mockResolvedValueOnce("Allow" as never);
  expect(await access.environment(a, true)).toMatchObject({ RUNG_PLC_PASSWORD: "alpha" });
  expect(await access.environment((await access.select("A"))!)).toMatchObject({ RUNG_PLC_PASSWORD: "alpha" });
  expect(await access.environment((await access.select("B"))!)).not.toHaveProperty("RUNG_PLC_PASSWORD");
  ws.config.live!.plc.A!.address = "192.168.250.3";
  expect(await access.environment((await access.select("A"))!)).not.toHaveProperty("RUNG_PLC_PASSWORD");
  ws.root = "C:/another";
  expect(await access.environment((await access.select("A"))!)).not.toHaveProperty("RUNG_PLC_PASSWORD");
});

it("asks before using a Web API password and saves approval for that exact origin", async () => {
  const origin = "https://192.0.2.10:8443";
  const values = new Map<string, string>();
  const secrets = { get: vi.fn(async (key: string) => values.get(key)), store: async (key: string, value: string) => { values.set(key, value); } };
  const ws = { root: "C:/plant", config: parseRungToml(`devices=["A"]\n[live.webapi]\nurl="${origin}"\nuser="reader"\ninsecure=true`), devices: () => ["A"], reload: async () => {} };
  vi.stubEnv("RUNG_WEBAPI_PASSWORD", "fixture");
  vi.stubEnv("RUNG_WEBAPI_HOSTS", undefined);
  const confirm = vi.mocked(vscode.window.showWarningMessage).mockReset();
  try {
    const a = new LiveAccess(ws as never, secrets as never);
    const connection = (await a.select())!;
    expect(await a.environment(connection)).toBeUndefined();
    expect(secrets.get).not.toHaveBeenCalledWith(connection.key);
    expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining(origin), expect.objectContaining({ modal: true }), "Allow");
    confirm.mockResolvedValueOnce("Allow" as never);
    const env = { RUNG_WEBAPI_PASSWORD: "fixture", RUNG_WEBAPI_HOSTS: origin, RUNG_WEBAPI_PASSWORD_ORIGIN: origin };
    expect(await a.environment(connection)).toEqual(env);
    const b = new LiveAccess(ws as never, secrets as never);
    expect(await b.environment((await b.select())!)).toEqual(env);
    ws.config.live!.webapi!.url = "https://192.0.2.10:8444";
    expect(await b.environment((await b.select())!)).toBeUndefined();
    expect(confirm).toHaveBeenCalledTimes(3);
  } finally { vi.unstubAllEnvs(); confirm.mockReset(); }
});
