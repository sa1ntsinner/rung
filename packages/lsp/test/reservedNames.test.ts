// SPDX-License-Identifier: BUSL-1.1
import { describe, it, expect } from "vitest";
import { WorkspaceIndex, diagnostics } from "../src/index.js";

describe("a name SCL reserves", () => {
  it("is refused as a variable's name unless it is quoted, as TIA Portal refuses it", () => {
    const i = new WorkspaceIndex();
    const uri = "file:///w/plc/P/blocks/FB_T.scl";
    i.set(uri, 'FUNCTION_BLOCK "FB_T"\nVAR_INPUT\n  tod : Time_Of_Day;\n  "date" : Date;\n  plain : Int;\n  s : Struct\n    time : Time;\n  END_STRUCT;\nEND_VAR\nBEGIN\n  ;\nEND_FUNCTION_BLOCK\n', 0);
    const d = diagnostics(i, uri).filter((x) => x.code === "RESERVED_NAME");
    expect(d.map((x) => x.message)).toEqual([
      'tod is a word SCL reserves: TIA Portal refuses it as a name; call it otherwise, or write it in quotes ("tod")',
      'time is a word SCL reserves: TIA Portal refuses it as a name; call it otherwise, or write it in quotes ("time")',
    ]);
  });
});

describe("a block header word", () => {
  it("is refused as a member name, as TIA Portal V20 and V21 refuse Name, Author and Family in a source", () => {
    const i = new WorkspaceIndex();
    const uri = "file:///w/plc/P/types/T.udt";
    i.set(uri, 'TYPE "T"\nVERSION : 0.1\n   STRUCT\n      Name : Int;\n      Author : Int;\n      Family : Int;\n      "Title" : Int;\n   END_STRUCT;\n\nEND_TYPE\n', 0);
    expect(diagnostics(i, uri).filter((x) => x.code === "RESERVED_NAME").map((x) => x.message.split(" ")[0])).toEqual(["Name", "Author", "Family"]);
  });
});
