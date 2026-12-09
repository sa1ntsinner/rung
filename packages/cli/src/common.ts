// SPDX-License-Identifier: BUSL-1.1
import { access, open } from "node:fs/promises";
import { dirname, join, resolve, win32 } from "node:path";
import { bridgeExecutable, tiaOf, type TiaVersion } from "./paths.js";
import { codesysBridgeCommand } from "./codesys.js";
import { CONFIG_FILE, StateStore, WorkspaceError, plcReadOnly, type RungConfig } from "@rung/core";
import { BridgeClient, type BridgeEvent } from "@rung/bridge-client";

/** One bounded handle read, including files that grow after opening. */
export async function readBoundedText(file: string, label: string): Promise<string> {
  return (await readBoundedBytes(file, label)).toString("utf8");
}
export async function readBoundedBytes(file: string, label: string, limit = 1_048_576): Promise<Buffer> {
  const handle = await open(file, "r");
  try {
    const bytes = Buffer.alloc(limit + 1); let length = 0;
    while (length < bytes.length) {
      const read = await handle.read(bytes, length, bytes.length - length, null);
      if (!read.bytesRead) break;
      length += read.bytesRead;
    }
    if (length > limit) throw new Error(`${label} size limit exceeded (${limit / 1_048_576} MiB)`);
    return bytes.subarray(0, length);
  } finally { await handle.close(); }
}

export interface Io {
  cwd: string;
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  env: Record<string, string | undefined>;
  /** Asks the user a question (tests inject answers; the CLI reads the terminal). */
  prompt?: (question: string) => Promise<string>;
  /** Resolves when the user asks to stop (Ctrl+C); used by long-running commands. */
  stopSignal?: Promise<void>;
}

export const HINTS: Record<string, string> = {
  ACCESS_DENIED:
    'Register rung with TIA Portal Openness once: rung setup openness (it asks for administrator rights). If that is done, your Windows user must be in the local group "Siemens TIA Openness" (as admin: net localgroup "Siemens TIA Openness" %USERNAME% /add, then sign out and in).',
  TIA_NOT_RUNNING: "Start TIA Portal and open the project first.",
  TIMEOUT:
    "TIA Portal did not answer. It may be waiting for an \"Openness access\" confirmation (look at the TIA Portal window; a TIA Portal without window cannot show it). Register the bridge once with: rung setup openness",
  NO_PROJECT: "Open the project in TIA Portal, or let rung open it in the background: [tia] start = \"headless\" in rung.toml (the default).",
  BRIDGE_EXITED: "rung check shows whether TIA Portal, Openness and the bridge are in place; RUNG_DEBUG=1 prints everything the bridge says.",
  AMBIGUOUS_PORTAL: "Several TIA Portal instances match. Close the extra ones or pass --project.",
  NOT_WINDOWS:
    "Reach the TIA Portal of a Windows PC over ssh: rung init --host <user@windows-pc> --project <project path there> (that PC needs OpenSSH Server and rung). rung test, rung lint and the editor work here without it.",
  NOT_A_WORKSPACE: "Run rung in the workspace folder (where rung.toml is) or below it; rung init --project <your .ap20> makes this folder one.",
  STATE_LOCKED: "Another rung process is using this workspace (is rung watch running?).",
  ONLINE_FAILED:
    "TIA Portal could not go online with the connection it has for this PLC ([plc.<name>] in rung.toml, or the one configured in TIA Portal). Check that the PLC is on and on that network; rung interfaces --scan --use <PG/PC interface> shows what that interface reaches, rung connect --pick chooses another connection.",
  PASSWORD_REQUIRED: "The PLC asks for a password to go online: set it in RUNG_PLC_PASSWORD (and the user in RUNG_PLC_USER for a PLC with user management) for this command; rung never keeps it in a file. VS Code asks for it and keeps it in its secret storage.",
  TLS_UNTRUSTED: "Check the certificate details above. --trust-certificate trusts the certificate TIA Portal shows for this connection, for this run only; or go online in TIA Portal and trust it there.",
  READ_ONLY: "rung writes into TIA Portal only when writes are on (rung writes on); know-how protected, fail-safe, system and GRAPH blocks and instances of library types it never changes.",
};

/** A file system error as one line a person can act on (no stack trace), or undefined for any other error. */
export function fileErrorText(e: unknown): string | undefined {
  const { code, syscall, path } = (e ?? {}) as NodeJS.ErrnoException;
  if (!code || !syscall || !path) return undefined;
  // atomic writes go through .<name>.rung-tmp-<hex>: name the file the person asked for
  const target = path.replace(/([\\/])\.([^\\/]+)\.rung-tmp-[0-9a-f]+$/, "$1$2");
  const verb = /^(scandir|opendir|stat|lstat|read|readlink)$/.test(syscall) ? "read" : syscall === "open" && target === path ? "open" : "write";
  const why: Record<string, [string, string?]> = {
    EACCES: ["permission denied", "The folder may be read-only or your user may not write there, or another program has the file open. Check its permissions, or work in a folder of your own."],
    EPERM: ["permission denied", "The folder may be read-only or your user may not write there, or another program has the file open. Check its permissions, or work in a folder of your own."],
    EROFS: ["the drive is read-only"],
    ENOSPC: ["the disk is full"],
    EEXIST: ["a file is in the way where a folder should be"],
    ENOTDIR: ["a file is in the way where a folder should be"],
    ENOENT: ["no such file or folder"],
  };
  const [reason, hint] = why[code] ?? [(e as Error).message];
  return `rung: cannot ${verb} ${target}: ${reason}\n${hint ? `hint: ${hint}\n` : ""}`;
}

/** The TIA Portal bridge that comes with rung; on Linux and macOS there is none to start, TIA Portal is reached over ssh. */
export function localTiaBridge(env: Io["env"], tia: TiaVersion, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") throw new WorkspaceError("NOT_WINDOWS", `TIA Portal runs on Windows only, and this computer runs ${platform}`);
  return bridgeExecutable(env, tia);
}

export function defaultBridge(env: Io["env"]): { command: string; args: string[] } {
  const args = env.RUNG_BRIDGE_ARGS ? (JSON.parse(env.RUNG_BRIDGE_ARGS) as string[]) : [];
  if (env.RUNG_BRIDGE) return { command: env.RUNG_BRIDGE, args };
  return { command: bridgeExecutable(env), args };
}

export async function exists(p: string) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

export function cleanEnv(env: Io["env"]): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)) as Record<string, string>;
}

/**
 * The environment of a bridge process. BridgeClient puts it over rung's own, so the CODESYS download right is
 * always set here: on only for a bridge started for a download, never inherited by a sync, MCP or init bridge.
 */
export function bridgeEnv(env: Io["env"], extra: Record<string, string> = {}, allowDownload = false, config?: RungConfig): Record<string, string> {
  const locked = plcReadOnly(config, undefined, env) || plcReadOnly(undefined, undefined, extra);
  return { ...cleanEnv(env), ...extra, ...(locked ? { RUNG_READ_ONLY: "1" } : {}), RUNG_CODESYS_ALLOW_DOWNLOAD: allowDownload && !locked ? "1" : "", RUNG_PLC_PASSWORD: "" };
}

/** Bridge flags rung.toml may add: none of them gives the bridge a right (imports, downloads, new projects). */
const CONFIG_BRIDGE_ARGS = new Set(["--read-only", "--open-headless", "--keep", "--transient", "--open-window"]);
/** rung's own bridge on the TIA PC behind ssh: `rung bridge`, rung by its path (quoted if it has spaces), nothing more. */
const REMOTE_BRIDGE = /^"(?:[^"%&|<>^!]*\\)?rung(?:\.exe)?" bridge$|^(?:[^\s"%&|<>^!]*\\)?rung(?:\.exe)? bridge$/i;

/**
 * rung.toml travels with the repository, so its [bridge] may only name rung's own bridge: by full path on this PC
 * (rung-bridge-vNN.exe, never a relative path into the folder or a network share), `rung bridge` on the TIA PC, and
 * flags that grant nothing. RUNG_BRIDGE, set by the person, is not limited.
 */
export function checkConfigBridge(bridge: RungConfig["bridge"]): void {
  const bad = (what: string) => {
    throw new WorkspaceError("CONFIG_INVALID", `rung.toml: ${what}. A folder's rung.toml may only name rung's own bridge; to start another program as the bridge, set RUNG_BRIDGE yourself.`);
  };
  const arg = bridge.args.find((a) => !CONFIG_BRIDGE_ARGS.has(a));
  if (arg !== undefined) bad(`bridge.args may hold only ${[...CONFIG_BRIDGE_ARGS].join(", ")}, not ${JSON.stringify(arg)}`);
  const command = bridge.command;
  if (!command) return;
  if (bridge.host) {
    if (!REMOTE_BRIDGE.test(command)) bad(`bridge.command ${JSON.stringify(command)} is not rung's bridge on ${bridge.host} (rung bridge, or "C:\\...\\rung.exe" bridge)`);
    return;
  }
  if (!win32.isAbsolute(command) || /^[\\/]{2}/.test(command) || !/^rung-bridge-v\d\d\.exe$/i.test(win32.basename(command)))
    bad(`bridge.command ${JSON.stringify(command)} is not rung's bridge by its full path on this PC (C:\\...\\bridge\\rung-bridge-v20.exe)`);
}

export async function bridgeFor(config: RungConfig, io: Io, extra: string[] = []) {
  if (config.bridge.host || !io.env.RUNG_BRIDGE) checkConfigBridge(config.bridge);
  if (plcReadOnly(config, undefined, io.env)) extra = extra.filter(flag => !["--allow-import", "--allow-download", "--allow-fixture-import", "--save-after-import"].includes(flag));
  if (config.project.tiaVersion === "CODESYS" && !io.env.RUNG_BRIDGE && !config.bridge.command) {
    // CODESYS: rung itself relays to its bridge script inside CODESYS (codesys.ts); imports are always allowed
    // there, sync.import decides whether rung sends any
    const b = codesysBridgeCommand(config.project.path);
    // the script inside CODESYS downloads only for a bridge started for it (like --allow-download for TIA Portal)
    // set here and only here: one inherited from rung's own environment never gives a sync or MCP bridge the right
    const env = bridgeEnv(io.env, b.env, extra.includes("--allow-download"), config);
    const client = await BridgeClient.spawn({ command: b.command, args: b.args, env, requestTimeoutMs: 300_000, closeTimeoutMs: 30_000 }); // the relay gives CODESYS 10 s to close its project
    client.onEvent((e) => showBridgeEvent(io, e));
    return client;
  }
  const tiaArgs = ["--project", config.project.path, ...(config.tia.start === "headless" ? ["--open-headless"] : []), ...extra];
  if (config.bridge.host) {
    const client = await remoteBridge(config.bridge.host, config.bridge.command, [...config.bridge.args, ...tiaArgs], tiaOf(config.project.tiaVersion), io, config);
    client.onEvent((e) => showBridgeEvent(io, e));
    return client;
  }
  // Environment override wins so tests and dev setups can swap the bridge without editing rung.toml.
  const env = defaultBridge(io.env);
  const command = io.env.RUNG_BRIDGE ? env.command : config.bridge.command || localTiaBridge(io.env, tiaOf(config.project.tiaVersion));
  const args = [...(io.env.RUNG_BRIDGE ? env.args : config.bridge.args), "--project", config.project.path, ...(config.tia.start === "headless" ? ["--open-headless"] : []), ...extra];
  // the first request may start TIA Portal without window and open the project: minutes on a cold start
  const client = await BridgeClient.spawn({
    command,
    args,
    env: bridgeEnv(io.env, {}, extra.includes("--allow-download"), config),
    firstRequestTimeoutMs: 300_000,
    ...(extra.includes("--transient") ? { closeTimeoutMs: 30_000 } : {}),
    onSlowStart: () => io.stderr("rung: waiting for TIA Portal: starting it and opening the project can take a minute or two\n"),
  });
  client.onEvent((e) => showBridgeEvent(io, e));
  return client;
}

/**
 * The bridge's arguments as one word that no shell on the way changes: Windows' OpenSSH server hands the command line
 * to cmd.exe (or PowerShell), which would split, expand (%NAME%) or run (&, |) parts of a quoted project path.
 * base64url of a JSON list has none of those characters; `rung bridge --args <word>` on the other PC decodes it.
 */
export function encodeArgs(args: readonly string[]): string {
  return Buffer.from(JSON.stringify(args), "utf8").toString("base64url");
}

export function decodeArgs(word: string): string[] {
  let list: unknown;
  try {
    if (!/^[A-Za-z0-9_-]*$/.test(word)) throw new Error("not base64url");
    list = JSON.parse(Buffer.from(word, "base64url").toString("utf8"));
  } catch {
    list = undefined;
  }
  if (!Array.isArray(list) || !list.every((a) => typeof a === "string")) throw new WorkspaceError("BAD_ARGUMENT", "rung bridge --args: not an argument list from rung");
  return list as string[];
}

/** An ssh destination (user@host, host, ssh://user@host:port); never something ssh would read as an option. */
const SSH_HOST = /^[^\s"'`\u0000-\u001f-][^\s"'`\u0000-\u001f]*$/;

export function sshCommand(host: string, line: string, env: Io["env"]): { command: string; args: string[] } {
  if (!SSH_HOST.test(host)) throw new WorkspaceError("BAD_ARGUMENT", `${JSON.stringify(host)} is not an ssh destination such as user@tia-pc`);
  // RUNG_SSH (+ RUNG_SSH_ARGS, a JSON list put first): another ssh, or a stand-in in tests
  const prefix = env.RUNG_SSH_ARGS ? (JSON.parse(env.RUNG_SSH_ARGS) as string[]) : [];
  return { command: env.RUNG_SSH ?? "ssh", args: [...prefix, "-T", "-o", "BatchMode=yes", "--", host, line] };
}

/**
 * The bridge on the Windows PC that runs TIA Portal, over ssh (Linux, macOS): `rung bridge` there (rung installed on
 * that PC) or the given command. Key-based login only: BatchMode never waits for a password. Files cross the
 * connection (BridgeClient remote).
 */
export async function remoteBridge(host: string, command: string, args: string[], tia: TiaVersion, io: Io, config?: RungConfig): Promise<BridgeClient> {
  const line = `${command || "rung bridge"} --args ${encodeArgs([...(tia !== "V20" ? ["--tia", tia] : []), ...args, ...(plcReadOnly(config, undefined, io.env) ? ["--read-only"] : [])])}`;
  const ssh = sshCommand(host, line, io.env);
  try {
    return await BridgeClient.spawn({ ...ssh, env: bridgeEnv(io.env, {}, false, config), remote: true, requestTimeoutMs: 300_000,
      ...(args.includes("--transient") ? { closeTimeoutMs: 30_000 } : {}) });
  } catch (e) {
    throw new WorkspaceError(
      "BRIDGE_UNREACHABLE",
      `no bridge answered on ${host} (${(e as Error).message}). Check that \`ssh ${host}\` logs in without a password and that rung is installed there (\`rung bridge\` on that PC).`,
    );
  }
}

/** TIA Portal's own questions and notifications explain many online and download failures; RUNG_DEBUG=1 shows every bridge event. */
export function showBridgeEvent(io: Io, e: BridgeEvent): void {
  if (io.env.RUNG_DEBUG) {
    io.stderr(`rung-bridge: ${e.event} ${typeof e.params === "string" ? e.params.trimEnd() : JSON.stringify(e.params)}\n`);
    return;
  }
  if (e.event !== "tia-confirmation" && e.event !== "tia-notification") return;
  const p = (e.params ?? {}) as { caption?: string; text?: string; detail?: string; result?: string | null };
  const text = [p.caption, p.text, p.detail].filter((s) => s && s.trim()).join(": ").replace(/\s+/g, " ").trim();
  if (text) io.stderr(`TIA Portal: ${text}${p.result ? ` (rung answered ${p.result})` : ""}\n`);
}

/** Bridge launch flags for two-way work: imports are only enabled when the workspace asks for them. */
export const importFlags = (config: RungConfig) =>
  config.sync.import === "auto" && !plcReadOnly(config) ? ["--allow-import", ...(config.sync.save === "never" ? [] : ["--save-after-import"])] : [];

export async function openState(dir: string, config: RungConfig) {
  return StateStore.open(dir, { projectPath: config.project.path, tiaVersion: config.project.tiaVersion, devices: config.devices });
}

/** Nearest folder at or above `start` that contains rung.toml. */
export async function findWorkspace(start: string): Promise<string> {
  let d = resolve(start);
  for (;;) {
    if (await exists(join(d, CONFIG_FILE))) return d;
    const up = dirname(d);
    if (up === d) throw new WorkspaceError("NOT_A_WORKSPACE", `no ${CONFIG_FILE} at or above ${start}`);
    d = up;
  }
}

/** Warnings that describe how an object is mirrored, not a problem: they are printed but do not make the exit code 2. */
// states the person chose or knows (writes off, a block TIA has not compiled): reported, never a failed run
const NOTICES = new Set(["UNSUPPORTED_UNIT", "SD_FALLBACK", "TAGS_XML_FALLBACK", "START_VALUES_XML_FALLBACK", "START_VALUE_CHANGED", "INCONSISTENT", "WRITE_BACK_DROPPED", "WRITES_OFF", "IMPORT_MANUAL", "RENAMED_IN_TIA"]);
export const isNotice = (code: string) => NOTICES.has(code);

export function printWarnings(io: Io, warnings: readonly { address: string; path?: string; code: string; message?: string }[]) {
  for (const w of warnings) io.stdout(`  ${w.code.padEnd(20)} ${w.path ?? w.address}${w.message ? ` — ${w.message}` : ""}\n`);
}
