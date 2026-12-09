// SPDX-License-Identifier: BUSL-1.1
// An agent connected to `rung mcp` over stdio: the built CLI (pnpm build first), the process-level fake bridge and a
// mirrored workspace of four blocks. Shared by the scenario and monkey suites.
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { main } from "../../cli/src/main.js";

const cli = fileURLToPath(new URL("../../cli/dist/index.js", import.meta.url));
const fakeScript = fileURLToPath(new URL("../../cli/test/fake-bridge.mjs", import.meta.url));
const PROJECT = "C:\\fx\\Conveyors\\Conveyors.ap20";

const CONVEYOR = `FUNCTION_BLOCK "FB_Conveyor"
VAR_INPUT
  Start : Bool;
  Stop : Bool;
  Speed : Real;
END_VAR
VAR_OUTPUT
  Running : Bool;
  Setpoint : Real;
END_VAR
BEGIN
  IF #Stop THEN
    #Running := FALSE;
  ELSIF #Start AND #Speed <= "Limits".MaxSpeed THEN
    #Running := TRUE;
  END_IF;
  #Setpoint := MIN(IN1 := #Speed, IN2 := "Limits".MaxSpeed);
END_FUNCTION_BLOCK
`;
const LIMITS = `DATA_BLOCK "Limits"
VAR
  MaxSpeed : Real;
END_VAR
BEGIN
END_DATA_BLOCK
`;
const SETUP = `FUNCTION "FC_Setup" : Void
BEGIN
  "Limits".MaxSpeed := 50.0;
END_FUNCTION
`;
const MAIN = `ORGANIZATION_BLOCK "Main"
BEGIN
  "FC_Setup"();
END_ORGANIZATION_BLOCK
`;

/** Environment of a person's terminal: no agent markers, so setup steps a person takes (writes on) are allowed. */
function personEnv(objects: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(CLAUDE|CODEX|CURSOR|GEMINI|OPENCODE|COPILOT|GITHUB_COPILOT|AI_AGENT|CLINE|ROO_CODE|AIDER|WINDSURF|ZED_AGENT|RUNG_AGENT)/i.test(k)) env[k] = v;
  return { ...env, RUNG_BRIDGE: process.execPath, RUNG_BRIDGE_ARGS: JSON.stringify([fakeScript]), FAKE_OBJECTS: objects };
}

export interface Session { base: string; root: string; objects: string; client: Client; close(): Promise<void>; stderr(): string; call(name: string, args?: Record<string, unknown>): Promise<{ isError: boolean; text: string; data: unknown }>; fake(): { objects: { address: string; content: string }[] } }

/** A mirrored workspace and an agent connected to `rung mcp` in it over stdio. */
export async function session(): Promise<Session> {
  const base = mkdtempSync(join(tmpdir(), "rung-mcp-stdio-"));
  const root = join(base, "a", "ws");
  mkdirSync(root, { recursive: true });
  const objects = join(base, "fake-objects.json");
  writeFileSync(objects, JSON.stringify({
    project: { name: "Conveyors", path: PROJECT, tiaVersion: "V20", devices: ["PLC_1"], isLocalSession: false },
    objects: [
      { address: "plc:PLC_1/blocks/FB_Conveyor", content: CONVEYOR },
      { address: "plc:PLC_1/blocks/Limits", form: "db", content: LIMITS },
      { address: "plc:PLC_1/blocks/FC_Setup", content: SETUP },
      { address: "plc:PLC_1/blocks/Main", content: MAIN },
    ],
  }));
  const env = personEnv(objects);
  const io = { cwd: root, stdout: () => {}, stderr: () => {}, env };
  expect(await main(["init", "--project", PROJECT], io)).toBe(0);
  expect(await main(["pull"], io)).toBe(0);
  expect(await main(["writes", "on"], io)).toBe(0);
  // the agent starts the server, as rung setup registers it; its environment carries the agent marker
  const transport = new StdioClientTransport({ command: process.execPath, args: [cli, "mcp", root], cwd: root, env: { ...(env as Record<string, string>), CLAUDECODE: "1" }, stderr: "pipe" });
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + String(chunk)).slice(-20_000); });
  const client = new Client({ name: "scenario", version: "1" });
  await client.connect(transport);
  return {
    base, root, objects, client,
    close: () => client.close(),
    stderr: () => stderr,
    fake: () => JSON.parse(readFileSync(objects, "utf8")),
    async call(name, args = {}) {
      const r = (await client.callTool({ name, arguments: args })) as { content: { text?: string }[]; isError?: boolean };
      const text = r.content.map((c) => c.text ?? "").join("\n");
      let data: unknown = text;
      try { data = JSON.parse(r.content[0]?.text ?? ""); } catch { /* plain text */ }
      return { isError: !!r.isError, text, data };
    },
  };
}
