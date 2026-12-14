// SPDX-License-Identifier: BUSL-1.1
import { cmdDiscover } from "./discover.js";
import { cmdRetrieve, cmdUpgrade, olderProjectHint, retrieveArchive } from "./upgrade.js";
import { parseArgs } from "node:util";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, readFile, readdir, rm, writeFile, appendFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONFIG_FILE,
  ENGINEERING_VERSIONS,
  OPENNESS_GROUP_FIX,
  OPENNESS_INSTALL_FIX,
  StateStore,
  WorkspaceError,
  assertPlcWritable,
  plcReadOnly,
  defaultConfig,
  grantWrites,
  loadConfig,
  readWrites,
  revokeWrites,
  saveConfig,
  tiaOpennessVersions,
  tiaPortalVersions,
  windowsInventory,
  writeFileAtomic,
  writesGranted,
  type EngineeringVersion,
  type RungConfig,
} from "@rung/core";
import { BridgeClient, BridgeError } from "@rung/bridge-client";
import { WebApiError } from "@rung/live";
import { OwnerClient, OwnerError, doctor, pull, summarize, writeModelViews, writeTagViews } from "@rung/sync";
import { HINTS, bridgeEnv, bridgeFor, decodeArgs, defaultBridge, exists, fileErrorText, findWorkspace, importFlags, isNotice, localTiaBridge, openState, printWarnings, remoteBridge, type Io } from "./common.js";
import { writeAgentsFile } from "./agents.js";
import { cmdLive, webApiFor } from "./live.js";
import { cmdReview } from "./review.js";
import {cmdTrace} from "./trace.js";
import { cmdHardware } from "./hardware.js";
import { cmdLibrary } from "./library.js";
import { cmdProjectArtifact,cmdSafety } from "./project-artifact.js";
import { brokerReader, startLiveServer } from "./liveServer.js";
import { agentsTemplatePath, bridgeExecutable, installKind, tiaOf, tiaOfProject, type TiaVersion } from "./paths.js";
import { Coverage, requireAssertions, runTests, toJUnit } from "@rung/sim";
import { commandHelp } from "./help.js";
import { githubAnnotations } from "./annotate.js";
import { WorkspaceIndex, assignmentList, nearest } from "@rung/lsp";
import { cmdBackup, cmdConfirmDelete, cmdRename, cmdResolve, cmdRestore, cmdStatus, cmdSync, cmdWatch, cmdWrites } from "./twoway.js";
import { cmdBackupDiff, cmdBackupVerify, cmdPlcBackup, realSteps } from "./plcBackup.js";
import { closePlcLinks, cmdCompare, cmdCompile, cmdConnect, cmdDownload, cmdInterfaces, cmdOnline, cmdOpen, cmdSession, cmdUpload, reportUpload, uploadRequest } from "./plc.js";
import { plcPassword, webApiPrompt } from "./webApiTrust.js";
import { cmdSetup, whitelistStatus } from "./setup.js";
import { cmdSimulate } from "./simulate.js";
import { startDebugAdapter } from "./debug.js";
import { cmdFormat } from "./format.js";
import { behaviourAgainst } from "./behaviour.js";
import { cmdXref } from "./xref.js";
import { cmdWhy } from "./why.js";
import { cmdProgramStatus } from "./program-status.js";
import { cmdImpact } from "./impact.js";
import { cmdLint } from "./lint.js";
import { cmdNew } from "./new.js";
import { cmdSplit } from "./split.js";
import { cmdMergeDriver } from "./mergeDriver.js";
import { cmdCheck } from "./check.js";
import { cmdReport } from "./report.js";
import { cmdCodesysBridge, codesysBridgeCommand } from "./codesys.js";
import { cmdSetupWizard } from "./wizard.js";
import { cmdWho } from "./who.js";
import { assertHuman, cmdGuard, commandAction } from "./guard.js";
import { cmdAgentMode, runAgentCommand } from "./agentMode.js";

export type { Io } from "./common.js";

export const VERSION = "0.3.9";

export const HELP = `rung ${VERSION}: PLC code in your editor, with TIA Portal in step

Usage: rung <command> [options]   (rung <command> --help: its options, an example and its exit codes)

Set up and sync with TIA Portal:
  rung setup [dir] [--dry-run] [-y] [--agents claude,codex,...] [--skills all|a,b] [--editors vscode,zed] [--scope project|global]
             [--platforms tia,twincat,codesys]
                                       set up rung for your agents and editors (asks, shows the plan, then writes)
  rung setup --remove [--agents ...] [--scope project|global] [--dry-run] [-y]
                                       take out what setup wrote for agents (MCP entries, hooks, skills); your own settings stay
  rung setup openness [--grant]        register the bridge in the Openness whitelist (no "Openness access" prompt)
  rung check [--host <ssh-destination>] [--json]  what is installed (TIA, PLCSIM, TwinCAT, CODESYS, editors, agents) and how to get the rest
  rung init [dir] [--project <file.ap20>] [--tia V20] [--device <name>]... [--rebind] [--writes]
  rung init [dir] --from-plc <ip> --project <dir>/<name>/<name>.ap20 [--use <PG/PC interface>] [--mode <mode>] [--number <n>] [--trust-certificate]
                                       a new project from a running PLC (TIA's "Upload device as new station")
  rung init [dir] --new --project <dir>/<name>/<name>.ap20 --cpu <order number> [--device PLC_1]
                                       a new, empty project with one CPU (writes start on: nothing in it is anyone's yet)
  rung init [dir] --host <user@windows-pc> --project <path there>   on Linux or macOS: TIA Portal on another PC, over ssh
  rung bridge [--tia V21] ...          on that Windows PC: the bridge itself (rung starts it over ssh)
  rung pull [dir] [--force] [--verbose]  TIA → files (never overwrites local edits without --force)
  rung writes [on|off] [--dir <ws>]    let this workspace write into its project (off after rung init), or stop it
  rung watch [dir]                     keep syncing; serves CLI, editors and agents (Ctrl+C to stop)
  rung sync [dir]                      one two-way pass (your edits go to TIA Portal once writes are on)
  rung sync [dir] --preview [--json]   what the next pass would send and bring in, with the lines; writes nothing
  rung status [dir]                    edited files not sent yet, conflicts and compile errors (reads the files only)
  rung backup [dir]                    TIA Portal archives the project now (.zap; rung makes one before the first write of each day)
  rung backup --from-plc <ip> --out <new folder> [--tia V21] [--use <PG/PC interface>] [--trust-certificate | --expect-sha256 <hex>] [--no-values]
                                       everything rung can read from a running PLC: upload, archive, text, compare, CPU, alarms, values
  rung backup verify <folder>          the files of a backup still as written (SHA256SUMS); nothing is connected
  rung backup diff <a> <b>             what changed between two backups of a PLC: program files, values, CPU
  rung resolve <file> --ours|--theirs|--merged  finish a conflict: keep your file, take TIA Portal's, or use the one you merged
  rung restore <file>                  TIA Portal's version of one file back (yours is kept in .rung/recovery)
  rung confirm-delete <file|address>... [--force] [--dir <workspace>]   delete in TIA Portal what you deleted here; --force when other blocks still use it
  rung rename <file|name> <new-name> [--dir <workspace>]  rename in TIA Portal; the files that use it follow
  rung compile [dir] [--file <f>]... [--hw | --scratch] [--plc <name>]   compile in TIA Portal; errors point at file lines
  rung session [dir] [--json]           inspect the existing TIA Portal without opening one
  rung session [dir] --release [--save | --discard] close rung's background TIA Portal (discard loses unsaved changes)
  rung open <file> [--save] [--dir <ws>]  open the object's editor in a TIA Portal window
  rung upgrade <project.ap18> [--tia V20] [--timeout <min>]
                                       a project of an older TIA Portal upgraded next to it (<folder>_V20; the original stays)
  rung retrieve <archive.zap20> [--tia V20] [--timeout <min>]
                                       an archive as a project in a folder next to it (rung init --project <archive> does it too)
  rung report [dir]                    versions, this PC and the workspace's shape for a bug report (no code, names, paths or addresses)

Code:
  rung new <fb|fc|ob|db|udt|tags> <name> [--plc <PLC>] [--folder <a/b>] [--returns <type>] [--of <FB>] [--dir <workspace>] [--json]
                                       create an object file offline
  rung split [file]...                  a source with several objects (TIA's Generate source, a library) into one file per object, where rung keeps it
  rung format [dir|file] [--check]     format SCL code as TIA Portal writes it, so a sync and a pull bring it back unchanged
  rung lint [dir] [--file <f>]... [--json] [--max-warnings <n>]  the language server's checks of the files, in the terminal or CI (no TIA Portal); exit 1 on errors or more than n warnings
  rung who <name> [--file <f>] [--json]  who writes and who reads a tag, DB member or variable; where the writer is called from
  rung why <file> <name> [--instance <DB>] [--json]  why a value is what the PLC has now: its writers, their branches and operands
  rung impact <file> [--json]         what an interface change breaks: calls, instance DBs reinitialised, tests
  rung xref <file|plc:object-address> [--json] [--fresh]
                                       TIA Portal's cross-reference of an object: who uses it, HMI and alarms included
                                       a mirrored file or plc: object address, not a physical I/O address such as %Q0.0
                                       (kept while nothing mirrored changed; --fresh asks TIA Portal again)
  rung assignments [dir] [--json]      the assignment list: used inputs, outputs, bit memory, timers, counters; overlaps
  rung views [dir] [--offline]         read-only YAML views of hardware, HMI, technology objects, the project library, software units and SimaticML tag tables
  rung hardware [dir] [--file <patch.yaml|json>] [--apply] [--json]  the device configuration; preview or apply a patch to it
  rung review [base..head] [--base <rev>] [--head <rev>] [--json|--md]  offline change report for the person reviewing it; default: working tree against HEAD
  rung merge-driver %O %A %B %P       git's merge of SCL and tests: declarations and test cases both branches added stay

Tests:
  rung test [dir] [--junit <file>] [--filter <text> | --case <file#n>] [--strict] [--json [--observe]] [--coverage <lcov file>] [--against <git rev>]  run tests/**/*.test.yaml on the offline simulator (SCL, LAD, FBD, STL)
  rung discover [config.yaml | --file <block>] [--against <rev>] [--fresh] [--out <new directory>] [--json]  find the input sequences on which your change behaves differently (default: every FB/FC changed since HEAD)
  rung program-status <file> --capture <cycle.json> --instance <DB> [--why member] [--json]  replay one captured cycle of an SCL FB and compare it with what the PLC had
  rung simulate [dir] [--address 127.0.0.2] [--port 8080] [--cycle 10] [--block <FB/FC>]
                                       a virtual S7-1500: runs the program and answers the Web API (for rung live)

Online:
  rung connect [dir] [--pick] [--json] [--use <PG/PC interface>] [--plc <name>]
                                       find the PLC on the named interface and remember it
  rung connect [dir] --use <PG/PC interface> [--mode <mode>] [--number <n>] [--target <interface>]
                                       save a connection you choose (rung interfaces lists them)
  rung connect [dir] --address <ip> [--plc <name>]          V21: online address in rung.toml; V19/V20: project address in network.yaml
  rung connect [dir] --address <ip> --project-address      use the address in the project (all TIA versions)
  rung interfaces [dir] [--scan --use <PG/PC interface> [--number <n>]] [--plc <name>]
                                       PG/PC interfaces and targets; --scan searches only the named interface
  rung online [dir] [--off|--state] [--plc <name>] [--trust-certificate]  go online / offline, or show the online state
  rung compare [dir] [--json] [--plc <name>] [--trust-certificate]       the project against the PLC (read-only); exit 2 if they differ
  rung download [dir] [--hw|--no-hw] [--no-sw] [--all-blocks] [--allow <q>]... [--no-start] [--yes] [--plc <name>]
                                       list the changes and ask you to type the PLC name before downloading;
                                       cancel when TIA asks for a change you have not allowed (e.g. stop-cpu)
  rung download [dir] --plan [--json] [--plc <name>]        compile and compare without downloading
  rung upload [dir] --ip <address> [--use <PG/PC interface>] [--trust-certificate]  the PLC as a new station of the project (the PLC is only read)
  rung live read <var>... [--dir <ws>] [--device <PLC>] [--transport s7commplus|webapi] [--json]
                                     read values from the PLC (read-only)
  rung live watch --file <block> [--instance <DB>] [--interval 500] [--reconnect-timeout 60] [--json]
                                       monitor a block like TIA Portal: its values every interval (read-only)
  rung live watch --table plc/<PLC>/watch/<table>.xml [--device <PLC>] [--json]  monitor a TIA watch table (read-only)
  rung live watch <var>... [--interval 500] [--json]  these values every interval (read-only)
  rung live diag [--dir <ws>] [--device <PLC>]  CPU diagnostics, and the diagnostic buffer through the Web API
  rung live state --device <PLC> [--json]  CPU mode, cycle time and memory
  rung live alarms --device <PLC> [--lcid 1033] [--stream] [--json]  active alarms and live changes
  rung live trust --device <PLC> [--dir <ws>] [--expect-sha256 <hex>]  show the PLC's certificate and pin it
  rung live modify <name> <SCL-literal> --device <PLC>  change one value on the PLC, after a preview and your confirmation
  rung live run|stop --device <PLC>    put the CPU in RUN or STOP, after a preview and your confirmation
  rung live modify|run|stop --confirm-stdin --json  editor confirmation over private stdin
  rung live watch <block> --native-capture        take program-status samples even under the read-only lock
  rung live watch|alarms --json --parent-stdio  editor stream ends when its parent closes stdin (alarms also needs --stream)
  rung live-server [dir]              the shared live connection; the other live commands start it
  rung trace record <signal>... --device <PLC> --out <new.json> [--duration 60] [--interval 100] [--dir <ws>] [--json]
                                     record PLC signals (read-only; samples, not every cycle)
  rung trace inspect <file.json> [--json]  show a recording
  rung trace import <TIA-long-term.csv> --out <new.json> [--json]  a TIA Portal long-term trace as a recording

Project library, alarm texts, technology objects, safety:
  rung library [dir] [--json]                             the project library's types, versions and GUIDs
  rung library [dir] --file <type.libinfo> [--json]         read an exported type version (V20, V21)
  rung library [dir] --file <type.libinfo> --preview [--device <plc>] [--json]
  rung library [dir] --file <type.libinfo> --apply --expected-revision <sha256> --expected-package-revision <sha256> [--device <plc>] [--json]
  rung library [dir] --type-guid <uuid> --version-guid <uuid> --export <new-dir> [--json]
  rung library [dir] --release --type-guid <uuid> --version-guid <uuid> --number <version> --author <name> --comment <text> (--preview | --apply --expected-revision <sha256>) [--json]
  rung library [dir] --update --type-guid <uuid> --version-guid <default-uuid> --device <plc> (--preview | --apply --expected-revision <sha256>) [--json]
  rung library [dir] --master-copy <name> [--from <block>] --device <plc> (--preview | --apply --expected-revision <sha256>) [--json]
                                                          a master copy of a PLC block (--from), or a new block from a master copy
  rung alarms [dir] --device <plc> (--export <new.xlsx> | --file <edited.xlsx> --preview) [--json]
  rung safety [dir] --device <plc> [--json]                 the safety signature of the offline project (read-only)
  rung technology [dir] --device <plc> --name <object> (--export <new.xml> | --file <edited.xml> --preview) [--json]
  rung alarms|technology [dir] --device <plc> [--name <object>] --file <artifact> --apply --expected-revision <sha256> --expected-artifact-revision <sha256> [--json]

Editors and agents:
  rung lsp [--stdio]                   language server for editors (VS Code, Zed, Neovim)
  rung debug [--stdio]                 debug adapter (DAP) for editors: step through a test case, also backwards
  rung mcp [dir]                       MCP server for coding agents (Claude Code, Codex, Cursor)
  rung agents [dir]                    regenerate the project summary in AGENTS.md
  rung agent-mode [manual|ask|auto|bypass|reset] [--plc <name>] [--actions a,b] [--for 8h] [--json]
                                       show agent permissions; a person changes them in their terminal
  rung doctor [dir] --fixture          round-trip probe; imports over objects (fixture projects only)

Environment:
  RUNG_BRIDGE           path to the bridge, rung-bridge-v<NN>.exe (default: the one that comes with rung)
  RUNG_READ_ONLY        1: refuse every change to the PLC and the project
  RUNG_PLC_PASSWORD     password of a protected CPU (online, compare, download, upload, live)
  RUNG_PLC_HOSTS        approved PLC addresses (and SSH bridge destinations), separated by commas or spaces
  RUNG_PLC_USER         the PLC user, for a CPU with user management
  RUNG_WEBAPI_PASSWORD  password of the PLC web server user for rung live over the Web API
  RUNG_WEBAPI_HOSTS     allowed Web API origins for scripts and MCP, separated by commas
  RUNG_WEBAPI_INSECURE  1: skip Web API certificate verification
  RUNG_WEBAPI_ALLOW_HTTP  1: allow approved Web API hosts over plain HTTP
`;

async function agentsTemplate(project: string): Promise<string> {
  try {
    const path = agentsTemplatePath();
    if (!path) throw new Error("no template");
    const t = await readFile(path, "utf8");
    return t.replace(/^<!--.*?-->\n/, "").replace("{{PROJECT}}", project);
  } catch {
    return `# rung workspace\n\nText mirror of ${project}. Edit files directly; never download to a PLC; .protected.yaml, F- and GRAPH blocks are read-only.\n`;
  }
}

/** `rung bridge [--tia V21] <bridge arguments>`: runs the bridge that comes with rung on this PC, on stdin/stdout. */
async function runBridge(args: string[], io: Io): Promise<number> {
  // over ssh the arguments come as one word (common.ts encodeArgs): no shell on the way splits or expands them
  const at = args.indexOf("--args");
  if (at >= 0) args = [...args.slice(0, at), ...decodeArgs(args[at + 1] ?? ""), ...args.slice(at + 2)];
  let tia: TiaVersion = "V20";
  while (args[0] === "--tia") {
    tia = tiaOf(args[1]);
    args = args.slice(2);
  }
  const own = defaultBridge(io.env);
  const exe = io.env.RUNG_BRIDGE ? own.command : localTiaBridge(io.env, tia);
  const child = spawn(exe, [...own.args, ...args], { stdio: "inherit", windowsHide: true, env: bridgeEnv(io.env, args.includes("--read-only") ? { RUNG_READ_ONLY: "1" } : {}) });
  return await new Promise<number>((done) => {
    child.on("exit", (code) => done(code ?? 1));
    child.on("error", (e) => {
      io.stderr(`rung bridge: ${e.message}\n`);
      done(1);
    });
  });
}

async function cmdInit(dir: string, v: Record<string, unknown>, io: Io): Promise<number> {
  // a downloaded or backed-up project usually comes as an archive: retrieve it next to itself and mirror that
  if (v.project && /\.zap\d+(?:_\d+)?$/i.test(String(v.project))) v = { ...v, project: await retrieveArchive(resolve(io.cwd, String(v.project)), v, io) };
  const older = v.project ? olderProjectHint(String(v.project)) : undefined;
  if (older) throw new WorkspaceError("BAD_ARGUMENT", older);
  const cfgPath = join(dir, CONFIG_FILE);
  if ((await exists(cfgPath)) && !v.rebind) {
    const bound = await loadConfig(dir, { raw: true }).then((c) => c.project.path, () => undefined);
    const same = bound && (!v.project || resolve(io.cwd, String(v.project)).toLowerCase() === resolve(dir, bound).toLowerCase());
    io.stderr(same ? `rung: ${dir} is bound to ${bound} already; rung pull brings it into the files (in a fresh clone too)\n` : `rung: ${cfgPath} already exists (rung init --rebind binds it to another project)\n`);
    return 1;
  }
  // checked before anything starts: --from-plc changes the project, so a bad argument must stop rung before that
  const wanted = v.tia as string | undefined;
  const extension = /\.ap(\d+)(?:_\d+)?$/i.exec(String(v.project ?? ""));
  for (const version of [wanted, extension ? `V${extension[1]}` : undefined]) {
    if (version !== undefined && !ENGINEERING_VERSIONS.includes(version as EngineeringVersion)) throw new WorkspaceError("BAD_ARGUMENT", `unsupported version ${version} (V18, V19, V20, V21 or CODESYS)`);
  }
  // a .project file is CODESYS: rung relays to its bridge script inside CODESYS (codesys.ts)
  const codesys = !!v.project && /\.project$/i.test(String(v.project)) && !io.env.RUNG_BRIDGE;
  // the bridge of the project's own TIA Portal opens it: a .ap19 needs V19's Openness
  const projectVersion = v.project ? tiaOfProject(String(v.project)) : undefined;
  if (projectVersion && wanted && wanted !== projectVersion)
    throw new WorkspaceError("BAD_ARGUMENT", `This project needs TIA Portal ${projectVersion}. Run rung init again without --tia.`);
  const opener = tiaOf(wanted ?? projectVersion);
  const bridge = codesys
    ? codesysBridgeCommand(resolve(io.cwd, String(v.project)))
    : io.env.RUNG_BRIDGE
      ? defaultBridge(io.env)
      : { command: "", args: [] }; // the bridge that comes with rung, looked up below when it starts here
  // with an explicit project the bridge may open it in the background when no TIA Portal has it open
  // --from-plc: a new project, and the running PLC uploaded into it as its station
  const fromPlc = v["from-plc"] === undefined ? undefined : uploadRequest(String(v["from-plc"]), v);
  if (fromPlc && (codesys || !v.project)) throw new WorkspaceError("BAD_ARGUMENT", "rung init --from-plc needs --project <folder>/<name>/<name>.ap20, where the new TIA Portal project goes");
  // under the read-only lock the upload may only go into a project this run creates: the bridge refuses everything else
  const locked = !!fromPlc && !!plcReadOnly(await loadConfig(dir, { raw: true }).catch(() => undefined), undefined, io.env);
  if (locked && (await exists(resolve(io.cwd, String(v.project)))))
    throw new WorkspaceError("PLC_READ_ONLY", `under the read-only lock rung init --from-plc only creates a new project, and ${String(v.project)} exists`);
  // --new: an empty project with one CPU, made by this command; writes start on, since nothing in it is anyone's yet
  const fresh = !!v.new;
  if (fresh && (fromPlc || codesys || v.host !== undefined || !v.project || !/\.ap\d\d$/i.test(String(v.project)) || !v.cpu))
    throw new WorkspaceError("BAD_ARGUMENT", "rung init --new needs --project <new folder>/<name>/<name>.ap20 and --cpu <order number>, such as 6ES7 516-3AN02-0AB0");
  if (fresh && (await exists(resolve(io.cwd, String(v.project))))) throw new WorkspaceError("BAD_ARGUMENT", `${String(v.project)} exists; rung init --new makes a new project (rung init --project binds an existing one)`);
  const newDevice = ((v.device as string[] | undefined) ?? [])[0];
  const create = fromPlc
    ? ["--create-project", "--allow-import", ...(locked ? ["--scratch-upload"] : [])]
    : fresh
      ? ["--create-project", "--new-cpu", String(v.cpu), ...(newDevice ? ["--new-device", newDevice] : [])]
      : [];
  const args = codesys ? bridge.args : [...bridge.args, ...(v.project ? ["--project", String(v.project), "--open-headless", ...create] : [])];
  // --host: TIA Portal runs on another PC (this one is Linux or macOS); the bridge starts there over ssh
  const host = v.host as string | undefined;
  if (host && (codesys || !v.project)) throw new WorkspaceError("BAD_ARGUMENT", "rung init --host needs --project <path of the project on that PC>");
  if (!host && !codesys && !io.env.RUNG_BRIDGE && process.platform === "win32") {
    const inventory = await windowsInventory();
    const installed = tiaPortalVersions(inventory);
    const openness = tiaOpennessVersions(inventory, existsSync);
    if (v.project && installed.includes(opener) && !openness.includes(opener))
      throw new BridgeError("OPENNESS_MISSING", `TIA Portal ${opener} Openness is missing. ${OPENNESS_INSTALL_FIX}`);
    if (v.project && installed.length && !installed.includes(opener) && !openness.includes(opener))
      throw new BridgeError("TIA_VERSION_MISSING", `Install TIA Portal ${opener} with Openness to open this project.`);
    if (inventory?.inOpennessGroup === false) throw new BridgeError("OPENNESS_GROUP", OPENNESS_GROUP_FIX);
  }
  const password = fromPlc && await plcPassword(dir, fromPlc.address, io.env, webApiPrompt(io), host);
  const client = host
    ? await remoteBridge(host, "", args.slice(bridge.args.length), opener, io)
    : await BridgeClient.spawn({
        command: bridge.command || localTiaBridge(io.env, opener),
        args,
        env: bridgeEnv(io.env, "env" in bridge ? ((bridge.env ?? {}) as Record<string, string>) : {}),
        ...(codesys ? { closeTimeoutMs: 30_000 } : {}),
        // opening the project in a TIA Portal without window: minutes on a cold start, as for every other command
        firstRequestTimeoutMs: 300_000,
        onSlowStart: () => io.stderr("rung: waiting for TIA Portal: starting it and opening the project can take a minute or two\n"),
      });
  try {
    let info = await client.projectInfo();
    const tia = wanted ?? info.tiaVersion;
    if (!ENGINEERING_VERSIONS.includes(tia as EngineeringVersion)) throw new WorkspaceError("BAD_ARGUMENT", `unsupported version ${tia} (V18, V19, V20, V21 or CODESYS)`);
    if (tia !== info.tiaVersion) throw new WorkspaceError("BAD_ARGUMENT", `--tia ${tia} does not match: ${info.path} is open in TIA Portal ${info.tiaVersion}`);
    const devices = (v.device as string[] | undefined) ?? [];
    const checkDevices = () => {
      for (const d of devices) if (!info.devices.includes(d)) throw new WorkspaceError("BAD_ARGUMENT", `device ${d} not in project (${info.devices.join(", ")})`);
    };
    // a device named with --from-plc may be the one the upload brings; otherwise it must be there already
    if (!fromPlc) checkDevices();
    if (fromPlc) {
      io.stderr(`reading the station at ${fromPlc.address} into ${info.path} (the PLC is only read) …\n`);
      const code = reportUpload(io, await client.upload({ ...fromPlc, ...(password ? { password } : {}) }), fromPlc.address);
      if (code !== 0) return code;
      info = await client.projectInfo();
      checkDevices();
    }
    // On --rebind keep the user's sync/bridge settings; only the binding changes, and the bridge runs where the
    // project was just looked at: on --host, or here when no --host was given
    const previous = v.rebind && (await exists(cfgPath)) ? await loadConfig(dir, { raw: true }).catch(() => undefined) : undefined;
    const rebound = previous && (({ host: _old, ...rest }) => (host ? { ...rest, host } : rest))(previous.bridge);
    const config = previous
      ? { ...previous, project: { path: info.path, tiaVersion: tia as EngineeringVersion }, devices, bridge: rebound! }
      : // the bridge that comes with rung is found at run time; only an explicit RUNG_BRIDGE is written down
        { ...defaultConfig(info.path, tia as EngineeringVersion, io.env.RUNG_BRIDGE ? bridge.command : "", devices), bridge: host ? { command: "", args: [], host } : io.env.RUNG_BRIDGE ? { command: bridge.command, args: bridge.args } : { command: "", args: [] } };
    // Appending to a link could change another file. Check before creating the binding or a write grant.
    const gi = join(dir, ".gitignore");
    const entry = await lstat(gi).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
      return undefined;
    });
    if (entry && (!entry.isFile() || entry.nlink > 1))
      throw new WorkspaceError("BAD_ARGUMENT", `rung init needs a regular, unlinked file at ${gi}`);
    const current = entry ? await readFile(gi, "utf8") : "";
    // The support files come before the binding: when one cannot be written nothing is bound yet, and a retry finds
    // the lines already there.
    // .rung/ is machine state; a conflict's helper files are not part of the project either
    const ignore = [".rung/", "*.conflict", "*.tia"].filter((l) => !current.split(/\r?\n/).includes(l));
    if (ignore.length) await appendFile(gi, (current && !current.endsWith("\n") ? "\n" : "") + ignore.join("\n") + "\n");
    // git for Windows checks text out with CRLF by default; the files stay as TIA Portal's export writes them
    const ga = join(dir, ".gitattributes");
    // rung's merge of SCL and tests (git config merge.rung.driver "rung merge-driver %O %A %B %P"); without that
    // setting git merges these files as text, as before
    if (!(await exists(ga))) await writeFile(ga, "* text=auto eol=lf\n*.scl merge=rung\n*.db merge=rung\n*.udt merge=rung\n*.test.yaml merge=rung\n");
    if (!(await exists(join(dir, "AGENTS.md")))) await writeFile(join(dir, "AGENTS.md"), await agentsTemplate(info.path));
    // Take the state lock before touching rung.toml so config and state never disagree about the binding.
    // devices = [] means "all PLCs" and is stored as such, so adding a PLC later does not break the binding.
    const state = await StateStore.open(dir, { projectPath: info.path, tiaVersion: tia, devices }, { rebind: !!v.rebind });
    // state.json is written last: when a step before it fails, rung.toml and the grant go back to what they were
    const oldConfig = await readFile(cfgPath).catch(() => undefined);
    const oldGrant = await readWrites(dir);
    try {
      // A grant survives only a rebind to the same project and host. Otherwise going
      // back to a previous binding could silently turn writes on again.
      if (oldGrant && (!previous || !writesGranted(oldGrant, previous) || !writesGranted(oldGrant, config))) await revokeWrites(dir);
      if (v.writes || fresh) await grantWrites(dir, config);
      await saveConfig(dir, config);
      await state.flush();
    } catch (e) {
      await (oldConfig ? writeFileAtomic(cfgPath, oldConfig) : rm(cfgPath, { force: true })).catch(() => undefined);
      await (oldGrant
        ? grantWrites(dir, { project: { path: oldGrant.project }, bridge: { host: oldGrant.host } } as Pick<RungConfig, "project" | "bridge">, new Date(oldGrant.since))
        : v.writes || fresh ? revokeWrites(dir) : Promise.resolve()
      ).catch(() => undefined);
      await state.discard();
      throw e;
    } finally {
      await state.close();
    }
    io.stdout(`Bound ${dir} to ${info.path} (${tia}, devices: ${(devices.length ? devices : info.devices).join(", ")}).\n`);
    const writing = config.sync.import === "auto" && writesGranted(await readWrites(dir), config);
    if (writing) io.stdout(`Writes to TIA Portal are on for ${config.project.path}; rung writes off stops them.\n`);
    io.stdout("Next: rung pull\n");
    // TIA Portal makes Main in LAD; in a project of SCL it is replaced, not converted
    if (fresh) io.stdout("Main comes in LAD (blocks/Main.xml). For Main in SCL: write blocks/Main.scl, delete Main.xml, rung confirm-delete it, then rung sync\n");
    return 0;
  } finally {
    await client.close();
  }
}

async function cmdPull(dir: string, v: Record<string, unknown>, io: Io): Promise<number> {
  const config = await loadConfig(dir);
  // rung watch owns the workspace and brings TIA Portal's changes in by itself
  const owner = await OwnerClient.connect(dir);
  if (owner) {
    owner.close();
    io.stderr("rung: rung watch runs in this workspace and already brings TIA Portal's changes in; rung pull is not needed while it runs (Ctrl+C there stops it)\n");
    return 1;
  }
  // the lock before the bridge: a workspace another rung process holds fails before a TIA Portal starts for nothing
  const state = await openState(dir, config);
  try {
    const client = await bridgeFor(config, io);
    try {
      let last = 0;
      // progress only for a person at a terminal: in a log or a task's output, carriage returns pile up on one line
      const live = !!process.stderr.isTTY;
      const report = await pull(dir, client, state, {
        config,
        force: !!v.force,
        onProgress: (done, total) => {
          if (!live) return;
          const pct = Math.floor((done / Math.max(total, 1)) * 100);
          if (pct >= last + 10 || done === total) {
            last = pct;
            io.stderr(`\r  ${done}/${total} objects`);
          }
        },
      });
      if (live) io.stderr("\n");
      // one line, as rung sync prints it
      io.stdout(`exported ${report.exported}  unchanged ${report.unchanged}  removed ${report.removed}  read-only ${report.readOnly}  warnings ${report.warnings.length}\n`);
      // a notice already shown on the last pull (a block kept as XML, one TIA has not compiled) is counted, not repeated
      const seenFile = join(dir, ".rung", "notices.json");
      // a cache, nothing more: unreadable or cut short, every notice is simply new again
      const seen = new Set<string>(await readFile(seenFile, "utf8").then((t) => (JSON.parse(t) as string[]).filter((x) => typeof x === "string")).catch(() => []));
      const key = (w: { address: string; code: string; message?: string }) => `${w.address}\t${w.code}\t${w.message ?? ""}`;
      const known = v.verbose ? [] : report.warnings.filter((w) => isNotice(w.code) && seen.has(key(w)));
      printWarnings(io, report.warnings.filter((w) => !known.includes(w)));
      if (known.length) io.stdout(`  (${known.length} notice${known.length === 1 ? "" : "s"} as on the last pull: ${[...new Set(known.map((w) => w.code))].join(", ")}; rung pull --verbose shows them)\n`);
      await writeFileAtomic(seenFile, JSON.stringify(report.warnings.filter((w) => isNotice(w.code)).map(key))).catch(() => undefined);
      for (const o of report.overwritten) io.stdout(`overwrote your edit of ${o.path} with TIA Portal's version; yours is kept in ${o.copy}\n`);
      await writeAgentsFile(dir, config.project.path, await agentsTemplate(config.project.path)).catch(() => undefined);
      return report.warnings.some((w) => !isNotice(w.code)) ? 2 : 0;
    } finally {
      await client.close();
    }
  } finally {
    await state.close();
  }
}

async function cmdDoctor(dir: string, v: Record<string, unknown>, io: Io): Promise<number> {
  if (!v.fixture) {
    io.stderr("rung: doctor imports over objects and is only allowed on generated fixture projects; pass --fixture\n");
    return 1;
  }
  const config = await loadConfig(dir);
  // doctor imports over every object; running next to rung watch makes both fail. Take the state lock.
  const state = await openState(dir, config);
  const client = await bridgeFor(config, io, ["--allow-fixture-import"]);
  try {
    const rows = await doctor(dir, client, {
      devices: config.devices.length ? config.devices : undefined,
      onProgress: (done, total, address) => io.stderr(`\r  ${done}/${total} ${address.length > 60 ? "…" + address.slice(-59) : address.padEnd(60)}`),
    });
    io.stderr("\n");
    await writeFileAtomic(join(dir, ".rung", "doctor-report.json"), JSON.stringify(rows, null, 2) + "\n");
    for (const r of rows) {
      const verdict = r.skipped ? `skipped (${r.skipped})` : r.error ? `ERROR ${r.error}` : r.pass1Equal ? "fixed point" : r.pass2Equal ? "converges on pass 2" : "NEVER converges";
      io.stdout(`${(r.form || "-").padEnd(15)} ${verdict.padEnd(22)} ${r.address}\n`);
    }
    io.stdout("\nform            pass1  pass2  never  errors\n");
    for (const [form, s] of Object.entries(summarize(rows)))
      io.stdout(`${form.padEnd(15)} ${String(s.pass1).padStart(5)}  ${String(s.pass2).padStart(5)}  ${String(s.never).padStart(5)}  ${String(s.errors).padStart(6)}\n`);
    return rows.some((r) => !r.skipped && (r.error || !r.pass2Equal)) ? 2 : 0;
  } finally {
    await client.close();
    await state.close();
  }
}

/**
 * rung lsp and rung mcp typed in a terminal wait silently for an editor or an agent: one line on stderr says so
 * (stdout is the protocol). A program that starts them passes pipes, not a terminal, and sees nothing.
 */
export function serverNote(cmd: string, terminal: boolean): string | undefined {
  if (!terminal) return undefined;
  if (cmd === "lsp") return "rung lsp is the language server your editor starts (rung setup --editors sets that up); it now waits for an editor on stdin, Ctrl+C stops it\n";
  if (cmd === "debug") return "rung debug is the debug adapter your editor starts for a test case; it now waits for an editor on stdin, Ctrl+C stops it\n";
  if (cmd === "mcp") return "rung mcp is the MCP server an AI agent starts (rung setup --agents sets that up); it now waits for an agent on stdin, Ctrl+C stops it\n";
  return undefined;
}

/** rung init has no rung.toml yet: what to do next is about the project it was given, or should be given. */
function initHint(code: string, project: boolean): string | undefined {
  if (code === "NO_PROJECT" && project) return "Check that the full path points to your TIA Portal project file.";
  if (code === "NO_PROJECT" || code === "TIA_NOT_RUNNING") return 'Run rung init --project "<path to your TIA Portal project file>".';
  return undefined;
}

/** Options and positionals (after the command) each command takes: anything else is a typo worth stopping for. */
export const COMMANDS: Record<string, { options: string[]; positionals: number }> = {
  "agent-mode": { options: ["dir", "plc", "actions", "for", "json"], positionals: 1 },
  setup: { options: ["dry-run", "yes", "agents", "skills", "editors", "platforms", "scope", "grant", "remove"], positionals: 1 },
  check: { options: ["host", "json"], positionals: 0 },
  report: { options: [], positionals: 1 },
  format: { options: ["check"], positionals: 1 },
  xref: { options: ["json", "fresh"], positionals: 1 },
  why: { options: ["instance", "json"], positionals: 2 },
  "program-status": { options: ["capture", "instance", "json", "why"], positionals: 1 },
  impact: { options: ["json"], positionals: 1 },
  lint: { options: ["file", "json", "max-warnings"], positionals: 1 },
  new: { options: ["plc", "folder", "returns", "of", "dir", "json"], positionals: 2 },
  split: { options: [], positionals: Infinity },
  review: { options: ["base", "head", "json", "md"], positionals: 1 },
  "merge-driver": { options: [], positionals: 4 },
  init: { options: ["project", "tia", "device", "rebind", "new", "cpu", "from-plc", "use", "mode", "number", "host", "writes", "trust-certificate"], positionals: 1 },
  writes: { options: ["dir"], positionals: 1 },
  backup: { options: ["from-plc", "out", "tia", "use", "mode", "number", "trust-certificate", "expect-sha256", "no-values", "device"], positionals: 3 },
  pull: { options: ["force", "verbose"], positionals: 1 },
  sync: { options: ["preview", "json"], positionals: 1 },
  watch: { options: [], positionals: 1 },
  status: { options: [], positionals: 1 },
  resolve: { options: ["ours", "theirs", "merged"], positionals: 1 },
  restore: { options: [], positionals: 1 },
  "confirm-delete": { options: ["dir", "force"], positionals: Infinity },
  rename: { options: ["dir"], positionals: 2 },
  test: { options: ["junit", "filter", "case", "json", "coverage", "observe", "against", "strict"], positionals: 1 },
  discover: { options: ["against", "out", "json", "file", "fresh"], positionals: 1 },
  live: { options: ["dir", "device", "transport", "file", "table", "instance", "json", "interval", "confirm-stdin", "parent-stdio", "lcid", "stream", "native-capture", "expect-sha256", "reconnect-timeout"], positionals: Infinity },
  "live-server": { options: [], positionals: 1 },
  trace:{options:["device","out","duration","interval","dir","json","parent-stdio"],positionals:Infinity},
  views: { options: ["offline"], positionals: 1 },
  agents: { options: [], positionals: 1 },
  mcp: { options: [], positionals: 1 },
  lsp: { options: ["stdio"], positionals: 0 },
  debug: { options: ["stdio"], positionals: 0 },
  doctor: { options: ["fixture"], positionals: 1 },
  compile: { options: ["file", "hw", "scratch", "plc"], positionals: 1 },
  online: { options: ["off", "state", "plc", "trust-certificate"], positionals: 1 },
  compare: { options: ["json", "plc", "trust-certificate"], positionals: 1 },
  connect: { options: ["pick", "json", "plc", "use", "mode", "number", "target", "address", "project-address"], positionals: 1 },
  interfaces: { options: ["scan", "use", "number", "plc"], positionals: 1 },
  download: { options: ["hw", "no-hw", "no-sw", "all-blocks", "allow", "no-start", "yes", "plc", "plan", "json"], positionals: 1 },
  open: { options: ["dir", "save"], positionals: 1 },
  session: { options: ["release", "save", "discard", "json"], positionals: 1 },
  hardware: { options: ["file", "apply", "json","expected-artifact-revision"], positionals: 1 },
  library: { options: ["file", "json", "type-guid", "version-guid", "export", "preview", "device", "apply", "expected-revision", "expected-package-revision", "release", "update", "number", "author", "comment", "master-copy", "from"], positionals: 1 },
  alarms:{options:["device","export","file","preview","apply","expected-revision","expected-artifact-revision","json"],positionals:1},
  safety:{options:["device","json"],positionals:1},
  technology:{options:["device","name","export","file","preview","apply","expected-revision","expected-artifact-revision","json"],positionals:1},
  simulate: { options: ["address", "port", "cycle", "block"], positionals: 1 },
  "codesys-bridge": { options: ["project"], positionals: 0 },
  assignments: { options: ["json"], positionals: 1 },
  who: { options: ["file", "json", "dir"], positionals: 1 },
  upload: { options: ["ip", "use", "mode", "number", "trust-certificate"], positionals: 1 },
  upgrade: { options: ["tia", "timeout", "json"], positionals: 1 },
  retrieve: { options: ["tia", "timeout", "json"], positionals: 1 },
};

/** Why these arguments do not fit the command, or undefined. */
function misuse(cmd: string, v: Record<string, unknown>, positionals: string[]): string | undefined {
  const spec = COMMANDS[cmd];
  if (!spec) return undefined;
  const stray = Object.keys(v).filter((k) => v[k] !== undefined && k !== "help" && !spec.options.includes(k));
  const near = stray.length === 1 ? nearest(stray[0]!, spec.options) : undefined;
  if (stray.length) return `rung ${cmd} has no ${stray.map((s) => "--" + s).join(", ")}${near ? `; did you mean --${near}?` : ""}`;
  const extra = positionals.slice(1 + spec.positionals);
  if (extra.length) return `rung ${cmd} takes ${spec.positionals === 0 ? "no arguments" : spec.positionals === 1 ? "one argument" : `${spec.positionals} arguments`}; unexpected: ${extra.join(" ")}`;
  // compile --hw compiles the hardware only: the files it was given would be left out without a word
  const exclusive = [["ours", "theirs", "merged"], ["hw", "no-hw"], ["off", "state"], ["hw", "file"], ["hw", "scratch"]].map((g) => g.filter((k) => v[k]));
  const both = exclusive.find((g) => g.length > 1);
  if (both) return `${both.map((s) => "--" + s).join(" and ")} exclude each other`;
  return undefined;
}

export async function main(argv: string[], io: Io): Promise<number> {
  return runAgentCommand(argv, io, () => mainCommand(argv, io));
}

async function mainCommand(argv: string[], io: Io): Promise<number> {
  if (argv[0] === "guard") return cmdGuard(argv.slice(1), io);
  // git's habit: `rung help [command]` and `rung version`
  if (argv[0] === "help") argv = [...argv.slice(1, 2), "--help"];
  else if (argv[0] === "version" && argv.length === 1) argv = ["--version"];
  // the Windows end of a workspace on Linux or macOS (rung over ssh): the bridge itself, its arguments untouched
  if (argv[0] === "bridge") {
    if (argv.includes("--help") || argv.includes("-h")) {
      io.stdout(commandHelp("bridge", ["tia", "args"], HELP));
      return 0;
    }
    return runBridge(argv.slice(1), io);
  }
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        folder: { type: "string" },
        returns: { type: "string" },
        of: { type: "string" },
        help: { type: "boolean", short: "h" },
        base: { type: "string" },
        head: { type: "string" },
        md: { type: "boolean" },
        version: { type: "boolean", short: "v" },
        project: { type: "string" },
        tia: { type: "string" },
        device: { type: "string", multiple: true },
        rebind: { type: "boolean" },
        check: { type: "boolean" },
      fresh: { type: "boolean" },
      save: { type: "boolean" },
        release: { type: "boolean" },
        "master-copy": { type: "string" },
        from: { type: "string" },
        discard: { type: "boolean" },
        update: { type: "boolean" },
        name: { type:"string" },
        "expected-artifact-revision":{type:"string"},
        force: { type: "boolean" },
        verbose: { type: "boolean" },
        fixture: { type: "boolean" },
        ours: { type: "boolean" },
        theirs: { type: "boolean" },
        merged: { type: "boolean" },
        dir: { type: "string" },
        stdio: { type: "boolean" },
        offline: { type: "boolean" },
        junit: { type: "string" },
        coverage: { type: "string" },
        against: { type: "string" },
        observe: { type: "boolean" },
        "max-warnings": { type: "string" },
        strict: { type: "boolean" },
        capture: { type: "string" },
        why: { type: "string" },
        filter: { type: "string" },
        case: { type: "string" },
        hw: { type: "boolean" },
        scratch: { type: "boolean" },
        "no-hw": { type: "boolean" },
        "no-sw": { type: "boolean" },
        "all-blocks": { type: "boolean" },
        "no-start": { type: "boolean" },
        allow: { type: "string", multiple: true },
        yes: { type: "boolean", short: "y" },
        plc: { type: "string" },
        actions: { type: "string" },
        for: { type: "string" },
        file: { type: "string", multiple: true },
        off: { type: "boolean" },
        "trust-certificate": { type: "boolean" },
        state: { type: "boolean" },
        scan: { type: "boolean" },
        plan: { type: "boolean" },
        grant: { type: "boolean" },
        remove: { type: "boolean" },
        agents: { type: "string" },
        skills: { type: "string" },
        editors: { type: "string" },
        platforms: { type: "string" },
        scope: { type: "string" },
        "dry-run": { type: "boolean" },
        pick: { type: "boolean" },
        address: { type: "string" },
        "project-address": { type: "boolean" },
        port: { type: "string" },
        cycle: { type: "string" },
        block: { type: "string" },
        json: { type: "boolean" },
        "confirm-stdin": { type: "boolean" },
        "native-capture": { type: "boolean" },
        "expect-sha256": { type: "string" },
        "no-values": { type: "boolean" },
        "reconnect-timeout": { type: "string" },
        "parent-stdio": { type: "boolean" },
        lcid: { type: "string" },
        stream: { type: "boolean" },
        use: { type: "string" },
        mode: { type: "string" },
        number: { type: "string" },
        target: { type: "string" },
        instance: { type: "string" },
        table: { type: "string" },
        interval: { type: "string" },
        out:{type:"string"},
        duration:{type:"string"},
        timeout: { type: "string" },
        transport: { type: "string" },
        ip: { type: "string" },
        "from-plc": { type: "string" },
        new: { type: "boolean" },
        cpu: { type: "string" },
        host: { type: "string" },
        writes: { type: "boolean" },
        preview: { type: "boolean" },
        apply: { type: "boolean" },
        "type-guid": { type: "string" },
        "version-guid": { type: "string" },
        "expected-revision": { type: "string" },
        "expected-package-revision": { type: "string" },
        export: { type: "string" },
        author: { type: "string" },
        comment: { type: "string" },
      },
    });
  } catch (e) {
    // an option no command has (--dryrun): the command's option it most likely meant
    const unknown = (e as { code?: string }).code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" ? /'(-[^']*)'/.exec((e as Error).message)?.[1] : undefined;
    if (unknown === undefined) {
      io.stderr(`rung: ${(e as Error).message}\n`);
      return 1;
    }
    const cmd = argv.find((a) => !a.startsWith("-"));
    const spec = cmd ? COMMANDS[cmd] : undefined;
    const near = nearest(unknown.replace(/^-+/, "").replace(/=.*$/, ""), new Set([...(spec ? spec.options : Object.values(COMMANDS).flatMap((c) => c.options)), "help", "version"]));
    io.stderr(`rung: ${spec ? `rung ${cmd} has no ${unknown}` : `unknown option ${unknown}`}${near ? `; did you mean --${near}?` : ""} (rung ${spec ? `${cmd} ` : ""}--help)\n`);
    return 1;
  }
  const { values: v, positionals } = parsed;
  if (v.version) {
    io.stdout(`rung ${VERSION}\n`);
    return 0;
  }
  const [cmd, target] = positionals;
  if (v.help || !cmd) {
    if (cmd && !COMMANDS[cmd]) {
      const near = nearest(cmd, Object.keys(COMMANDS).filter((c) => c !== "codesys-bridge"));
      io.stderr(`rung: unknown command ${cmd}${near ? ` (did you mean rung ${near}?)` : ""}; rung --help lists the commands\n`);
      return 1;
    }
    io.stdout(cmd ? commandHelp(cmd, COMMANDS[cmd]!.options, HELP) : HELP);
    return cmd || v.help ? 0 : 1;
  }
  const wrong = misuse(cmd, v, positionals);
  if (wrong) {
    io.stderr(`rung: ${wrong} (rung ${cmd} --help)\n`);
    return 1;
  }
  const note = serverNote(cmd, !!process.stdin.isTTY);
  if (note) io.stderr(note);
  if (cmd === "debug") {
    await startDebugAdapter(io);
    process.stdin.destroy(); // the editor disconnected: nothing keeps rung debug alive
    setTimeout(() => process.exit(0), 200).unref(); // and should anything still hold the process, it ends anyway
    return 0;
  }
  // the language server and the MCP server load their protocol libraries only for their own command
  if (cmd === "lsp") {
    (await import("./lsp.js")).startLsp(io);
    await new Promise<void>(() => {}); // runs until the editor closes the connection
  }
  const dir = resolve(io.cwd, cmd === "live"||cmd==="trace" ? ((v.dir as string | undefined) ?? ".") : (target ?? "."));
  // a --json command that fails before it printed its result still answers in JSON: { "error": { code, message } }
  let answered = false;
  if (v.json) {
    const stdout = io.stdout;
    io = { ...io, stdout: (s) => { answered = true; stdout(s); } };
  }
  const jsonError = (code: string, message: string, details?: Record<string, unknown>) => {
    if (v.json && !answered) io.stdout(JSON.stringify({ error: { code, message, ...(details ? { details } : {}) } }, null, 2) + "\n");
  };
  try {
    if (commandAction(positionals, argv)) assertHuman(io.env, commandAction(positionals, argv));
    const mutating = ["download", "upload", "confirm-delete", "rename"].includes(cmd)
      || cmd === "writes" && target === "on" || cmd === "sync" && !v.preview
      || ["hardware", "library", "alarms", "technology"].includes(cmd) && !!v.apply
      || cmd === "connect" && !!v.address || cmd === "doctor" && !!v.fixture
      || cmd === "live" && ["modify", "run", "stop"].includes(target ?? "");
    if (mutating) {
      assertPlcWritable(undefined, undefined, io.env);
      const start = ["rename", "confirm-delete", "writes"].includes(cmd) ? resolve(io.cwd, (v.dir as string | undefined) ?? ".") : dir;
      const ws = await findWorkspace(start).catch(error => { if (error instanceof WorkspaceError && error.code === "NOT_A_WORKSPACE") return undefined; throw error; });
      const config = ws ? await loadConfig(ws, { raw: true }) : undefined;
      assertPlcWritable(config, (v.plc as string | undefined) ?? (v.device as string[] | undefined)?.[0], io.env);
    }
    switch (cmd) {
      case "agent-mode":
        return await cmdAgentMode(resolve(io.cwd, v.dir ?? "."), target, { plc: v.plc, actions: v.actions, for: v.for, json: !!v.json }, io);
      case "review":
        return await cmdReview(target, { base: v.base, head: v.head, json: !!v.json, md: !!v.md }, io);
      case "trace":
        if((v.device?.length??0)>1)throw new WorkspaceError("BAD_ARGUMENT","Trace requires one --device");
        return await cmdTrace(dir,target,positionals.slice(2),io,{device:v.device?.[0],out:v.out,duration:v.duration,interval:v.interval,json:!!v.json,parentStdio:!!v["parent-stdio"]});
      case "hardware":
        return await cmdHardware(dir, v.file as string[] | undefined, !!v.json, io, !!v.apply,v["expected-artifact-revision"]);
      case "safety":
        if(v.device?.length!==1)throw new WorkspaceError("BAD_ARGUMENT","Safety observation requires one --device");
        return await cmdSafety(dir,v.device[0]!,io,!!v.json);
      case "alarms":
      case "technology":
        if(v.device?.length!==1)throw new WorkspaceError("BAD_ARGUMENT","Name one PLC with --device");
        return await cmdProjectArtifact(cmd,dir,io,{device:v.device[0],name:v.name,exportPath:v.export,files:v.file as string[]|undefined,preview:!!v.preview,apply:!!v.apply,expectedRevision:v["expected-revision"],expectedArtifactRevision:v["expected-artifact-revision"],json:!!v.json});
      case "library":
        if ((v.device?.length ?? 0) > 1) throw new WorkspaceError("BAD_ARGUMENT", "Library import preview accepts one --device");
        return await cmdLibrary(dir, v.file as string[] | undefined, !!v.json, io, {
          typeGuid: v["type-guid"], versionGuid: v["version-guid"], exportDir: v.export,
          preview: !!v.preview, device: v.device?.[0],
          apply: !!v.apply, expectedRevision: v["expected-revision"], expectedPackageRevision: v["expected-package-revision"],
          release: !!v.release, update: !!v.update, number: v.number, author: v.author, comment: v.comment,
          masterCopy: v["master-copy"], from: v.from,
        });
      case "live-server": {
        await startLiveServer(dir, io.env);
        return 0;
      }
      case "session":
        return await cmdSession(dir, v, io);
      case "discover": {
        try {
          if ((v.file?.length ?? 0) > 1) throw new Error("Discovery takes one source file");
          return await cmdDiscover(target, { against: v.against as string | undefined, out: v.out as string | undefined, json: !!v.json, file: v.file?.[0], fresh: !!v.fresh }, io);
        }
        catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          if (v.json) io.stdout(JSON.stringify({ status: "unavailable", reason }) + "\n");
          else io.stderr(`rung discover: ${reason}\n`);
          return 1;
        }
      }
      case "test": {
        // TwinCAT / plain IEC ST folders have no rung.toml: the given folder is the workspace.
        const ws = await findWorkspace(dir).catch(() => dir);
        const index = new WorkspaceIndex();
        await index.load(ws);
        // --case tests/x.test.yaml#2: exactly that case (editors run the case under the cursor)
        const sel = v.case as string | undefined;
        const m = sel ? /^(.+)#(\d+)$/.exec(sel) : undefined;
        // --against HEAD~1: the same scenarios on the code then and now; what behaves differently
        if (v.against) {
          try {
            const b = await behaviourAgainst(ws, index, String(v.against), v.filter as string | undefined);
            io.stdout(v.json ? JSON.stringify({ against: String(v.against), cases: b.cases, divergences: b.divergences, observation: b.observation }, null, 2) + "\n" : b.text);
            return b.worse ? 2 : 0;
          } catch (e) {
            io.stderr(`rung: ${(e as Error).message}\n`);
            return 1;
          }
        }
        const refused = sel && v.filter ? "give --case or --filter, not both" : sel && !m ? `--case ${sel}: write it as <test file>#<case number from 0>, e.g. tests/motor.test.yaml#0` : undefined;
        if (refused) {
          io.stderr(`rung: ${refused}\n`);
          return 1;
        }
        let results: Awaited<ReturnType<typeof runTests>>;
        // --coverage lcov.info: which SCL lines the cases ran (lcov, for CI tools and the editor)
        const coverage = v.coverage ? new Coverage() : undefined;
        if (v.observe && !v.json) io.stderr("rung: --observe adds the block's values to --json; without --json it does nothing\n");
        let covered = "";
        try {
          results = await runTests(ws, index, v.filter as string | undefined, m ? { file: m[1]!, index: Number(m[2]) } : undefined, { ...(coverage ? { simulator: (sim) => coverage.attach(sim) } : {}), ...(v.observe ? { observe: true } : {}) });
        } catch (e) {
          // a case selector that names nothing: said, never "all cases"
          if (!m) throw e;
          io.stderr(`rung: ${(e as Error).message}\n`);
          return 1;
        }
        // --strict: a case that checks nothing fails (for CI)
        if (v.strict) results = requireAssertions(results);
        if (v.junit) await writeFileAtomic(resolve(io.cwd, v.junit as string), toJUnit(results));
        // no test ran: no coverage file, rather than one that says nothing ran
        if (coverage && results.some((f) => f.cases.length)) {
          const files = coverage.files(index);
          await writeFileAtomic(resolve(io.cwd, v.coverage as string), Coverage.lcov(files, ws));
          const { hit, all } = Coverage.total(files);
          covered = `coverage: ${all ? Math.floor((hit / all) * 100) : 0}% of SCL lines (${hit}/${all} in ${files.length} ${files.length === 1 ? "file" : "files"}) → ${String(v.coverage)}\n`;
          if (v.json) io.stderr(covered);
        }
        const count = (f: (typeof results)[number]) => (f.error ? 1 : f.cases.length);
        const failedOf = (f: (typeof results)[number]) => (f.error ? 1 : f.cases.filter((c) => !c.passed).length);
        if (v.json) {
          // for editors (the VS Code test explorer): results with the line of every case and failing step
          const observedValue = (_key: string, value: unknown) => typeof value === "number" && !Number.isFinite(value) ? String(value) : value;
          io.stdout(JSON.stringify({ files: results }, v.observe ? observedValue : undefined, 2) + "\n");
          const n = results.reduce((k, f) => k + count(f), 0);
          return n ? (results.some((f) => failedOf(f)) ? 2 : 0) : 3;
        }
        let failed = 0;
        for (const f of results) {
          if (f.error) {
            failed++;
            io.stdout(`FAIL ${f.file}: ${f.error}\n`);
            continue;
          }
          for (const c of f.cases) {
            // a case that ran without expect: passes by running: said, so it is not taken for a checked one
            const unchecked = c.passed && !c.assertions ? " (checks nothing)" : "";
            io.stdout(`${c.passed ? "ok  " : "FAIL"} ${c.passed ? "" : `${f.file}:${c.line ?? 1} `}${f.block}: ${c.name}${unchecked}${c.error ? ` — ${c.errorStep ? `step ${c.errorStep}: ` : ""}${c.error}` : ""}\n`);
            for (const x of c.failures) {
              // expect: { Running: "true" } is the text "true", never the BOOL the block has
              const quoted = typeof x.expected === "string" && ((typeof x.actual === "boolean" && /^(true|false)$/i.test(x.expected)) || (typeof x.actual === "number" && x.expected.trim() !== "" && Number.isFinite(Number(x.expected))));
              // <...> is what went wrong reading the name (it does not exist), not a value
              const got = typeof x.actual === "string" && /^<.*>$/.test(x.actual) ? x.actual : JSON.stringify(x.actual);
              io.stdout(`       step ${x.step}: ${x.name} expected ${JSON.stringify(x.expected)} got ${got}${x.note ? ` (${x.note})` : ""}${quoted ? ` (in quotes "${x.expected}" is text: write ${x.expected} without them)` : ""}\n`);
            }
            if (!c.passed) failed++;
          }
          // once per file: what the test stood in for, and stubs it named but never reached
          if (f.stubbed?.length) io.stdout(`       stubbed: ${f.stubbed.map((s) => `${s.name}${s.calls > 1 ? ` ×${s.calls}` : ""}${s.runs ? " (replaces code the simulator runs)" : ""}`).join(", ")}\n`);
          for (const w of f.warnings ?? []) io.stdout(`       warning: ${w}\n`);
        }
        // in GitHub Actions a failure also shows in the pull request, on the line of its step
        if (io.env.GITHUB_ACTIONS === "true") for (const a of githubAnnotations(results, ws, io.env.GITHUB_WORKSPACE ?? io.cwd)) io.stdout(`${a}\n`);
        const total = results.reduce((n, f) => n + (f.error ? 1 : f.cases.length), 0);
        if (!total) {
          // a test file named without .test is read by nobody: name it
          const unnamed = v.filter
            ? []
            : ((await readdir(join(ws, "tests"), { recursive: true }).catch(() => [])) as string[]).map((f) => `tests/${f.split(sep).join("/")}`).filter((f) => /\.ya?ml$/i.test(f) && !/\.test\.ya?ml$/.test(f)).sort();
          const hint = unnamed.length ? `; ${unnamed.slice(0, 3).join(", ")}${unnamed.length > 3 ? ` and ${unnamed.length - 3} more` : ""} ${unnamed.length === 1 ? "is" : "are"} not named *.test.yaml` : "";
          const what = v.filter ? ` match "${String(v.filter)}" (a part of a test file's path, any letter case, or the name of the block it tests)` : "";
          io.stdout(`no tests${what}: rung test runs tests/**/*.test.yaml (docs/testing.md)${hint}\n`);
          return 3;
        }
        const cases = results.flatMap((f) => f.cases);
        const checks = cases.reduce((n, c) => n + (c.assertions ?? 0), 0);
        const idle = cases.filter((c) => c.passed && !c.assertions).length;
        const tally = `${checks} ${checks === 1 ? "check" : "checks"}${idle ? `; ${idle} passed without checking anything (rung test --strict fails them)` : ""}`;
        io.stdout(`\n${total - failed}/${total} passed, ${tally} (offline simulation — not a PLCSIM run)\n${covered}`);
        return failed ? 2 : total ? 0 : 1;
      }
      case "live":
        return await cmdLive(dir, target, positionals.slice(2), io, {
          ...(v.device ? { device: (v.device as string[])[0]! } : {}),
          ...(v.transport ? { transport: String(v.transport) } : {}),
          ...(v.file ? { file: (v.file as string[])[0]! } : {}),
          ...(v.instance ? { instance: String(v.instance) } : {}),
          ...(v.table ? { table: String(v.table) } : {}),
          json: !!v.json,
          confirmStdin: !!v["confirm-stdin"],
          nativeCapture: v["native-capture"] ? true : undefined,
          ...(v["expect-sha256"] ? { expectSha256: String(v["expect-sha256"]) } : {}),
          ...(v["reconnect-timeout"] ? { reconnectTimeoutS: Number(v["reconnect-timeout"]) } : {}),
          parentStdio: !!v["parent-stdio"],
          stream: !!v.stream,
          ...(v.lcid ? { lcid: Number(v.lcid) } : {}),
          ...(v.interval ? { intervalMs: Number(String(v.interval).replace(/ms$/i, "")), intervalText: String(v.interval) } : {}),
        });
      case "views": {
        const ws = await findWorkspace(dir);
        const tags = await writeTagViews(ws);
        let model: string[] = [];
        if (!v.offline) {
          const config = await loadConfig(ws);
          const client = await bridgeFor(config, io);
          try {
            // CODESYS: its library managers; hardware, HMI and technology objects are TIA Portal's
            const r = await writeModelViews(ws, client, config.project.tiaVersion === "CODESYS" ? ["libraries"] : undefined);
            model = r.written;
            for (const t of r.truncated) io.stderr(`rung views: ${t} view truncated (object limit)\n`);
          } finally {
            await client.close();
          }
        }
        io.stdout(`wrote ${tags.length + model.length} views under ${join(ws, "views")}\n`);
        return 0;
      }
      case "agents": {
        const ws = await findWorkspace(dir);
        const config = await loadConfig(ws);
        await writeAgentsFile(ws, config.project.path, await agentsTemplate(config.project.path));
        io.stdout(`updated ${join(ws, "AGENTS.md")}\n`);
        return 0;
      }
      case "mcp": {
        // agents configured for all projects start rung mcp anywhere: serve without a workspace too
        // (rung_check works; workspace tools answer with how to set one up)
        const ws = await findWorkspace(dir).catch(() => null);
        const config = ws ? await loadConfig(ws) : null;
        const { serveStdio } = await import("@rung/mcp");
        await serveStdio({
          root: ws ?? dir,
          env: io.env,
          install: installKind(io.env),
          ...(ws ? { liveFactory: (options) => brokerReader(ws, io.env, options), diagnosticFactory: async (options: { device?: string; limit: number }) => {
            const reader = await webApiFor(ws, io.env, { device: options.device, transport: "webapi" });
            try { return { provenance: "Web API diagnostic buffer", observedAt: new Date().toISOString(), entries: await reader.diagnosticBuffer(options.limit) }; }
            finally { await reader.logout().catch(() => undefined); }
          } } : {}),
          ...(config ? { bridgeFactory: (scratch?: boolean) => bridgeFor(config, io, scratch ? ["--transient"] : importFlags(config)) } : {}),
          bridgeWhitelisted: () => whitelistStatus(bridgeExecutable(io.env, tiaOf(config?.project.tiaVersion))),
        });
        await new Promise<void>((r) => process.stdin.once("end", () => r())); // until the agent closes stdin
        return 0;
      }
      case "why":
        return await cmdWhy(target, positionals[2], { instance: v.instance as string | undefined, json: !!v.json }, io);
      case "program-status":
        return await cmdProgramStatus(target, { capture: v.capture as string | undefined, instance: v.instance as string | undefined, json: !!v.json, why: v.why as string | undefined }, io);
      case "merge-driver":
        return await cmdMergeDriver(positionals.slice(1), io);
      case "impact":
        return await cmdImpact(target, !!v.json, io);
      case "new":
        return await cmdNew(positionals.slice(1), v, io);
      case "split":
        return await cmdSplit(positionals.slice(1), io);
      case "lint":
        return await cmdLint(target, (v.file as string[] | undefined) ?? [], !!v.json, io, v["max-warnings"] as string | undefined);
      case "xref":
        return await cmdXref(target, !!v.json, io, !!v.fresh);
      case "format":
        return await cmdFormat(dir, !!v.check, io);
      case "check":
        return await cmdCheck(v, io);
      case "report":
        return await cmdReport(dir, io);
      case "simulate":
        return await cmdSimulate(dir, v, io);
      case "setup":
        // rung setup openness: the whitelist; rung setup [dir]: the interactive setup
        return target === "openness" ? await cmdSetup(target, v, io) : await cmdSetupWizard(dir, v, io);
      case "compile":
        return await cmdCompile(dir, v, io);
      case "online":
        return await cmdOnline(dir, v, io);
      case "compare":
        return await cmdCompare(dir, v, io);
      case "connect":
        return await cmdConnect(dir, v, io);
      case "upload":
        return await cmdUpload(dir, v, io);
      case "interfaces":
        return await cmdInterfaces(dir, v, io);
      case "download":
        return await cmdDownload(dir, v, io);
      case "open":
        if (!target) {
          io.stderr("rung: usage: rung open <file> [--save] [--dir <workspace>]\n");
          return 1;
        }
        return await cmdOpen(resolve(io.cwd, (v.dir as string | undefined) ?? "."), target, io, !!v.save);
      case "init":
        return await cmdInit(dir, v, io);
      case "upgrade":
        return await cmdUpgrade(target, v, io);
      case "retrieve":
        return await cmdRetrieve(target, v, io);
      case "codesys-bridge":
        return await cmdCodesysBridge(v, io);
      case "who":
        return await cmdWho(resolve(io.cwd, (v.dir as string | undefined) ?? "."), target, v, io);
      case "assignments": {
        const ws = await findWorkspace(dir).catch(() => dir);
        const index = new WorkspaceIndex();
        await index.load(ws);
        const r = assignmentList(index);
        const where = (u: { uri: string; line: number }) => `${relative(ws, fileURLToPath(u.uri)).split(sep).join("/")}:${u.line + 1}`;
        if (v.json) {
          io.stdout(JSON.stringify({ items: r.items.map((a) => ({ ...a, uses: a.uses.map(where) })), overlaps: r.overlaps }, null, 2) + "\n");
          return r.overlaps.some((o) => !o.nested) ? 2 : 0;
        }
        const heading: Record<string, string> = { I: "Inputs", Q: "Outputs", M: "Bit memory", T: "Timers", C: "Counters" };
        // every PLC has its own inputs, outputs and bit memory: with several, each heading names its PLC
        const several = new Set(r.items.map((a) => a.device)).size > 1;
        const of = (device: string | undefined) => (several && device !== undefined ? ` of ${device}` : "");
        let area = "";
        for (const a of r.items) {
          const next = a.area + of(a.device);
          if (next !== area) io.stdout(`${area ? "\n" : ""}${heading[a.area]}${of(a.device)}\n`);
          area = next;
          const tag = a.tags.map((t) => `${t.name} : ${t.dataType} (${t.table})`).join(", ") || "(no tag)";
          const uses = a.uses.length ? `  used in ${a.uses.slice(0, 3).map((u) => where(u) + (u.tiaLine ? ` (TIA line ${u.tiaLine})` : "")).join(", ")}${a.uses.length > 3 ? ` and ${a.uses.length - 3} more` : ""}` : "";
          io.stdout(`  ${(a.address + (a.peripheral ? ":P" : "")).padEnd(10)} ${tag}${uses}\n`);
        }
        if (!r.items.length) io.stdout("no input, output or bit memory address is used\n");
        const crossing = r.overlaps.filter((o) => !o.nested);
        const nested = r.overlaps.length - crossing.length;
        if (crossing.length) {
          io.stdout(`\nOverlaps that cross (two accesses share only part of their bytes; usually a mistake):\n`);
          for (const o of crossing) io.stdout(`  ${o.a} and ${o.b}${of(o.device)} share byte${o.bytes.length > 1 ? "s" : ""} ${o.bytes.join(", ")}\n`);
        }
        if (nested) io.stdout(`\n${nested} address${nested > 1 ? "es are" : " is"} also used as part of a larger one (a byte and its bits, a word and its bytes); --json lists them.\n`);
        return crossing.length ? 2 : 0;
      }
      case "pull":
        return await cmdPull(await findWorkspace(dir), v, io);
      case "status":
        return await cmdStatus(await findWorkspace(dir), io);
      case "backup":
        if (v["from-plc"] !== undefined) return await cmdPlcBackup(v, io, realSteps(cmdInit, cmdPull, cmdCompare, cmdCompile, cmdSession));
        if (target === "verify") return await cmdBackupVerify(resolve(io.cwd, positionals[2] ?? "."), io);
        if (target === "diff") {
          if (positionals.length !== 4) throw new WorkspaceError("BAD_ARGUMENT", "rung backup diff <backup folder> <backup folder>");
          return await cmdBackupDiff(resolve(io.cwd, positionals[2]!), resolve(io.cwd, positionals[3]!), io);
        }
        return await cmdBackup(await findWorkspace(dir), io);
      case "writes":
        return await cmdWrites(await findWorkspace(resolve(io.cwd, (v.dir as string | undefined) ?? ".")), target, io);
      case "doctor":
        return await cmdDoctor(await findWorkspace(dir), v, io);
      case "sync":
        return await cmdSync(await findWorkspace(dir), io, { preview: !!v.preview, json: !!v.json });
      case "watch":
        return await cmdWatch(await findWorkspace(dir), io);
      case "resolve": {
        const mode = v.ours ? "ours" : v.theirs ? "theirs" : v.merged ? "merged" : null;
        if (!target || !mode) {
          io.stderr("rung: usage: rung resolve <file> --ours|--theirs|--merged\n");
          return 1;
        }
        return await cmdResolve(target, mode, io);
      }
      case "restore":
        if (!target) {
          io.stderr("rung: usage: rung restore <file>\n");
          return 1;
        }
        return await cmdRestore(target, io);
      case "rename": {
        const newName = positionals[2];
        if (!target || !newName) {
          io.stderr("rung: usage: rung rename <file|name> <new-name> [--dir <workspace>]\n");
          return 1;
        }
        return await cmdRename(resolve(io.cwd, (v.dir as string | undefined) ?? "."), target, newName, io);
      }
      case "confirm-delete":
        if (!target) {
          io.stderr("rung: usage: rung confirm-delete <file|address>... [--force] [--dir <workspace>]\n");
          return 1;
        }
        // several at once: the blocks a git branch added, gone after switching back; the first refusal stops the rest
        for (const what of positionals.slice(1)) {
          const code = await cmdConfirmDelete(resolve(io.cwd, (v.dir as string | undefined) ?? "."), what, io, !!v.force);
          if (code !== 0) return code;
        }
        return 0;
      default:
        {
          const near = nearest(cmd, [...Object.keys(COMMANDS).filter((c) => c !== "codesys-bridge"), "bridge"]);
          io.stderr(`rung: unknown command ${cmd}${near ? ` (did you mean rung ${near}?)` : ""}; rung --help lists the commands\n`);
        }
        return 1;
    }
  } catch (e) {
    if (e instanceof BridgeError || e instanceof WorkspaceError || e instanceof OwnerError || e instanceof WebApiError) {
      // the bridge's own words for "started without the right to import" mean nothing to a person running rung
      const message = e.code === "READ_ONLY" && /--allow-import/.test(e.message) ? "TIA Portal was not changed: this workspace may not write into it now" : e.message;
      io.stderr(`rung: ${e.code}: ${message}\n`);
      jsonError(String(e.code), message, e instanceof WorkspaceError ? e.details : undefined);
      if (/support packages are missing/i.test(message)) io.stderr("hint: Install them in TIA Portal under Options > Support packages (they come from Siemens Industry Online Support), then run the command again.\n");
      if (e.code === "PLC_READ_ONLY") return 2;
      // a bridge TIA Portal knows does not wait for the "Openness access" question: TIA was slow, not asking
      const slow = e.code === "TIMEOUT" && (await whitelistStatus(bridgeExecutable(io.env)).catch(() => "unknown")) === "ok";
      const hint = slow ? "TIA Portal took longer than rung waited. Opening a project in a TIA Portal without window can take minutes after a reboot or for a new project; run the command again." : ((cmd === "init" ? initHint(String(e.code), !!v.project) : undefined) ?? HINTS[e.code]);
      if (hint && !(e.code === "ACCESS_DENIED" && message.includes("Run: rung setup openness"))) io.stderr(`hint: ${hint}\n`);
      return 1;
    }
    const file = fileErrorText(e);
    if (file) {
      io.stderr(file);
      jsonError(String((e as NodeJS.ErrnoException).code), file.split("\n")[0]!.replace(/^rung: /, ""));
      return 1;
    }
    throw e;
  } finally {
    await closePlcLinks();
  }
}
