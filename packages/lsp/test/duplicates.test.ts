// SPDX-License-Identifier: BUSL-1.1
// Two objects of one name: in one PLC an error; in a folder of several projects, each file sees its own.
import { describe, it, expect } from "vitest";
import { WorkspaceIndex, diagnostics } from "../src/index.js";

const fc = (name: string, inputs: string) => `FUNCTION "${name}" : Void\nVAR_INPUT\n${inputs}\nEND_VAR\nBEGIN\nEND_FUNCTION\n`;
const caller = (call: string) => `FUNCTION "Caller" : Void\nBEGIN\n  ${call}\nEND_FUNCTION\n`;
const codes = (idx: WorkspaceIndex, uri: string) => diagnostics(idx, uri).map((d) => `${d.severity} ${d.code}`);

describe("objects of one name", () => {
  it("is an error twice in one PLC, not across PLCs", () => {
    const idx = new WorkspaceIndex();
    idx.set("file:///w/plc/PLC_1/blocks/A.scl", fc("Start", "  Nr : Int;"), 0);
    idx.set("file:///w/plc/PLC_1/blocks/sub/B.scl", fc("Start", "  Nr : Int;"), 0);
    idx.set("file:///w/plc/PLC_2/blocks/A.scl", fc("Start", "  Nr : Int;"), 0);
    expect(diagnostics(idx, "file:///w/plc/PLC_1/blocks/A.scl").find((d) => d.code === "DUPLICATE_BLOCK")).toMatchObject({ severity: "error", message: '"Start" is defined in sub/B.scl too: a PLC has one object of a name' });
    expect(codes(idx, "file:///w/plc/PLC_2/blocks/A.scl")).not.toContain("error DUPLICATE_BLOCK");
  });

  it("a file VS Code opens is the file read from disk, however its URI is spelled (Windows drive letter)", () => {
    const idx = new WorkspaceIndex();
    idx.set("file:///C:/w/my%20line/plc/PLC_1/blocks/A.scl", fc("Start", "  Nr : Int;"), 0);
    idx.set("file:///c%3A/w/my%20line/plc/PLC_1/blocks/A.scl", fc("Start", "  Nr : Int;"), 1);
    expect(codes(idx, "file:///c%3A/w/my%20line/plc/PLC_1/blocks/A.scl")).not.toContain("error DUPLICATE_BLOCK");
    expect(idx.docs.size).toBe(1);
    expect(idx.docs.get("file:///C:/w/my%20line/plc/PLC_1/blocks/A.scl")?.version).toBe(1);
  });

  it("two objects of one name in one file are still two (issue #3: a block is told by file and place, not by object)", () => {
    const idx = new WorkspaceIndex();
    const uri = "file:///c%3A/w/plc/PLC_1/blocks/Start.scl";
    idx.set("file:///C:/w/plc/PLC_1/blocks/Start.scl", fc("Start", "  Nr : Int;") + fc("Start", "  Nr : Int;"), 0);
    expect(diagnostics(idx, uri).filter((d) => d.code === "DUPLICATE_BLOCK").map((d) => d.message)).toEqual([
      '"Start" is defined in this file too: a PLC has one object of a name',
      '"Start" is defined in this file too: a PLC has one object of a name',
    ]);
  });

  it("in a folder of projects warns, and a call means the block of its own project", () => {
    const idx = new WorkspaceIndex();
    idx.set("file:///w/Timer/Timer.scl", fc("Start", "  Nr : Int;") + caller('"Start"(Nr := 1);'), 0);
    idx.set("file:///w/DoorLock/DoorLock.scl", fc("Start", "  Nr : Int;\n  Time : Int;"), 0);
    const timer = codes(idx, "file:///w/Timer/Timer.scl");
    expect(timer).toContain("warning DUPLICATE_BLOCK");
    expect(timer).not.toContain("error MISSING_PARAMETER");
  });
});

describe("the order of objects", () => {
  it("is the same whether a file came from the folder scan or an editor's URI", () => {
    const fb = (name: string) => `FUNCTION_BLOCK "${name}"\nVAR_INPUT\n  start : Bool;\nEND_VAR\nBEGIN\nEND_FUNCTION_BLOCK\n`;
    const user = 'FUNCTION_BLOCK "User"\nVAR_INPUT\n  start : Bool;\nEND_VAR\nBEGIN\n  "Gone_DB"(start := #start);\nEND_FUNCTION_BLOCK\n';
    const scan = "file:///C:/w/plc/PLC_1/blocks/";
    const editor = "file:///c%3A/w/plc/PLC_1/blocks/"; // VS Code on Windows
    const messages = (auri: string) => {
      const idx = new WorkspaceIndex();
      idx.set(auri + "A.scl", fb("A"), 0);
      idx.set(scan + "User.scl", user, 0);
      idx.set(scan + "Z.scl", fb("Z"), 0);
      return diagnostics(idx, scan + "User.scl").map((d) => d.message);
    };
    expect(messages(editor)).toEqual(messages(scan));
  });
});

// TIA Portal V20/V21 refuses a PLC tag and a block (FC, FB, DB, UDT) of one name, in either order:
// "An attempt was made to create an object that already exists." / "Type conflict: Object "X" cannot be overwritten."
describe("a PLC tag and a block of one name", () => {
  const tags = "file:///w/plc/PLC_1/tags/Main.tags.st";
  const table = (name: string) => `VAR_GLOBAL\n    ${name} AT %Q0.0 : Bool;\nEND_VAR\nVAR_GLOBAL CONSTANT\n    LIMIT : Int := 2;\nEND_VAR\n`;
  const objects: [string, string, string][] = [
    ["FC", "blocks/Lamp.scl", fc("Lamp", "  on : Bool;")],
    ["FB", "blocks/Lamp.scl", 'FUNCTION_BLOCK "Lamp"\nVAR_INPUT\n  on : Bool;\nEND_VAR\nBEGIN\nEND_FUNCTION_BLOCK\n'],
    ["DB", "blocks/Lamp.db", 'DATA_BLOCK "Lamp"\nVAR\n  on : Bool;\nEND_VAR\nBEGIN\nEND_DATA_BLOCK\n'],
    ["UDT", "types/Lamp.udt", 'TYPE "Lamp"\nVERSION : 0.1\n   STRUCT\n      on : Bool;\n   END_STRUCT;\n\nEND_TYPE\n'],
  ];
  for (const [kind, path, text] of objects)
    it(`is an error on both sides: ${kind}`, () => {
      const idx = new WorkspaceIndex();
      const block = `file:///w/plc/PLC_1/${path}`;
      idx.set(block, text, 0);
      idx.set(tags, table("Lamp"), 0);
      expect(diagnostics(idx, block).filter((d) => d.code === "DUPLICATE_NAME").map((d) => `${d.severity} ${d.message}`)).toEqual([
        'error "Lamp" is a PLC tag in tags/Main.tags.st too: TIA Portal refuses a block and a tag of one name',
      ]);
      expect(diagnostics(idx, tags).filter((d) => d.code === "DUPLICATE_NAME").map((d) => `${d.severity} ${d.message}`)).toEqual([
        `error Lamp is a block in ${path} too: TIA Portal refuses a tag and a block of one name`,
      ]);
    });

  it("is fine across PLCs, and for a constant", () => {
    const idx = new WorkspaceIndex();
    idx.set("file:///w/plc/PLC_2/blocks/Lamp.scl", fc("Lamp", "  on : Bool;"), 0);
    idx.set("file:///w/plc/PLC_1/blocks/LIMIT.scl", fc("LIMIT", "  on : Bool;"), 0);
    idx.set(tags, table("Lamp"), 0);
    expect(codes(idx, tags)).not.toContain("error DUPLICATE_NAME");
    expect(codes(idx, "file:///w/plc/PLC_2/blocks/Lamp.scl")).not.toContain("error DUPLICATE_NAME");
    expect(codes(idx, "file:///w/plc/PLC_1/blocks/LIMIT.scl")).not.toContain("error DUPLICATE_NAME");
  });
});

// TIA Portal compiles an instance DB of an FB the PLC does not have to "Data type 'X' no longer exists or has syntax errors."
describe("an instance DB of a block that is not there", () => {
  const db = (name: string, of: string) => `DATA_BLOCK "${name}"\n${of}\nBEGIN\nEND_DATA_BLOCK\n`;
  it("is an error in a PLC; not for TIA Portal's own FBs and types, nor in a loose folder", () => {
    const idx = new WorkspaceIndex();
    idx.set("file:///w/plc/PLC_1/blocks/Pump_DB.db", db("Pump_DB", '"Pump"'), 0);
    idx.set("file:///w/plc/PLC_1/blocks/T_DB.db", db("T_DB", "TON"), 0);
    idx.set("file:///w/plc/PLC_1/blocks/T2_DB.db", db("T2_DB", '"IEC_TIMER"'), 0);
    idx.set("file:///w/plc/PLC_1/blocks/Fan_DB.db", db("Fan_DB", '"Fan"'), 0);
    idx.set("file:///w/plc/PLC_1/blocks/Fan.scl", 'FUNCTION_BLOCK "Fan"\nVAR_INPUT\n  on : Bool;\nEND_VAR\nBEGIN\nEND_FUNCTION_BLOCK\n', 0);
    idx.set("file:///w/plc/PLC_2/blocks/Pump.scl", 'FUNCTION_BLOCK "Pump"\nBEGIN\nEND_FUNCTION_BLOCK\n', 0);
    idx.set("file:///w/export/Pump_DB.db", db("Pump_DB", '"Pump"'), 0);
    const pump = diagnostics(idx, "file:///w/plc/PLC_1/blocks/Pump_DB.db").filter((d) => d.code === "UNKNOWN_DB_TYPE");
    expect(pump.map((d) => `${d.severity} ${d.message}`)).toEqual([
      'error "Pump" is not in this PLC: TIA Portal refuses to compile "Pump_DB" (data type "Pump" no longer exists)',
    ]);
    expect(idx.docs.get("file:///w/plc/PLC_1/blocks/Pump_DB.db")!.text.slice(pump[0]!.start, pump[0]!.end)).toBe('"Pump"');
    for (const f of ["plc/PLC_1/blocks/T_DB.db", "plc/PLC_1/blocks/T2_DB.db", "plc/PLC_1/blocks/Fan_DB.db", "export/Pump_DB.db"])
      expect(codes(idx, `file:///w/${f}`), f).not.toContain("error UNKNOWN_DB_TYPE");
  });
});

describe("block numbers", () => {
  // seen live on V20: TIA Portal takes a declared number another block has (a copied .s7dcl or SimaticML file)
  const sd = (name: string, number: number) => `{\n    S7_Language := "LAD";\n    S7_BlockNumber := "${number}"\n}\nFUNCTION "${name}" : Void\nEND_FUNCTION\n`;
  const xml = (type: string, name: string, number: number) => `<Document><SW.Blocks.${type} ID="0"><AttributeList><Name>${name}</Name><Number>${number}</Number></AttributeList></SW.Blocks.${type}></Document>\n`;

  it("two files of one PLC declaring one number for one kind are an error in both, known without TIA Portal", () => {
    const idx = new WorkspaceIndex();
    idx.set("file:///w/plc/PLC_1/blocks/Interlock.s7dcl", sd("Interlock", 10), 0);
    idx.set("file:///w/plc/PLC_1/blocks/Valves/Copy.s7dcl", sd("Copy", 10), 0);
    idx.set("file:///w/plc/PLC_1/blocks/Counter.xml", xml("FB", "Counter", 10), 0);
    idx.set("file:///w/plc/PLC_1/blocks/Data.xml", xml("GlobalDB", "Data", 3), 0);
    idx.set("file:///w/plc/PLC_1/blocks/Inst.xml", xml("InstanceDB", "Inst", 3), 0);
    idx.set("file:///w/plc/PLC_2/blocks/Interlock.s7dcl", sd("Interlock", 10), 0);
    const copy = diagnostics(idx, "file:///w/plc/PLC_1/blocks/Valves/Copy.s7dcl").find((d) => d.code === "DUPLICATE_NUMBER")!;
    expect(copy).toMatchObject({ severity: "error", message: "FC10 is declared in Interlock.s7dcl too: TIA Portal would give both blocks that number. Write a free FC number in one of the files instead" });
    expect(idx.docs.get("file:///w/plc/PLC_1/blocks/Valves/Copy.s7dcl")!.text.slice(copy.start, copy.end)).toBe('S7_BlockNumber := "10"');
    expect(codes(idx, "file:///w/plc/PLC_1/blocks/Interlock.s7dcl")).toContain("error DUPLICATE_NUMBER");
    // every kind of data block shares one range; an FB10 is not an FC10, nor a block of another PLC
    expect(codes(idx, "file:///w/plc/PLC_1/blocks/Data.xml")).toContain("error DUPLICATE_NUMBER");
    expect(codes(idx, "file:///w/plc/PLC_1/blocks/Counter.xml")).not.toContain("error DUPLICATE_NUMBER");
    expect(codes(idx, "file:///w/plc/PLC_2/blocks/Interlock.s7dcl")).not.toContain("error DUPLICATE_NUMBER");
  });
});
