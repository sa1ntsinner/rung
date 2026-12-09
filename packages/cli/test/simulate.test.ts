// SPDX-License-Identifier: BUSL-1.1
import { describe, it, expect } from "vitest";
import { cpSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebApiClient } from "@rung/live";
import { startVirtualPlc } from "../src/simulate.js";
import { main } from "../src/main.js";
import { liveMutations } from "../src/liveMutation.js";
import { liveSelection, startLiveServer } from "../src/liveServer.js";

const MAIN = `ORGANIZATION_BLOCK "Main"
VERSION : 0.1
   VAR_TEMP
      t : Bool;
   END_VAR
BEGIN
\t"Plant".cycles := "Plant".cycles + 1;
\t"Plant".blink(IN := NOT "Plant".blink.Q, PT := T#50ms);
\tIF "Plant".blink.Q THEN
\t    "Plant".lamp := NOT "Plant".lamp;
\tEND_IF;
\t"Plant".speed := "Plant".setpoint * 2.5;
END_ORGANIZATION_BLOCK
`;
const PLANT = `DATA_BLOCK "Plant"
VERSION : 0.1
   VAR
      cycles : DInt;
      lamp : Bool;
      setpoint : Real;
      speed : Real;
      blink : TON_TIME;
   END_VAR
BEGIN
   setpoint := 4.0;
END_DATA_BLOCK
`;

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "rung-sim-"));
  mkdirSync(join(dir, "plc", "PLC_1", "blocks"), { recursive: true });
  writeFileSync(join(dir, "plc", "PLC_1", "blocks", "Main.scl"), MAIN);
  writeFileSync(join(dir, "plc", "PLC_1", "blocks", "Plant.db"), PLANT);
  return dir;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("rung simulate (virtual S7-1500)", () => {
  it("the bundled CLI finds the installed native host without TIA or a PLC connection", async (ctx) => {
    const hostDir = fileURLToPath(new URL("../../../bridge/src/Rung.Online/bin/Release/net10.0/", import.meta.url));
    if (!existsSync(join(hostDir, "rung-online.exe"))) return ctx.skip();
    const dir = workspace(), home = mkdtempSync(join(tmpdir(), "rung-native-bundle-test-")), bundle = join(home, "rung.cjs");
    await build({ entryPoints: [fileURLToPath(new URL("../src/bin.ts", import.meta.url))], outfile: bundle,
      bundle: true, platform: "node", format: "cjs", target: "node22", define: { "import.meta.url": "undefined" }, logLevel: "silent" });
    cpSync(hostDir, join(home, "bridge"), { recursive: true });
    writeFileSync(join(dir, "rung.toml"), 'format = 1\ndevices = ["PLC_1"]\n[project]\npath = "fixture.ap20"\ntiaVersion = "V20"\n[live.plc.PLC_1]\ntransport = "s7commplus"\naddress = "192.168.250.1"\n');
    try {
      await expect(promisify(execFile)(process.execPath, [bundle, "live", "read", "DB.X", "--json"], {
        cwd: dir, env: { ...process.env, RUNG_HOME: undefined, RUNG_ONLINE_HOST: undefined }, windowsHide: true, timeout: 15000,
      })).rejects.toMatchObject({ stderr: expect.stringContaining("CERTIFICATE_UNTRUSTED") });
    } finally {
      const owner = join(dir, ".rung", "live-owner.json");
      if (existsSync(owner)) process.kill(JSON.parse(readFileSync(owner, "utf8")).pid);
    }
  });
  it("the bundled CLI starts its own live broker and reads the simulator", async () => {
    const dir = workspace(), bundle = join(mkdtempSync(join(tmpdir(), "rung-bundle-test-")), "rung.cjs");
    await build({ entryPoints: [fileURLToPath(new URL("../src/bin.ts", import.meta.url))], outfile: bundle,
      bundle: true, platform: "node", format: "cjs", target: "node22", define: { "import.meta.url": "undefined" }, logLevel: "silent" });
    const plc = await startVirtualPlc(dir, { host: "127.0.0.1", port: 0, cycleMs: 5 });
    writeFileSync(join(dir, "rung.toml"), `format = 1\ndevices = ["PLC_1"]\n[project]\npath = "fixture.ap20"\ntiaVersion = "V20"\n[live.webapi]\nurl = "${plc.url}"\nuser = "any"\n`);
    try {
      const result = await promisify(execFile)(process.execPath, [bundle, "live", "read", '"Plant".speed', "--json"], {
        cwd: dir, env: { ...process.env, RUNG_HOME: undefined, RUNG_WEBAPI_PASSWORD: "x" }, windowsHide: true, timeout: 15000,
      });
      expect(JSON.parse(result.stdout)).toMatchObject({ scope: { device: "PLC_1", transport: "webapi" }, items: [{ name: '"Plant".speed', value: 10 }] });
      expect(result.stderr).toBe("");
    } finally {
      await plc.close();
      const owner = join(dir, ".rung", "live-owner.json");
      if (existsSync(owner)) process.kill(JSON.parse(readFileSync(owner, "utf8")).pid);
    }
  });
  it("live modify changes a value in rung simulate after the preview, checked like a test's set:", async () => {
    const dir = workspace();
    const plc = await startVirtualPlc(dir, { host: "127.0.0.1", port: 0, cycleMs: 5 });
    writeFileSync(join(dir, "rung.toml"), 'format = 1\ndevices = ["PLC_1"]\n[project]\npath = "fixture.ap20"\ntiaVersion = "V20"\n');
    mkdirSync(join(dir, ".rung"), { recursive: true });
    writeFileSync(join(dir, ".rung", "simulate.json"), JSON.stringify({ url: plc.url, pid: process.pid }));
    const env = { RUNG_HOME: undefined };
    const m = liveMutations(dir, env, (o) => liveSelection(dir, o, env));
    try {
      const op = await m.prepare("c", {}, { action: "modify", name: '"Plant".setpoint', literal: "8.0" }, {});
      expect(op.preview).toBe('rung simulate (PLC_1): "Plant".setpoint 4 -> 8');
      await expect(m.commit("c", op.operationId, "something else", true)).rejects.toThrow(/Confirm the prepared operation/);
      const again = await m.prepare("c", {}, { action: "modify", name: '"Plant".setpoint', literal: "8.0" }, {});
      expect(await m.commit("c", again.operationId, again.preview, true)).toEqual({ outcome: "acknowledged" });
      await sleep(50);
      expect((await new WebApiClient({ url: plc.url, user: "any", password: "x" }).read(['"Plant".speed']))[0]).toMatchObject({ value: 20 });
      await expect(m.prepare("c", {}, { action: "modify", name: '"Plant".lamp', literal: "5" }, {})).rejects.toThrow(/lamp expects a BOOL/);
      await expect(m.prepare("c", {}, { action: "stop" }, {})).rejects.toThrow(/rung simulate has no RUN\/STOP/);
    } finally {
      await m.close();
      await plc.close();
    }
  });
  it("runs the cyclic OB and serves changing values over the Web API", async () => {
    const plc = await startVirtualPlc(workspace(), { host: "127.0.0.1", port: 0, cycleMs: 5 });
    try {
      const c = new WebApiClient({ url: plc.url, user: "any", password: "x" });
      const a = await c.read(['"Plant".cycles', '"Plant".speed', '"Plant".nope']);
      await sleep(200);
      const b = await c.read(['"Plant".cycles']);
      expect(a[1]).toMatchObject({ value: 10 }); // start value 4.0 * 2.5
      expect(Number(b[0]!.value)).toBeGreaterThan(Number(a[0]!.value));
      expect(a[2]!.error).toMatch(/Address does not exist/);
      expect(plc.cycles()).toBeGreaterThan(10);
      await c.logout();
    } finally {
      await plc.close();
    }
  });

  it("does not expose partial values after a failed cycle and recovers after a successful cycle", async () => {
    const dir = workspace();
    writeFileSync(join(dir, "plc", "PLC_1", "blocks", "Main.scl"), MAIN.replace('"Plant".cycles := "Plant".cycles + 1;', '"Plant".cycles := "Plant".cycles + 1;\n IF "Plant".setpoint > 0.0 THEN\n "MissingDependency"();\n END_IF;'));
    const plc = await startVirtualPlc(dir, { host: "127.0.0.1", port: 0, cycleMs: 5 });
    const client = new WebApiClient({ url: plc.url, user: "any", password: "x" });
    try {
      const failed = await client.read(['"Plant".cycles', '"Plant".speed']);
      expect(failed).toEqual([
        expect.objectContaining({ error: expect.stringMatching(/Simulation cycle failed.*MissingDependency/i) }),
        expect.objectContaining({ error: expect.stringMatching(/Simulation cycle failed.*MissingDependency/i) }),
      ]);
      expect(failed.every(row => row.value === undefined)).toBe(true);
      expect(plc.cycles()).toBe(0);
      const post = async (method: string, params: Record<string, unknown>, token?: string) =>
        (await fetch(plc.url + "/api/jsonrpc", { method: "POST", headers: { "content-type": "application/json", ...(token ? { "x-auth-token": token } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
      const login = await post("Api.Login", { user: "any", password: "x" }) as { result: { token: string } };
      await post("PlcProgram.Write", { var: '"Plant".setpoint', value: 0 }, login.result.token);
      await sleep(50);
      const recovered = await client.read(['"Plant".speed']);
      expect(recovered).toEqual([expect.objectContaining({ value: 0 })]);
      expect(recovered[0]!.error).toBeUndefined();
      expect(plc.cycles()).toBeGreaterThan(0);
    } finally {
      await client.logout();
      await plc.close();
    }
  });

  it("accepts writes (to drive inputs in a test) and rejects calls without a login", async () => {
    const plc = await startVirtualPlc(workspace(), { host: "127.0.0.1", port: 0, cycleMs: 5 });
    try {
      const post = async (body: unknown, token?: string) =>
        (await fetch(plc.url + "/api/jsonrpc", { method: "POST", headers: { "content-type": "application/json", ...(token ? { "x-auth-token": token } : {}) }, body: JSON.stringify(body) })).json() as Promise<{ result?: unknown; error?: { code: number } }>;
      expect((await post({ jsonrpc: "2.0", id: 1, method: "PlcProgram.Read", params: { var: '"Plant".speed' } })).error?.code).toBe(2);
      const login = (await post({ jsonrpc: "2.0", id: 2, method: "Api.Login", params: { user: "u", password: "p" } })).result as { token: string };
      expect(typeof login.token).toBe("string"); // the shape a real S7-1500 answers with
      await post({ jsonrpc: "2.0", id: 3, method: "PlcProgram.Write", params: { var: '"Plant".setpoint', value: 8 } }, login.token);
      await sleep(50);
      expect((await post({ jsonrpc: "2.0", id: 4, method: "PlcProgram.Read", params: { var: '"Plant".speed' } }, login.token)).result).toBe(20);
    } finally {
      await plc.close();
    }
  });

  it("rung live read works against it end to end", async () => {
    const dir = workspace();
    const plc = await startVirtualPlc(dir, { host: "127.0.0.1", port: 0, cycleMs: 5 });
    let closeBroker: (() => Promise<void>) | undefined;
    try {
      writeFileSync(join(dir, "rung.toml"), `format = 1\ndevices = []\n[project]\npath = "C:\\\\x.ap20"\ntiaVersion = "V20"\n[bridge]\ncommand = "x"\n[live.webapi]\nurl = "${plc.url}"\nuser = "any"\n`);
      closeBroker = (await startLiveServer(dir, {})).close;
      const out: string[] = [];
      const err: string[] = [];
      const code = await main(["live", "read", '"Plant".speed'], { cwd: dir, stdout: (s) => out.push(s), stderr: (s) => err.push(s), env: { RUNG_WEBAPI_PASSWORD: "x" } });
      expect(err.join("")).toBe("");
      expect(code).toBe(0);
      expect(out.join("")).toContain('"Plant".speed  10');
    } finally {
      try { await closeBroker?.(); } finally { await plc.close(); }
    }
  });

  it("stops at a cycle or port that is no number, before starting", async () => {
    const dir = workspace();
    const err: string[] = [];
    const io = { cwd: dir, stdout: () => {}, stderr: (s: string) => err.push(s), env: {} };
    expect(await main(["simulate", "--cycle", "1s"], io)).toBe(1);
    expect(await main(["simulate", "--port", "http"], io)).toBe(1);
    expect(err.join("")).toBe(
      "rung: BAD_ARGUMENT: --cycle is the cycle time in milliseconds (--cycle 10), not 1s\nrung: BAD_ARGUMENT: --port is a TCP port (0 to 65535), not http\n",
    );
  });

  it("explains when there is nothing it can run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rung-sim-"));
    mkdirSync(join(dir, "plc", "PLC_1", "blocks"), { recursive: true });
    await expect(startVirtualPlc(dir, { host: "127.0.0.1", port: 0, cycleMs: 5 })).rejects.toThrow(/no organization block to run/);
  });

  it("rung live watch monitors a block like TIA Portal: which values show on which line, then the values", async () => {
    const dir = workspace();
    const blocks = join(dir, "plc", "PLC_1", "blocks");
    const LAMP = 'FUNCTION_BLOCK "Fx_Lamp"\nVERSION : 0.1\n   VAR_INPUT \n      On : Bool;\n   END_VAR\n   VAR_OUTPUT \n      Lit : Bool;\n   END_VAR\n   VAR \n      Count : DInt;\n   END_VAR\n   VAR_TEMP \n      t : Int;\n   END_VAR\n\nBEGIN\n\t#Lit := #On;\n\tIF #On THEN\n\t    #Count := #Count + 1;\n\tEND_IF;\n\t#t := 1;\nEND_FUNCTION_BLOCK\n';
    writeFileSync(join(blocks, "Fx_Lamp.scl"), LAMP);
    writeFileSync(join(blocks, "Lamp_DB.db"), 'DATA_BLOCK "Lamp_DB"\nVERSION : 0.1\nNON_RETAIN\n"Fx_Lamp"\n\nBEGIN\n\nEND_DATA_BLOCK\n');
    writeFileSync(join(blocks, "Main.scl"), MAIN.replace("END_ORGANIZATION_BLOCK", '\t"Lamp_DB"(On := TRUE);\nEND_ORGANIZATION_BLOCK'));
    const plc = await startVirtualPlc(dir, { host: "127.0.0.1", port: 0, cycleMs: 5 });
    let closeBroker: (() => Promise<void>) | undefined;
    try {
      writeFileSync(join(dir, "rung.toml"), `format = 1\ndevices = []\n[project]\npath = "C:\\\\x.ap20"\ntiaVersion = "V20"\n[live.webapi]\nurl = "${plc.url}"\nuser = "any"\n`);
      closeBroker = (await startLiveServer(dir, {})).close;
      const out: string[] = [];
      const err: string[] = [];
      let stop!: () => void;
      const stopSignal = new Promise<void>((r) => (stop = r));
      const io = { cwd: dir, stdout: (s: string) => out.push(s), stderr: (s: string) => err.push(s), env: { RUNG_WEBAPI_PASSWORD: "x" }, stopSignal };
      const running = main(["live", "watch", "--file", "plc/PLC_1/blocks/Fx_Lamp.scl", "--json", "--interval", "100"], io);
      for (let i = 0; i < 100 && out.filter((l) => l.includes('"values"')).length < 2; i++) await sleep(50);
      stop();
      expect(await running).toBe(0);
      expect(err.join("")).toBe("");
      const [first, ...reads] = out.join("").trim().split("\n").map((l) => JSON.parse(l) as { plan?: { instance: string; vars: Record<string, string>; lines: Record<string, string[]> }; values?: Record<string, unknown> });
      const plan = first!.plan!;
      const line = (needle: string) => String(LAMP.split("\n").findIndex((l) => l.includes(needle)));
      expect(plan.instance).toBe('"Lamp_DB"'); // the only instance DB of Fx_Lamp
      expect(plan.vars["#Count"]).toBe('"Lamp_DB".Count');
      expect(plan.lines[line("On : Bool")]).toEqual(["On"]);
      expect(plan.lines[line("#Lit := #On")]).toEqual(["#Lit", "#On"]);
      expect(plan.lines[line("#t := 1")]).toBeUndefined(); // a temporary has no value between cycles
      const last = reads.at(-1)!.values!;
      expect(last["#On"]).toBe(true);
      expect(Number(last["#Count"])).toBeGreaterThan(0);
      const text: string[] = [];
      const textStop = Promise.withResolvers<void>();
      expect(await main(["live", "watch", "--file", "plc/PLC_1/blocks/Fx_Lamp.scl"], {
        ...io, stopSignal: textStop.promise,
        stdout: s => { text.push(s); if (text.length === 2) textStop.resolve(); },
      })).toBe(0);
      expect(text[0]).toContain("3 values");
      expect(text[1]!.trim().split("\n").map(row => row.trim().split(/\s+/)[0])).toEqual(["On", "Lit", "Count"]);
    } finally {
      try { await closeBroker?.(); } finally { await plc.close(); }
    }
  });

  it("rung live watch asks which instance when an FB has several", async () => {
    const dir = workspace();
    const blocks = join(dir, "plc", "PLC_1", "blocks");
    writeFileSync(join(blocks, "Fx_Lamp.scl"), 'FUNCTION_BLOCK "Fx_Lamp"\n   VAR \n      Count : DInt;\n   END_VAR\nBEGIN\n\t;\nEND_FUNCTION_BLOCK\n');
    for (const n of ["A_DB", "B_DB"]) writeFileSync(join(blocks, `${n}.db`), `DATA_BLOCK "${n}"\n"Fx_Lamp"\nBEGIN\nEND_DATA_BLOCK\n`);
    writeFileSync(join(dir, "rung.toml"), 'format = 1\ndevices = []\n[project]\npath = "C:\\\\x.ap20"\ntiaVersion = "V20"\n');
    const err: string[] = [];
    const code = await main(["live", "watch", "--file", "plc/PLC_1/blocks/Fx_Lamp.scl", "--json"], { cwd: dir, stdout: () => {}, stderr: (s) => err.push(s), env: {} });
    expect(code).toBe(1);
    expect(err.join("")).toMatch(/NO_INSTANCE: Fx_Lamp has 2 instance DBs \(A_DB, B_DB\); choose one with --instance/);
  });
});
