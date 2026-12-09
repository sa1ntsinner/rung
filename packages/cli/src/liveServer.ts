// SPDX-License-Identifier: BUSL-1.1
import { spawn } from "node:child_process";
import { relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { loadConfig, plcReadOnly, WorkspaceError } from "@rung/core";
import { BridgeError, type OnlineAlarmResult, type OnlineNativeCapture, type LiveScope } from "@rung/bridge-client";
import { OwnerClient, OwnerServer } from "@rung/sync";
import { LiveHub, createS7Backend, createWebApiBackend, selectLiveTarget, validateLiveAddress, WebApiClient, isWebApiLoopback, type LiveBackend, type LiveFrame, type OnlineReadResult } from "@rung/live";
import { onlineHost } from "./liveTrust.js";
import type { Io } from "./common.js";
import type { LiveReader } from "./live.js";
import { rungCommand } from "./paths.js";
import { liveMutations } from "./liveMutation.js";
import { runningSimulator } from "./simulate.js";
import { agentMarker, agentPermission, assertHuman } from "./guard.js";
import { commandAction } from "./guard.js";
import { withAgentPreparation } from "./agentMode.js";
import { authorizeWebApi, plcPassword } from "./webApiTrust.js";

// rung simulate takes any password; this one only fills the field
const SIMULATOR_LOGIN = "simulator";

export interface BackendOptions { device?: string; file?: string; transport?: string }
export async function liveSelection(root: string, options: BackendOptions, env: Io["env"] = process.env) {
  const config = await loadConfig(root);
  if (!Object.keys(config.live?.plc ?? {}).length) {
    // no PLC named: the workspace's own rung simulate, while it runs (any user and password)
    const sim = config.live?.webapi ? undefined : await runningSimulator(root);
    const w = config.live?.webapi ?? (sim ? { url: sim.url, user: "any" } : undefined);
    if (!w) throw new WorkspaceError("CONFIG_INVALID", `no live connection: add [live.plc.${options.device ?? (config.devices.length === 1 ? config.devices[0] : "<PLC>")}] to rung.toml (transport and address, docs/online.md), or start rung simulate`);
    const devices = [...new Set([...config.devices, ...Object.keys(config.plc), ...(await readdir(resolve(root, "plc")).catch(() => []))])];
    if (devices.length > 1) throw new WorkspaceError("CONFIG_INVALID", "Legacy [live.webapi] is ambiguous; configure [live.plc.<device>] for each PLC");
    const device = devices[0] ?? options.device;
    if (!device || (options.device && device !== options.device)) throw new WorkspaceError("CONFIG_INVALID", "Choose --device <PLC>; the workspace has no unambiguous live target");
    if (options.transport && options.transport !== "webapi") throw new WorkspaceError("CONFIG_INVALID", "Legacy [live.webapi] only supports --transport webapi");
    const url = new URL(w.url);
    const readOnly = !!plcReadOnly(config, device, env), address = url.hostname;
    if (!isWebApiLoopback(url)) validateLiveAddress(/^https?:\/\/([^/:?#]+)/i.exec(w.url)?.[1] ?? "", { readOnly });
    return { device, transport: "webapi", target: { transport: "webapi" as const, address, allowWrites: false, ...(readOnly ? { readOnly: true } : {}), webapi: w } };
  }
  const selected = selectLiveTarget(config, { ...options, ...(options.file ? { file: relative(root, resolve(root, options.file)).split(sep).join("/") } : {}) }, env);
  const transport = options.transport ?? selected.target.transport;
  if (transport !== "webapi" && transport !== "s7commplus") throw new WorkspaceError("BAD_ARGUMENT", "--transport must be s7commplus or webapi");
  if (transport === "webapi" && !selected.target.webapi) throw new WorkspaceError("CONFIG_INVALID", `No Web API configured for ${selected.device}`);
  return { ...selected, transport };
}

type WebApiTransport = Awaited<ReturnType<typeof authorizeWebApi>>;

function boundWebApi(selected: Awaited<ReturnType<typeof liveSelection>>, transport?: WebApiTransport): WebApiTransport | undefined {
  if (selected.transport !== "webapi") return undefined;
  const url = new URL(selected.target.webapi!.url);
  if (transport?.origin !== url.origin || typeof transport.insecure !== "boolean")
    throw new BridgeError("CONFIG_INVALID", "Web API target changed. Start monitoring again.");
  return transport;
}

export async function startLiveServer(root: string, env: Io["env"], options: { backendFactory?: (key: string) => Promise<LiveBackend>; idleMs?: number } = {}) {
  const credentials = new Map<string, { user?: string; password?: string }>();
  const mutations = liveMutations(root, env, options => liveSelection(root, options, env));
  const hub = new LiveHub(options.backendFactory ?? (async (key) => {
    const request = JSON.parse(key) as BackendOptions & { webApi?: WebApiTransport };
    const selected = await liveSelection(root, request, env);
    const auth = credentials.get(key) ?? {};
    const webApi = boundWebApi(selected, request.webApi);
    if (key !== liveKey(selected, auth.user, webApi)) throw new BridgeError("CONFIG_INVALID", "Live target configuration changed. Start monitoring again.");
    if (selected.transport === "s7commplus") {
      const host = await onlineHost(selected.target.readOnly ? { ...env, RUNG_READ_ONLY: "1" } : env);
      const user = auth.user ?? selected.target.user;
      try { return await createS7Backend(host, { device: selected.device, address: selected.target.address, readOnly: selected.target.readOnly, certificateSha256: selected.target.certificateSha256 ?? "", ...(user ? { user } : {}), ...(auth.password ? { password: auth.password } : {}) }); }
      catch (error) { await host.close(); throw error; }
    }
    const w = selected.target.webapi!;
    if (!auth.password) throw new WorkspaceError("CONFIG_INVALID", "set RUNG_WEBAPI_PASSWORD for the PLC web server user");
    return createWebApiBackend(new WebApiClient({ url: webApi!.origin, user: w.user, insecure: webApi!.insecure, readOnly: selected.target.readOnly, password: auth.password }), { device: selected.device, address: selected.target.address, transport: "webapi", epoch: 1 });
  }));
  const leases = new Map<string, { clientId: string; key?: string; close(): Promise<void> }>();
  const opening = new Set<string>();
  const consumers = new Set<string>();
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  const idle = () => { clearTimeout(timer); if (!consumers.size && !closed) timer = setTimeout(() => void close(), options.idleMs ?? 30_000); };
  const touch = (clientId: string) => { consumers.add(clientId); clearTimeout(timer); };
  const bind = async (p: Record<string, unknown>) => {
    if (typeof p.key !== "string") throw new BridgeError("BAD_REQUEST", "Missing live target");
    const request = JSON.parse(p.key) as BackendOptions & { webApi?: WebApiTransport };
    const selected = await liveSelection(root, request, env);
    const auth = (p.credentials ?? {}) as { user?: string; password?: string };
    if ([auth.user, auth.password].some(value => value !== undefined && (typeof value !== "string" || value.length > 4096))) throw new BridgeError("BAD_REQUEST", "Invalid live credentials");
    if (p.key !== liveKey(selected, auth.user, boundWebApi(selected, request.webApi))) throw new BridgeError("CONFIG_INVALID", "Live target configuration changed; start monitoring again");
    if (!credentials.has(p.key) && credentials.size >= 256) throw new BridgeError("RESOURCE_LIMIT", "Too many live targets");
    credentials.set(p.key, auth);
    return p.key;
  };
  const server = await OwnerServer.start(root, {
    prepare: async (p, c) => {
      touch(c.clientId);
      const key = await bind(p);
      const operation = await mutations.prepare(c.clientId, JSON.parse(key), p.action as Parameters<typeof mutations.prepare>[2], credentials.get(key)!, typeof p.agent === "string" ? p.agent : undefined, typeof p.command === "string" ? p.command : undefined);
      if (!consumers.has(c.clientId) || closed) { await mutations.cancel(c.clientId, operation.operationId); throw new BridgeError("BRIDGE_EXITED", "Client disconnected during preparation"); }
      return operation;
    },
    commit: async (p, c) => mutations.commit(c.clientId, String(p.operationId), String(p.preview), p.confirmed === true),
    cancel: async (p, c) => mutations.cancel(c.clientId, String(p.operationId)),
    read: async (p, c) => { touch(c.clientId); return hub.read(await bind(p), p.names as string[]); },
    capture: async (p, c) => {
      touch(c.clientId); const key = await bind(p);
      if (![...leases.values()].some(lease => lease.clientId === c.clientId && lease.key === key))
        throw new BridgeError("BRIDGE_EXITED", "Native capture requires this client's active value reader");
      if (typeof p.block !== "string" || typeof p.instance !== "string") throw new BridgeError("BAD_REQUEST", "Native capture requires block and instance names");
      const result = await hub.capture(key, p.block, p.instance, p.scope as LiveScope);
      if (closed || !consumers.has(c.clientId) || ![...leases.values()].some(lease => lease.clientId === c.clientId && lease.key === key))
        throw new BridgeError("BRIDGE_EXITED", "Native reader closed during capture");
      return result;
    },
    state: async (p, c) => { touch(c.clientId); return hub.state(await bind(p)); },
    alarms: async (p, c) => { touch(c.clientId); return hub.alarms(await bind(p), Number(p.lcid)); },
    alarmLease: async (p, c) => {
      touch(c.clientId);
      const id = String(p.id);
      if (!/^[a-f0-9-]{36}$/i.test(id) || opening.has(id) || leases.has(id) || leases.size + opening.size >= 256) throw new BridgeError("BAD_REQUEST", "Invalid or duplicate alarm subscription ID");
      opening.add(id);
      try {
        const lease = await hub.subscribeAlarms(await bind(p), Number(p.lcid), frame => server.emitTo(c.clientId, "alarms", { id, frame }));
        if (!consumers.has(c.clientId) || closed) await lease.close(); else leases.set(id, { clientId: c.clientId, close: lease.close });
        return { id };
      } finally { opening.delete(id); }
    },
    lease: async (p, c) => {
      touch(c.clientId);
      const id = String(p.id);
      if (!/^[a-f0-9-]{36}$/i.test(id) || opening.has(id) || leases.has(id)) throw new BridgeError("BAD_REQUEST", "Invalid or duplicate subscription ID");
      if (leases.size + opening.size >= 256) throw new BridgeError("RESOURCE_LIMIT", "Too many broker subscriptions");
      opening.add(id);
      try {
        const key = await bind(p);
        const lease = await hub.subscribe(key, p.labels as Record<string, string>, Number(p.cycleMs), (frame) => server.emitTo(c.clientId, "values", { id, subscriptionId: id, frame }));
        if (!consumers.has(c.clientId) || closed) await lease.close();
        else leases.set(id, { clientId: c.clientId, key, close: lease.close });
        return { id };
      } finally { opening.delete(id); }
    },
    release: async (p, c) => { const lease = leases.get(String(p.id)); if (lease?.clientId === c.clientId) { leases.delete(String(p.id)); await lease.close(); } return {}; },
  }, { service: "live", onDisconnect: (clientId) => {
    consumers.delete(clientId);
    void mutations.disconnect(clientId);
    for (const [id, lease] of leases) if (lease.clientId === clientId) { leases.delete(id); void lease.close().catch(() => {}); }
    idle();
  } });
  async function close() { if (closed) return; closed = true; clearTimeout(timer); await server.close(); await mutations.close(); await hub.close(); credentials.clear(); }
  idle();
  return { close };
}

function liveKey(selected: Awaited<ReturnType<typeof liveSelection>>, user?: string, webApi?: WebApiTransport): string {
  return JSON.stringify({ device: selected.device, transport: selected.transport, target: selected.target, user: user ?? selected.target.user ?? "", webApi });
}

export async function brokerReader(root: string, env: Io["env"], options: BackendOptions, prompt?: Io["prompt"]): Promise<LiveReader> {
  const selected = await liveSelection(root, options, env); // refuse ambiguous scope before starting a process
  if (selected.target.readOnly) env = { ...env, RUNG_READ_ONLY: "1" };
  // rung simulate takes any password: none is asked for it
  if (selected.transport === "webapi" && !env.RUNG_WEBAPI_PASSWORD && (await runningSimulator(root))?.url === selected.target.webapi?.url) env = { ...env, RUNG_WEBAPI_PASSWORD: SIMULATOR_LOGIN };
  if (selected.transport === "webapi" && !env.RUNG_WEBAPI_PASSWORD) throw new WorkspaceError("CONFIG_INVALID", "set RUNG_WEBAPI_PASSWORD for the PLC web server user");
  const webApi = selected.transport === "webapi" ? await authorizeWebApi(root, selected.target.webapi!.url, env, selected.target.readOnly, prompt) : undefined;
  const credentials = selected.transport === "s7commplus"
    ? { user: env.RUNG_PLC_USER ?? selected.target.user, password: await plcPassword(root, selected.target.address, env, prompt) }
    : { password: env.RUNG_WEBAPI_PASSWORD };
  const key = liveKey(selected, credentials.user, webApi);
  let owner = await OwnerClient.connect(root, { service: "live" });
  if (!owner) {
    const inv = rungCommand(["live-server", root], env);
    const childEnv = { ...process.env, ...env, ...inv.env };
    delete childEnv.RUNG_PLC_PASSWORD; delete childEnv.RUNG_PLC_USER; delete childEnv.RUNG_WEBAPI_PASSWORD;
    const child = spawn(inv.command, inv.args, { detached: true, stdio: "ignore", windowsHide: true, env: childEnv });
    child.on("error", () => {});
    child.unref();
    for (let i = 0; i < 100 && !owner; i++) { await new Promise((r) => setTimeout(r, 50)); owner = await OwnerClient.connect(root, { service: "live" }); }
  }
  if (!owner) throw new WorkspaceError("CONFIG_INVALID", "The live broker could not start; build the CLI packages first");
  const client = owner;
  const release = async (id: string) => {
    let timer: NodeJS.Timeout | undefined;
    try { await Promise.race([client.request("release", { id }), new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new BridgeError("BRIDGE_EXITED", "Live broker lease release timed out")), 5000); timer.unref();
    })]); } finally { clearTimeout(timer); }
  };
  const listeners = new Map<string, (frame: LiveFrame) => void>();
  const alarmListeners = new Map<string, (frame: OnlineAlarmResult) => void>();
  const alarmLatest = new Map<string, OnlineAlarmResult>();
  const latest = new Map<string, LiveFrame>();
  let closed = false;
  await client.subscribe((event, params) => {
    if (closed) return;
    if (event === "disconnect") {
      for (const [id, cb] of alarmListeners) { const frame = alarmLatest.get(id); if (frame) cb({ ...frame, at: Date.now(), connectionState: "disconnected", errorCode: "OWNER_GONE" }); }
      for (const [id, cb] of listeners) {
        const frame = latest.get(id);
        if (frame) cb({ ...frame, at: Date.now(), state: "disconnected", errors: Object.fromEntries(Object.keys(frame.values).concat(Object.keys(frame.errors)).map(name => [name, "Live broker disconnected"])) });
      }
      return;
    }
    const p = params as { id: string; frame: LiveFrame };
    if (event === "alarms") { const alarm = params as { id: string; frame: OnlineAlarmResult }; if (alarmListeners.has(alarm.id)) { alarmLatest.set(alarm.id, alarm.frame); alarmListeners.get(alarm.id)!(alarm.frame); } }
    if (event === "values" && listeners.has(p.id)) { latest.set(p.id, p.frame); listeners.get(p.id)!(p.frame); }
  });
  const readFrame = (names: string[]) => client.request<OnlineReadResult>("read", { key, names, credentials });
  const preparedActions = new Map<string, string>();
  const mutationIo: Io = { cwd: root, env, stdout: () => {}, stderr: () => {} };
  return {
    capture: async (block, instance, scope) => {
      if (closed) throw new BridgeError("BRIDGE_EXITED", "Live reader is closed");
      const result = await client.request<OnlineNativeCapture>("capture", { key, block, instance, scope, credentials });
      if (closed) throw new BridgeError("BRIDGE_EXITED", "Live reader closed during capture");
      return result;
    },
    alarms: lcid => client.request("alarms", { key, lcid, credentials }),
    subscribeAlarms: async (lcid, callback) => {
      if (closed) throw new BridgeError("BRIDGE_EXITED", "Live reader is closed");
      const id = randomUUID(); alarmListeners.set(id, callback);
      try { await client.request("alarmLease", { id, key, lcid, credentials }); }
      catch (error) { alarmListeners.delete(id); alarmLatest.delete(id); throw error; }
      if (closed) { alarmListeners.delete(id); alarmLatest.delete(id); await release(id).catch(() => {}); throw new BridgeError("BRIDGE_EXITED", "Live reader is closed"); }
      return { close: async () => { alarmLatest.delete(id); if (!alarmListeners.delete(id) || closed) return; try { await release(id); } catch (error) { if ((error as { code?: string }).code !== "OWNER_GONE") throw error; } } };
    },
    prepare: action => withAgentPreparation(root, commandAction(["live", action.action], [])!, selected.device, mutationIo, async () => {
      const prepared = await client.request<import("@rung/bridge-client").OnlinePreparedWrite>("prepare", { key, action, credentials, agent: agentMarker(env), command: agentPermission.getStore()?.command });
      const audit = agentPermission.getStore()?.audit;
      if (audit) audit.delegated = true;
      preparedActions.set(prepared.operationId, action.action);
      return prepared;
    }),
    commit: async (operationId, preview, confirmed) => {
      const action = preparedActions.get(operationId);
      if (!action) { assertHuman(env); throw new BridgeError("STALE_PREPARATION", "Prepare this operation first"); }
      preparedActions.delete(operationId);
      return withAgentPreparation(root, commandAction(["live", action], [])!, selected.device, mutationIo, () => client.request("commit", { operationId, preview, confirmed }));
    },
    cancel: operationId => client.request("cancel", { operationId }),
    readFrame, read: async (names) => (await readFrame(names)).items,
    subscribe: async (labels, cycleMs, cb) => {
      if (closed) throw new BridgeError("BRIDGE_EXITED", "Live reader is closed");
      const id = randomUUID(); listeners.set(id, cb);
      try { await client.request("lease", { id, key, labels, cycleMs, credentials }); }
      catch (error) { listeners.delete(id); latest.delete(id); throw error; }
      if (closed) { listeners.delete(id); await release(id).catch(() => {}); throw new BridgeError("BRIDGE_EXITED", "Live reader is closed"); }
      return { close: async () => {
        latest.delete(id); if (!listeners.delete(id) || closed) return;
        try { await release(id); }
        catch (error) { if ((error as { code?: string }).code !== "OWNER_GONE") throw error; }
      } };
    },
    state: () => client.request("state", { key, credentials }),
    close: async () => { if (closed) return; closed = true; const ids = [...listeners.keys(), ...alarmListeners.keys()]; listeners.clear(); alarmListeners.clear(); alarmLatest.clear(); latest.clear();
      try { const results = await Promise.allSettled(ids.map(release)); const failed = results.find(r => r.status === "rejected" && (r.reason as {code?: string})?.code !== "OWNER_GONE"); if (failed?.status === "rejected") throw failed.reason; }
      finally { client.close(); }
    },
  };
}
