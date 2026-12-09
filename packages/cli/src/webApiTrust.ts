// SPDX-License-Identifier: BUSL-1.1
import { createHash } from "node:crypto";
import { mkdir, stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { isIPv4 } from "node:net";
import { createInterface } from "node:readline/promises";
import { agentModesPath, isContained, WorkspaceError } from "@rung/core";
import { webApiHostAllowed, webApiHostRefusal, webApiTransport } from "@rung/live";
import type { Io } from "./common.js";
import { agentMarker } from "./guard.js";

export function webApiPrompt(io: Io, nonInteractive?: boolean): Io["prompt"] {
  if (nonInteractive || io.env.CI || agentMarker(io.env)) return undefined;
  if (io.prompt) return io.prompt;
  if (!process.stdin.isTTY || !process.stderr.isTTY) return undefined;
  return async (question) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try { return await rl.question(question); }
    finally { rl.close(); }
  };
}

export async function authorizeWebApi(root: string, rawUrl: string, env: Io["env"], readOnly?: boolean, prompt?: Io["prompt"]) {
  const url = new URL(rawUrl);
  if (webApiHostAllowed(url, env)) return webApiTransport(url, env, readOnly);
  const refused = new WorkspaceError("CONFIG_INVALID", webApiHostRefusal(url));
  if (!prompt) throw refused;
  const transport = webApiTransport(url, env, readOnly);
  await rememberHost(root, env, "webapi-hosts", url.origin, "Web API password", refused, prompt);
  return transport;
}

export async function plcPassword(root: string, address: string | undefined, env: Io["env"], prompt?: Io["prompt"], bridgeHost?: string): Promise<string | undefined> {
  const password = env.RUNG_PLC_PASSWORD;
  if (!password) return undefined;
  if (!address || !isIPv4(address)) throw new WorkspaceError("CONFIG_INVALID", "RUNG_PLC_PASSWORD requires an explicit PLC IPv4 address. TIA Portal's project or remembered connection cannot be approved.");
  if (env.RUNG_PLC_PASSWORD_ADDRESS && env.RUNG_PLC_PASSWORD_ADDRESS !== address)
    throw new WorkspaceError("CONFIG_INVALID", "The PLC address changed after the password was selected.");
  const allowed = env.RUNG_PLC_HOSTS?.toLowerCase().split(/[\s,]+/) ?? [];
  if (bridgeHost && !allowed.includes(bridgeHost.toLowerCase()))
    throw new WorkspaceError("CONFIG_INVALID", `Sending RUNG_PLC_PASSWORD through ${bridgeHost} requires that SSH destination in RUNG_PLC_HOSTS.`);
  if (!allowed.includes(address)) {
    const refused = new WorkspaceError("CONFIG_INVALID", `Approve ${address} before sending RUNG_PLC_PASSWORD. In scripts, add the address to RUNG_PLC_HOSTS.`);
    await rememberHost(root, env, "plc-hosts", address, "PLC password", refused, prompt);
  }
  return password;
}

async function rememberHost(root: string, env: Io["env"], folder: string, host: string, secret: string, refused: WorkspaceError, prompt?: Io["prompt"]): Promise<void> {
  if (!prompt) throw refused;
  const userDir = dirname(agentModesPath(env));
  const approval = join(userDir, folder, createHash("sha256").update(host).digest("hex"));
  if (!isAbsolute(userDir) || await isContained(root, approval)) throw refused;
  if (await stat(approval).then(info => info.isDirectory(), (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false;
    throw error;
  })) return;
  if (await prompt(`Send the ${secret} to ${host}? Type ${host} to allow: `) !== host) throw refused;
  if (await isContained(root, approval)) throw refused;
  await mkdir(approval, { recursive: true, mode: 0o700 });
}
