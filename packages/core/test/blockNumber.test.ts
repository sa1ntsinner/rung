// SPDX-License-Identifier: BUSL-1.1
import { describe, it, expect } from "vitest";
import { blockNumberKind, declaredBlockNumber } from "../src/index.js";

describe("the block number a file declares", () => {
  it("reads SD's header, SimaticML's block attributes and a source's absolute block name", () => {
    expect(declaredBlockNumber("s7dcl", '{\n    S7_Language := "LAD";\n    S7_BlockNumber := "10"\n}\nFUNCTION "P_SdDup" : Void\n')).toEqual({ kind: "FC", number: 10, as: 'S7_BlockNumber := "10"' });
    expect(declaredBlockNumber("s7dcl", '{\r\n    S7_BlockNumber := "30"\r\n}\r\nFUNCTION_BLOCK "Fx_LadFb"\r\n')?.kind).toBe("FB");
    expect(declaredBlockNumber("s7dcl", '{\n    S7_Language := "LAD";\n}\nFUNCTION "Fx_LadInterlock" : Void\n    {\n      S7_BlockNumber := "7"\n    }\n')).toBeUndefined();
    const xml = (type: string, attrs: string) => `<Document><SW.Blocks.${type} ID="0"><AttributeList>${attrs}</AttributeList></SW.Blocks.${type}></Document>`;
    expect(declaredBlockNumber("xml", xml("FC", "<Name>P</Name><Number>10</Number>"))).toEqual({ kind: "FC", number: 10, as: "<Number>10</Number>" });
    expect(declaredBlockNumber("xml", xml("InstanceDB", "<Number>4</Number>"))?.kind).toBe("DB");
    // a member's attributes inside the interface are not the block's
    expect(declaredBlockNumber("xml", xml("FB", '<Interface><Sections><Member Name="a"><AttributeList><Number>3</Number></AttributeList></Member></Sections></Interface><Name>P</Name>'))).toBeUndefined();
    expect(declaredBlockNumber("xml", xml("FB", '<Interface><Sections><Member Name="a"><AttributeList></AttributeList></Member></Sections></Interface><Name>P</Name><Number>8</Number>'))?.number).toBe(8);
    expect(declaredBlockNumber("xml", '<Document><SW.Types.PlcStruct ID="0"><AttributeList><Number>1</Number></AttributeList></SW.Types.PlcStruct></Document>')).toBeUndefined();
    expect(declaredBlockNumber("scl", "FUNCTION FC 10 : Void\nBEGIN\nEND_FUNCTION\n")).toEqual({ kind: "FC", number: 10, as: "FC 10" });
    expect(declaredBlockNumber("db", "data_block db1\nBEGIN\nEND_DATA_BLOCK\n")?.kind).toBe("DB");
    // TIA Portal ignores the attribute in a source
    expect(declaredBlockNumber("scl", "FUNCTION \"P\" : Void\n{ S7_BlockNumber := '10' }\nBEGIN\nEND_FUNCTION\n")).toBeUndefined();
    expect(declaredBlockNumber("udt", 'TYPE "T"\nEND_TYPE\n')).toBeUndefined();
  });

  it.each([" 10", "10\t", "+10", " +010 "])("reads the number %j as TIA Portal does", number => {
    expect(declaredBlockNumber("s7dcl", '{ S7_BlockNumber := "' + number + '"; }\nFUNCTION "Copy" : Void')?.number).toBe(10);
    expect(declaredBlockNumber("xml", "<Document><SW.Blocks.FC><AttributeList><Number>" + number + "</Number></AttributeList></SW.Blocks.FC></Document>")?.number).toBe(10);
  });

  it("reads mixed-case SD headers", () => {
    expect(declaredBlockNumber("s7dcl", '{ s7_blocknumber := "10"; }\nfUnCtIoN "Copy" : Void')).toMatchObject({ kind: "FC", number: 10 });
  });

  it("skips source comments, including old declarations", () => {
    expect(declaredBlockNumber("scl", "FUNCTION (* note *) FC 1 : Void")).toEqual({ kind: "FC", number: 1, as: "FC 1" });
    expect(declaredBlockNumber("db", "(*\nDATA_BLOCK DB 99\n*) DATA_BLOCK DB (* old *) 5")?.number).toBe(5);
    expect(declaredBlockNumber("awl", "// (*\nFUNCTION_BLOCK // motor\n FB2")?.kind).toBe("FB");
    expect(declaredBlockNumber("scl", '(*\nFUNCTION FC 1\n*) FUNCTION "Meter" : Void')).toBeUndefined();
  });

  it("puts every kind of data block in one range", () => {
    expect(["GlobalDB", "InstanceDB", "ArrayDB", "FC", "FB", "OB", undefined].map(blockNumberKind)).toEqual(["DB", "DB", "DB", "FC", "FB", "OB", undefined]);
  });
});
