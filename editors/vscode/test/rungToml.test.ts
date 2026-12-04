// SPDX-License-Identifier: MIT
import { describe, expect, it, vi } from "vitest";
import { formatPlcSection, lastBackupOf, parseRungToml, plcReadOnly, upsertPlcSection, writesState } from "../src/core/rungToml";

it("cannot clear the process environment lock with an environment override", () => {
  vi.stubEnv("RUNG_READ_ONLY", "1");
  try { expect(plcReadOnly(undefined, undefined, { RUNG_READ_ONLY: "0" })).toContain("RUNG_READ_ONLY=1"); }
  finally { vi.unstubAllEnvs(); }
});

it("reads PLC locks and keeps the lock when replacing a connection", () => {
  const original = '[plc.A]\nmode="PN/IE"\npc_interface="Ethernet"\nread_only=true\n[live.plc.B]\ntransport="s7commplus"\naddress="192.0.2.2"\nread_only=true';
  const parsed = parseRungToml(original);
  expect(parsed.plc.A?.readOnly).toBe(true);
  expect(parsed.live?.plc.B?.readOnly).toBe(true);
  expect(parseRungToml(upsertPlcSection(original, "A", { mode: "PN/IE", pcInterface: "New NIC", pcInterfaceNumber: 1 })).plc.A?.readOnly).toBe(true);
});

it("reports the environment lock before PLC locks and keeps other PLCs writable", () => {
  const config = parseRungToml('[plc.A]\nmode="PN/IE"\npc_interface="Ethernet"\nread_only=true\n[live.plc.B]\ntransport="s7commplus"\naddress="192.0.2.2"\nread_only=true');
  expect(plcReadOnly(config, "A", { RUNG_READ_ONLY: "1" })).toContain("RUNG_READ_ONLY=1");
  expect(plcReadOnly(config, "A", {})).toContain("A");
  expect(plcReadOnly(config, "B", {})).toContain("B");
  expect(plcReadOnly(config, "C", {})).toBeUndefined();
  expect(plcReadOnly(config, undefined, {})).toContain("A");
  expect(plcReadOnly(undefined, undefined, { RUNG_READ_ONLY: "0" })).toBeUndefined();
});

it("round trips an online address", () => {
  const connection = { mode: "PN/IE", pcInterface: "Ethernet", pcInterfaceNumber: 1, address: "10.0.0.7" };
  expect(parseRungToml(formatPlcSection("PLC_1", connection)).plc.PLC_1).toEqual(connection);
});

const toml = `# rung workspace
format = 1
devices = ["PLC_1"]

[project]
path = "C:/p/Plant.ap20"
tiaVersion = "V20"

[download]
enabled = true
allow = ["stop-cpu"]
start_after = false
hardware = true

[plc.PLC_1]
mode = "PN/IE"
pc_interface = "Old NIC"
pc_interface_number = 1

# live data
[live.webapi]
url = "https://192.168.0.1"
user = "rung"
`;

const conn = { mode: "PN/IE", pcInterface: "Intel(R) Ethernet", pcInterfaceNumber: 1, targetInterface: "1 X1" };

describe("parseRungToml", () => {
  it("reads per-PLC native and Web API monitoring targets", () => {
    const c = parseRungToml(`${toml}\n[live.plc.PLC_1]\ntransport = "s7commplus"\naddress = "192.168.250.1"\nuser = "engineer"\ncertificate_sha256 = "${"A".repeat(64)}"`);
    expect(c).toHaveProperty("live.plc.PLC_1", { transport: "s7commplus", address: "192.168.250.1", user: "engineer", certificateSha256: "A".repeat(64) });
    expect(c).toHaveProperty("live.webapi", { url: "https://192.168.0.1", user: "rung" });
  });
  it("reads devices, connections and download defaults", () => {
    const c = parseRungToml(toml);
    expect(c.devices).toEqual(["PLC_1"]);
    expect(c.projectPath).toBe("C:/p/Plant.ap20");
    expect(c.plc.PLC_1).toEqual({ mode: "PN/IE", pcInterface: "Old NIC", pcInterfaceNumber: 1 });
    expect(c.download).toMatchObject({ allow: ["stop-cpu"], startAfter: false, hardware: true, onlyChanges: true, confirm: "type-name" });
  });
  it("falls back to defaults", () => {
    const c = parseRungToml("format = 1\n");
    expect(c.devices).toEqual([]);
    expect(c.download.enabled).toBe(true);
    expect(c.download.allow).toEqual([]);
  });
  it("throws on TOML syntax errors", () => {
    expect(() => parseRungToml("[broken")).toThrow();
  });
});

describe("upsertPlcSection", () => {
  it("replaces the existing table and keeps the rest", () => {
    const next = upsertPlcSection(toml, "PLC_1", conn);
    expect(parseRungToml(next).plc.PLC_1).toEqual(conn);
    expect(next).toContain("# live data\n[live.webapi]");
    expect(next).not.toContain("Old NIC");
    expect(next.match(/\[plc\.PLC_1\]/g)).toHaveLength(1);
  });

  it("appends a new table", () => {
    const next = upsertPlcSection(toml, "PLC 2", conn);
    expect(next.endsWith('[plc."PLC 2"]\nmode = "PN/IE"\npc_interface = "Intel(R) Ethernet"\npc_interface_number = 1\ntarget_interface = "1 X1"\n')).toBe(true);
    const parsed = parseRungToml(next);
    expect(parsed.plc["PLC 2"]).toEqual(conn);
    expect(parsed.plc.PLC_1?.pcInterface).toBe("Old NIC");
  });

  it("matches quoted headers and keeps CRLF", () => {
    const crlf = 'format = 1\r\n\r\n[plc."PLC_1"]\r\nmode = "x"\r\npc_interface = "y"\r\n';
    const next = upsertPlcSection(crlf, "PLC_1", conn);
    expect(next).not.toMatch(/[^\r]\n/);
    expect(parseRungToml(next).plc.PLC_1).toEqual(conn);
  });

  it("escapes quotes and backslashes", () => {
    const s = formatPlcSection("A", { mode: 'm"', pcInterface: "C:\\x", pcInterfaceNumber: 3 });
    expect(parseRungToml(s).plc.A).toEqual({ mode: 'm"', pcInterface: "C:\\x", pcInterfaceNumber: 3 });
  });

  it("works on an empty file", () => {
    expect(parseRungToml(upsertPlcSection("", "P", conn)).plc.P).toEqual(conn);
  });
});

describe("writesState", () => {
  const ws = (extra = "") => parseRungToml(`format = 1\n[project]\npath = "D:/TIA/Line3.ap20"\ntiaVersion = "V20"\n${extra}`);
  const root = "C:\\work\\line3";
  const grant = (g: object) => JSON.stringify({ root, since: "x", ...g });
  it("is on only with a grant for this project and host, like the CLI decides it", () => {
    expect(writesState(ws(), "", root)).toBe("off");
    expect(writesState(ws(), "{", root)).toBe("off");
    expect(writesState(ws(), grant({ project: "D:/TIA/Line3.ap20" }), root)).toBe("on");
    expect(writesState(ws(), grant({ project: "d:/tia/line3.ap20" }), root)).toBe("on");
    expect(writesState(ws(), grant({ project: "D:/TIA/Other.ap20" }), root)).toBe("off");
    expect(writesState(ws('[bridge]\nhost = "elmir@tia-pc"\n'), grant({ project: "D:/TIA/Line3.ap20" }), root)).toBe("off");
    expect(writesState(ws('[bridge]\nhost = "elmir@tia-pc"\n'), grant({ project: "D:/TIA/Line3.ap20", host: "elmir@tia-pc" }), root)).toBe("on");
    expect(writesState(ws('[sync]\nimport = "manual"\n'), grant({ project: "D:/TIA/Line3.ap20" }), root)).toBe("manual");
    expect(writesState(undefined, "", root)).toBe("manual");
  });
  it("is off for a grant written in another folder, or one without its folder (it came with the repository)", () => {
    expect(writesState(ws(), JSON.stringify({ project: "D:/TIA/Line3.ap20", since: "x" }), root)).toBe("off");
    expect(writesState(ws(), grant({ project: "D:/TIA/Line3.ap20", root: "C:\\Users\\someone\\line3" }), root)).toBe("off");
    expect(writesState(ws(), grant({ project: "D:/TIA/Line3.ap20", root: "c:\\WORK\\Line3" }), root)).toBe("on");
  });
});

describe("lastBackupOf", () => {
  it("reads the archive rung recorded, or nothing", () => {
    expect(lastBackupOf(JSON.stringify({ at: 5, project: "D:/p.ap20", path: "C:/b/p_1.zap20" }))).toEqual({ at: 5, path: "C:/b/p_1.zap20" });
    expect(lastBackupOf("")).toBeUndefined();
    expect(lastBackupOf("{")).toBeUndefined();
  });
});
