// SPDX-License-Identifier: BUSL-1.1
import { createHash } from "node:crypto";
import { mkdir, stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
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
  const userDir = dirname(agentModesPath(env));
  const approval = join(userDir, "webapi-hosts", createHash("sha256").update(url.origin).digest("hex"));
  if (!isAbsolute(userDir) || await isContained(root, approval)) throw refused;
  if (await stat(approval).then(info => info.isDirectory(), (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false;
    throw error;
  })) return transport;
  if (await prompt(`Send the Web API password to ${url.origin}? Type ${url.origin} to allow: `) !== url.origin) throw refused;
  if (await isContained(root, approval)) throw refused;
  await mkdir(approval, { recursive: true, mode: 0o700 });
  return transport;
}
