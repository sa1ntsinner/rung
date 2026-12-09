// SPDX-License-Identifier: BUSL-1.1
// Process-level fake of rung-bridge for CLI tests. Objects live in FAKE_OBJECTS (JSON file, rewritten on import/delete).
import { createInterface } from "node:readline";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

const argv = process.argv.slice(2);
// what the bridge process was given for downloads (tests check that it is never inherited)
if (process.env.FAKE_ENV_OUT) writeFileSync(process.env.FAKE_ENV_OUT, JSON.stringify({ allowDownload: process.env.RUNG_CODESYS_ALLOW_DOWNLOAD ?? null, argv }));
const projectArg = argv.includes("--project") ? argv[argv.indexOf("--project") + 1] : null;
const allowImport = argv.includes("--allow-import") || argv.includes("--allow-fixture-import");
const load = () => JSON.parse(readFileSync(process.env.FAKE_OBJECTS, "utf8"));
const save = (db) => writeFileSync(process.env.FAKE_OBJECTS, JSON.stringify(db));
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const sha = (s) => createHash("sha256").update(Buffer.from(s, "utf8")).digest("hex");
const fp = (o) => "fp:" + sha(o.content).slice(0, 8);
const entry = (o) => o.entry ?? { address: o.address, kind: o.address.includes("/types/") ? "type" : "block", language: "SCL", knowHowProtected: false, isFailsafe: false, isSystem: false, fingerprint: fp(o) };
const form = (o) => o.form ?? (o.address.includes("/types/") ? "udt" : "scl");

function exportTo(o, dir) {
  const path = join(dir, "obj." + form(o));
  writeFileSync(path, o.content);
  return { address: o.address, form: form(o), files: [{ path, role: "primary", sha256: sha(o.content) }], warnings: [], fingerprint: fp(o), bundleHash: "x" };
}

/** Files named and carried, as the bridge answers a client on another machine. */
const inline = (r) => ({ ...r, files: r.files.map((f) => ({ ...f, content: readFileSync(f.path, "utf8"), path: basename(f.path) })) });

const rl = createInterface({ input: process.stdin });
// FAKE_LOG: what a read-only command asked for and that it ended its bridge (a client closes it by ending its
// input); off by default, since every log rewrites the shared file
const logging = !!process.env.FAKE_LOG;
rl.on("close", () => {
  if (!logging) return;
  try {
    const db = load();
    db.exits = (db.exits ?? 0) + 1;
    save(db);
  } catch {
    // a test that already removed its files
  }
});
rl.on("line", (line) => {
  const req = JSON.parse(line);
  const p = req.params ?? {};
  const db = load();
  // db.chaos (the VS Code UI monkey): { fail, die } are chances per request, slowMs a delay before each answer
  const chaos = db.chaos ?? {};
  const send = (o) => (chaos.slowMs ? setTimeout(() => out(o), chaos.slowMs) : out(o));
  const reply = (result) => send({ id: req.id, result });
  const fail = (code, message) => send({ id: req.id, error: { code, message } });
  if (chaos.die && Math.random() < chaos.die) return process.stderr.write("fixture bridge stopped (chaos)\n", () => process.exit(3));
  if (chaos.fail && req.method !== "bridge.hello" && Math.random() < chaos.fail) return fail("INTERNAL", "TIA Portal answered with an error (chaos)");
  if (logging) {
    db.methods = [...(db.methods ?? []), req.method === "plc.online" ? `plc.online ${p.action}` : req.method];
    save(db);
  }
  if (req.method !== "bridge.hello" && process.env.FAKE_ACCESS_DENIED) return fail("ACCESS_DENIED", "not in group Siemens TIA Openness");
  if (req.method !== "bridge.hello" && projectArg && projectArg.toLowerCase() !== db.project.path.toLowerCase())
    return fail("NO_PROJECT", "Project is not open in any TIA Portal instance: " + projectArg);
  switch (req.method) {
    case "bridge.hello":
      // how often a bridge was started (a TIA Portal the real one may open)
      db.starts = (db.starts ?? 0) + 1;
      db.startArgs = [...(db.startArgs ?? []), argv];
      save(db);
      return reply({ protocol: 1, tiaVersion: "V20", bridgeVersion: "fake", capabilities: allowImport ? ["import"] : [] });
    case "project.info":
      // no TIA Portal has a project open, and none was named: what the real bridge answers then
      if (process.env.FAKE_NO_PROJECT && !projectArg) return fail("NO_PROJECT", "No TIA Portal instance has a project open.");
      return reply(db.project);
    case "session.state":
      if (process.env.FAKE_SESSION_ERROR) return fail(process.env.FAKE_SESSION_ERROR, "No TIA Portal has the project open.");
      if (process.env.FAKE_NO_PROJECT || db.sessionReleased) return reply({ projectPath: db.project.path, open: false, ...(db.closedKeeperPid ? { keeperPid: db.closedKeeperPid } : {}) });
      return reply({ projectPath: db.project.path, tiaPid: 42, mode: db.sessionMode ?? "headless", heldBy: db.sessionHeldBy ?? "keeper", keeperPid: 7, attachedSessions: 1 });
    case "session.release":
    case "session.discard":
      if (req.method === "session.discard" && process.env.FAKE_OLD_BRIDGE) return fail("METHOD_NOT_FOUND", "session.discard");
      p.discard = req.method === "session.discard" || p.discard;
      if (p.save && p.discard) return fail("BAD_REQUEST", "save and discard cannot be used together");
      if (db.sessionMode === "ui" || (db.sessionHeldBy ?? "keeper") !== "keeper") return fail("PROJECT_BUSY", "another program holds it");
      if ((db.sessionAttachedSessions ?? 1) > 2) return fail("PROJECT_IN_USE", "other bridges are still attached; stop their Watch sessions first");
      if (db.sessionModified && !p.discard && !p.save && !argv.includes("--save-after-import")) return fail("PROJECT_UNSAVED", "unsaved changes");
      db.sessionSaved = !!db.sessionModified && !p.discard;
      db.sessionReleased = true;
      save(db);
      return reply({ released: true });
    case "objects.list":
      return reply(db.objects.filter((o) => o.address.startsWith(`plc:${p.device}/`)).map(entry));
    case "objects.export": {
      const o = db.objects.find((x) => x.address === p.address);
      if (!o) return fail("NOT_FOUND", p.address);
      if (p.inline) {
        db.inline = [...(db.inline ?? []), "export"];
        save(db);
        return reply(inline(exportTo(o, mkdtempSync(join(tmpdir(), "fake-bridge-")))));
      }
      const exported = exportTo(o, p.dir);
      if (db.exitDuringExport) return process.stderr.write("fixture bridge stopped during export\n", () => process.exit(3));
      return reply(exported);
    }
    case "objects.import": {
      if (!allowImport) return fail("READ_ONLY", "imports need --allow-import");
      if (db.refuseImports) return fail("IMPORT_FAILED", db.refuseImports);
      // a client on another machine sends the files (inline); a local one names a path
      const sent = p.files ? p.files.find((f) => f.name === p.primary) : undefined;
      if (p.files) db.inline = [...(db.inline ?? []), "import " + p.files.map((f) => f.name).join(",")];
      const text = sent ? sent.content : readFileSync(p.path, "utf8");
      let o = db.objects.find((x) => x.address === p.address);
      if (p.expectedTiaRevision === "absent") {
        if (o) return fail("STALE_REVISION", "exists");
        o = { address: p.address, content: text, form: p.form };
        db.objects.push(o);
      } else {
        if (!o) return fail("NOT_FOUND", p.address);
        if (fp(o) !== p.expectedTiaRevision) return fail("STALE_REVISION", "changed in TIA");
        o.content = text.replace(/\bbegin\b/g, "BEGIN"); // TIA canonicalizes keyword casing
      }
      save(db);
      const out = exportTo(o, mkdtempSync(join(tmpdir(), "fake-bridge-")));
      return reply(p.files ? inline(out) : out);
    }
    case "objects.delete": {
      if (!allowImport) return fail("READ_ONLY", "deletes need --allow-import");
      const i = db.objects.findIndex((x) => x.address === p.address);
      if (i < 0) return fail("NOT_FOUND", p.address);
      if (fp(db.objects[i]) !== p.expectedTiaRevision) return fail("STALE_REVISION", "changed");
      db.objects.splice(i, 1);
      save(db);
      return reply({ deleted: true });
    }
    case "objects.rename": {
      // like TIA: the object gets the new name and every text naming the old one follows; fingerprints of users stay
      if (!allowImport) return fail("READ_ONLY", "renames need --allow-import");
      const o = db.objects.find((x) => x.address === p.address);
      if (!o) return fail("NOT_FOUND", p.address);
      if (fp(o) !== p.expectedTiaRevision) return fail("STALE_REVISION", "changed");
      const old = o.address.split("/").pop();
      o.address = o.address.slice(0, o.address.length - old.length) + p.newName;
      if (o.entry) o.entry.address = o.address;
      for (const x of db.objects) if (typeof x.content === "string") x.content = x.content.split(`"${old}"`).join(`"${p.newName}"`);
      save(db);
      return reply({ address: o.address });
    }
    case "plc.online": {
      if (process.env.FAKE_ONLINE_ERROR && p.action === "online") return fail("NO_TARGET", process.env.FAKE_ONLINE_ERROR);
      if (db.plcCertificate && p.action === "online" && p.credentials?.trustCertificate !== true)
        return fail("TLS_UNTRUSTED", db.plcCertificate);
      // db.plcPassword: the PLC asks for it to go online, as the real bridge reports it
      if (db.plcUser && p.action === "online" && p.credentials?.user !== db.plcUser)
        return fail("PASSWORD_REQUIRED", "PLC_1 asks for a user and a password to go online (its user management).");
      if (db.plcPassword && p.action === "online" && p.credentials?.password !== db.plcPassword)
        return fail("PASSWORD_REQUIRED", p.credentials?.password ? `PLC_1 did not take the password${db.plcUser ? ` of ${db.plcUser}` : ""}.` : "PLC_1 asks for a password to go online.");
      db.online = p.action === "online" ? "Online" : p.action === "offline" ? "Offline" : (db.online ?? "Offline");
      if (p.action === "online") db.onlineTarget = p.target ?? null;
      save(db);
      return reply({ device: p.device, state: db.online });
    }
    case "xref.get":
      // db.xref[address]: entries as the real bridge answers them; none otherwise
      return reply((db.xref ?? {})[p.address] ?? []);
    case "plc.read":
      // db.values: expression -> value; one it does not have reads as an error, as CODESYS answers it
      if (db.online !== "Online") return fail("NOT_ONLINE", `${p.device} is not online; rung online first`);
      return reply(p.expressions.map((name) => (name in (db.values ?? {}) ? { name, value: db.values[name] } : { name, error: `${name} is unknown` })));
    case "plc.compare": {
      if (db.compareError) return fail("ONLINE_FAILED", db.compareError);
      if (db.plcCertificate && p.credentials?.trustCertificate !== true)
        return fail("TLS_UNTRUSTED", db.plcCertificate);
      if (db.plcUser && p.credentials?.user !== db.plcUser)
        return fail("PASSWORD_REQUIRED", "PLC_1 asks for a user and a password to go online (its user management).");
      if (db.plcPassword && p.credentials?.password !== db.plcPassword)
        return fail("PASSWORD_REQUIRED", p.credentials?.password ? `PLC_1 did not take the password${db.plcUser ? ` of ${db.plcUser}` : ""}.` : "PLC_1 asks for a password to go online.");
      // db.compare: items to report; default: one mirrored block differs
      db.compareTarget = p.target ?? null;
      save(db);
      const first = db.objects[0];
      const items = db.compare ?? (first ? [{ path: `Program blocks/${first.address.split("/").pop()} [FB1]`, name: first.address.split("/").pop(), state: "Different", detail: "Objects are different. ", address: first.address }] : []);
      return reply({ device: p.device, state: items.length ? "FolderContentsDifferent" : "FolderContentsIdentical", identical: 7, items });
    }
    case "plc.connections": {
      // db.reach: [{ pc, address }] = what each PG/PC interface can see; default: the PLC at its project address on "Ethernet"
      const reach = db.reach ?? [{ pc: "Ethernet", address: "192.168.0.1" }];
      const pcs = [...new Set(["Ethernet", "Wi-Fi", ...reach.map((r) => r.pc)])];
      // like the real bridge: p.scan names the one interface to search ({ name, number }); no other is searched
      const only = p.scan && typeof p.scan === "object" ? p.scan : null;
      const searched = (pc) => !!only && only.name === pc && (only.number ?? 1) === 1;
      db.scans = (db.scans ?? 0) + (only ? 1 : 0);
      if (only && pcs.some(searched)) db.scanned = [...(db.scanned ?? []), only.name];
      save(db);
      return reply({
        device: p.device,
        configured: !!db.tiaConfigured,
        plcAddresses: [{ interface: "PROFINET interface_1", address: "192.168.0.1" }, { interface: "PROFINET interface_2", address: "192.168.1.1" }],
        modes: [{ name: "PN/IE", pcInterfaces: pcs.map((pc) => ({ name: pc, number: 1, targetInterfaces: ["1 X1", "1 X2"], subnets: [], ...(searched(pc) ? { accessible: reach.filter((r) => r.pc === pc).map((r) => ({ name: "plc_1", address: r.address, deviceSeries: "S7-1500", macAddress: "00-00" })) } : {}) })) }],
      });
    }
    case "plc.download": {
      // like the real bridge: only one started for downloads may download
      if (!argv.includes("--allow-download")) return fail("DOWNLOAD_DISABLED", "This bridge was not started for downloads");
      const r = p.request;
      db.downloads = [...(db.downloads ?? []), r];
      save(db);
      const stop = (r.allow ?? []).includes("stop-cpu");
      // a test's own outcome (decisions after the transfer, an error); "throw" fails the call like a lost bridge
      if (db.downloadOutcome === "throw") return fail("TIMEOUT", "plc.download timed out after 300000 ms");
      if (db.downloadOutcome) return reply({ device: r.device, errors: 0, warnings: 0, messages: [], needsAllow: [], ...db.downloadOutcome });
      return reply({ device: r.device, state: stop ? "Success" : "Cancelled", errors: 0, warnings: 0, messages: [], decisions: [{ phase: "pre", kind: "StopModules", name: "stop-cpu", choice: stop ? "StopAll" : "NoAction", allowed: stop, blocks: !stop }], needsAllow: stop ? [] : ["stop-cpu"] });
    }
    case "plc.upload": {
      if (!allowImport) return fail("IMPORT_DISABLED", "imports are off");
      if (db.uploadError) return fail("ONLINE_FAILED", db.uploadError);
      db.uploads = [...(db.uploads ?? []), { request: p.request, argv }];
      db.inheritedPlcPassword = Boolean(process.env.RUNG_PLC_PASSWORD);
      if (!db.project.devices.includes("PLC_2")) db.project.devices.push("PLC_2");
      save(db);
      return reply({ state: "Success", station: "S7-1500 station_2", plcs: ["PLC_2"], messages: ["Upload completed"], ...(process.env.FAKE_SAVE_ERROR ? { saveError: process.env.FAKE_SAVE_ERROR, stationRemoved: true } : {}) });
    }
    case "objects.show":
      // like the bridge: a project with unsaved changes moves into a TIA Portal window only when it may be saved
      if (db.unsavedProject && !p.save) return fail("PROJECT_UNSAVED", "The project has changes that are not saved; opening it in a TIA Portal window closes it here first.");
      db.shown = [...(db.shown ?? []), { address: p.address, save: !!p.save, window: argv.includes("--open-window") }];
      save(db);
      return reply({ shown: true });
    case "project.archive": {
      // like TIA Portal: an archive of the saved project; FAKE_ARCHIVE_ERROR makes it fail
      if (process.env.FAKE_ARCHIVE_ERROR) return fail("INTERNAL", process.env.FAKE_ARCHIVE_ERROR);
      const path = `${p.dir ?? "C:\\Users\\me\\AppData\\Local\\rung\\backups\\RungFixture"}\\RungFixture_${String(Date.now())}.zap20`;
      db.archives = [...(db.archives ?? []), path];
      save(db);
      return reply({ path, bytes: 4096, savedFirst: false, removed: [] });
    }
    case "plc.compileScratch":
      db.scratchInputs = p.inputs;
      save(db);
      return reply({ messages: [], startValues: db.scratchStartValues ?? [], unchecked: db.scratchUnchecked ?? [] });
    case "plc.compile":
      if (p.hardware) return reply([{ severity: "info", description: "Hardware compiled" }]);
      if (db.compileMessages) return reply(db.compileMessages);
      return reply((p.addresses ?? []).filter((a) => (db.objects.find((o) => o.address === a)?.content ?? "").includes("#undeclared")).map((a) => ({ address: a, severity: "error", description: "Tag #undeclared not defined" })));
    default:
      return fail("BAD_REQUEST", "unknown " + req.method);
  }
});
