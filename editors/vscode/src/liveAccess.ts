// SPDX-License-Identifier: MIT
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isIPv4 } from "node:net";
import * as vscode from "vscode";
import type { RungWorkspace } from "./workspace";
import type { LivePlc } from "./core/rungToml";
import { plcPasswordKey } from "./core/connect";

// rung simulate takes any password; this one only fills the field
export const SIMULATOR_LOGIN = "simulator";

export interface LiveConnection { device: string; target: LivePlc | { transport: "codesys"; address: string }; key: string; workspace: string; simulator?: string }

function webApiUrl(raw: string | undefined): URL | undefined {
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) return url;
  } catch { /* Invalid URL in rung.toml. */ }
}

function isLoopback(url: URL): boolean {
  return url.hostname === "localhost" || url.hostname === "[::1]" || /^127\.(\d{1,3}\.){2}\d{1,3}$/.test(url.hostname);
}

/** The workspace's running `rung simulate` (its marker in .rung, and its process still there). */
export function runningSimulator(root: string | undefined): string | undefined {
  if (!root) return undefined;
  try {
    const m = JSON.parse(readFileSync(join(root, ".rung", "simulate.json"), "utf8")) as { url?: unknown; pid?: unknown };
    if (typeof m.url !== "string" || typeof m.pid !== "number" || m.pid <= 0) return undefined;
    const url = webApiUrl(m.url);
    if (!url || url.protocol !== "http:" || !isLoopback(url)) return undefined;
    process.kill(m.pid, 0);
    return m.url;
  } catch {
    return undefined;
  }
}
const pendingApprovals = new Map<string, Promise<boolean>>();

async function approveHost(secrets: vscode.SecretStorage, key: string, host: string, password: string): Promise<boolean> {
  const pending = pendingApprovals.get(key);
  if (pending) return pending;
  const approval = (async () => {
    if (await secrets.get(key) === "approved") return true;
    const pick = await vscode.window.showWarningMessage(`Send the ${password} to ${host}?`, { modal: true, detail: "VS Code remembers this approval for this address." }, "Allow");
    if (pick !== "Allow") return false;
    await secrets.store(key, "approved");
    return true;
  })();
  pendingApprovals.set(key, approval);
  try { return await approval; }
  finally { pendingApprovals.delete(key); }
}

export async function plcHostEnv(secrets: vscode.SecretStorage, address: string): Promise<Record<string, string> | undefined> {
  if (!isIPv4(address)) return undefined;
  const hosts = process.env.RUNG_PLC_HOSTS?.split(/[\s,]+/) ?? [];
  if (!hosts.includes(address) && !await approveHost(secrets, `plc-host:${address}`, address, "PLC password")) return undefined;
  return { RUNG_PLC_HOSTS: [...hosts, address].join(" "), RUNG_PLC_PASSWORD_ADDRESS: address };
}

export class LiveAccess {
  constructor(private readonly ws: RungWorkspace, private readonly secrets: vscode.SecretStorage) {}
  get scope(): string { return JSON.stringify([this.ws.root, this.ws.config?.projectPath, this.ws.config?.bridgeHost, this.ws.config?.live, this.ws.devices()]); }
  async select(device?: string): Promise<LiveConnection | undefined> {
    await this.ws.reload();
    const scope = this.scope;
    const config = this.ws.config;
    const devices = [...new Set([...this.ws.devices(), ...Object.keys(config?.live?.plc ?? {})])];
    const selected = device ?? (devices.length === 1 ? devices[0] : await vscode.window.showQuickPick(devices, { title: "Monitor which PLC?" }));
    if (!selected || scope !== this.scope) return undefined;
    // no PLC named in rung.toml: the workspace's own rung simulate, while it runs
    const simulator = config?.live?.webapi || Object.keys(config?.live?.plc ?? {}).length ? undefined : runningSimulator(this.ws.root);
    const legacy = config?.live?.webapi ?? (simulator ? { url: simulator, user: "any" } : undefined);
    const legacyUrl = webApiUrl(legacy?.url);
    const target = config?.tiaVersion === "CODESYS" ? { transport: "codesys" as const, address: selected }
      : config?.live?.plc[selected] ?? (legacy && legacyUrl && devices.length === 1 ? { transport: "webapi" as const, address: legacyUrl.hostname, webapi: legacy } : undefined);
    if (!target) { void vscode.window.showWarningMessage(`Add [live.plc.${selected}] to rung.toml to read live values, or start rung: Simulate PLC.`); return undefined; }
    const key = `${plcPasswordKey(this.ws.root, config?.projectPath, config?.bridgeHost, selected)}|live|${JSON.stringify([this.ws.root, target])}`;
    return { device: selected, target, key, workspace: scope, ...(simulator ? { simulator } : {}) };
  }

  private async approveWebApi(url: URL): Promise<boolean> {
    const entries = process.env.RUNG_WEBAPI_HOSTS?.toLowerCase().split(/[\s,]+/) ?? [];
    if (isLoopback(url) || entries.includes(url.origin) || (url.protocol === "https:" && entries.includes(url.host))) return true;
    return approveHost(this.secrets, `webapi-host:${url.origin}`, url.origin, "Web API password");
  }

  async environment(connection: LiveConnection, ask = false, output = ""): Promise<Record<string, string> | undefined> {
    const { target, key } = connection;
    if (target.transport === "codesys") return {};
    const webApiEnv: Record<string, string> = {};
    if (target.transport === "webapi") {
      const url = webApiUrl(target.webapi?.url);
      if (!url) { void vscode.window.showWarningMessage("Set a valid Web API URL in rung.toml."); return undefined; }
      if (url.protocol === "http:" && !isLoopback(url) && process.env.RUNG_WEBAPI_ALLOW_HTTP !== "1") {
        void vscode.window.showWarningMessage(`${url.origin} uses HTTP. Use HTTPS or set RUNG_WEBAPI_ALLOW_HTTP=1 to send the password unencrypted.`);
        return undefined;
      }
      if (!(await this.approveWebApi(url)) || connection.workspace !== this.scope) return undefined;
      // The CLI re-reads rung.toml, so bind these credentials to the approved origin for this invocation.
      webApiEnv.RUNG_WEBAPI_HOSTS = url.origin;
      webApiEnv.RUNG_WEBAPI_PASSWORD_ORIGIN = url.origin;
      if (connection.simulator) return { ...webApiEnv, RUNG_WEBAPI_PASSWORD: SIMULATOR_LOGIN };
    }
    const variable = target.transport === "s7commplus" ? "RUNG_PLC_PASSWORD" : "RUNG_WEBAPI_PASSWORD";
    let user = target.transport === "s7commplus" ? process.env.RUNG_PLC_USER ?? target.user ?? await this.secrets.get(`${key}|user`) : undefined;
    const password = ask ? undefined : process.env[variable] ?? await this.secrets.get(key);
    if (password !== undefined || ask && target.transport === "s7commplus") {
      const approval = target.transport === "s7commplus" ? await plcHostEnv(this.secrets, target.address) : webApiEnv;
      if (!approval || connection.workspace !== this.scope) return undefined;
      Object.assign(webApiEnv, approval);
    }
    if (password !== undefined) return connection.workspace === this.scope ? { ...webApiEnv, [variable]: password, ...(user ? { RUNG_PLC_USER: user } : {}) } : undefined;
    if (!ask && target.transport === "s7commplus") return user ? { RUNG_PLC_USER: user } : {};
    if (ask && target.transport === "s7commplus" && !target.user && /a user and a password|AUTHENTICATION_REQUIRED/.test(output)) {
      user = await vscode.window.showInputBox({ title: `User of ${connection.device}`, value: user ?? "", ignoreFocusOut: true });
      if (user === undefined || connection.workspace !== this.scope) return undefined;
    }
    const typed = await vscode.window.showInputBox({ title: `Password of ${connection.device}`, prompt: `${target.address}${user ? ` · ${user}` : ""}. Kept in VS Code's secret storage, never in files.`, password: true, ignoreFocusOut: true });
    if (typed === undefined || connection.workspace !== this.scope) return undefined;
    await this.secrets.store(key, typed);
    if (user) await this.secrets.store(`${key}|user`, user);
    return { ...webApiEnv, [variable]: typed, ...(user ? { RUNG_PLC_USER: user } : {}) };
  }
}
