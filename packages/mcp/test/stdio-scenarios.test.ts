// SPDX-License-Identifier: BUSL-1.1
// Agent sessions against `rung mcp` over stdio, as an agent runs them: the built CLI, the process-level fake
// bridge, and the files an agent writes itself. Each scenario checks the tool sequence and where the files end up.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { session, type Session } from "./stdio-session.js";

let s: Session;
beforeAll(async () => { s = await session(); }, 60_000);
afterAll(async () => { await s?.close(); });

const file = (p: string) => join(s.root, ...p.split("/"));

describe("agent sessions over stdio", () => {
  it("find who writes this tag and change the limit", async () => {
    const usages = await s.call("rung_find_usages", { name: "Limits" });
    expect(usages.isError).toBe(false);
    const items = (usages.data as { items: { by: string; how: string; members?: { items: string[] } }[] }).items;
    expect(items.filter((u) => u.how === "writes").map((u) => u.by)).toEqual(["FC_Setup"]);
    expect(items.find((u) => u.how === "writes")!.members!.items).toEqual(["MaxSpeed"]);
    const setup = await s.call("rung_explain", { name: "FC_Setup" });
    const path = (setup.data as { path: string }).path;
    expect(path).toBe("plc/PLC_1/blocks/FC_Setup.scl");

    // the agent edits the file itself
    writeFileSync(file(path), readFileSync(file(path), "utf8").replace("50.0", "60.0"));
    expect((await s.call("rung_diagnostics", { path })).data).toMatchObject({ source: [] });
    expect((await s.call("rung_diff", { path })).text).toContain("+  \"Limits\".MaxSpeed := 60.0;");
    const preview = await s.call("rung_sync_preview");
    expect(preview.isError).toBe(false);
    expect((preview.data as { plan: { items: { path: string; action: string }[] } }).plan.items).toEqual([expect.objectContaining({ path, action: "update" })]);
    const sync = await s.call("rung_sync");
    expect(sync.isError, sync.text).toBe(false);
    expect(s.fake().objects.find((o) => o.address === "plc:PLC_1/blocks/FC_Setup")!.content).toContain("60.0");
    expect((await s.call("rung_diff", { path })).text).toBe("(no changes)");
  });

  it("add a test for FB_Conveyor and run it", async () => {
    mkdirSync(join(s.root, "tests"), { recursive: true });
    writeFileSync(join(s.root, "tests", "conveyor.test.yaml"), [
      "block: FB_Conveyor",
      "cases:",
      "  - name: starts below the limit",
      "    steps:",
      "      - set: { '\"Limits\".MaxSpeed': 60.0, Speed: 10.0, Start: true }",
      "      - cycle: 1",
      "      - expect: { Running: true, Setpoint: 10.0 }",
      "  - name: stop wins",
      "    steps:",
      "      - set: { '\"Limits\".MaxSpeed': 60.0, Speed: 10.0, Start: true, Stop: true }",
      "      - cycle: 1",
      "      - expect: { Running: false }",
      "",
    ].join("\n"));
    const run = await s.call("rung_test", { filter: "conveyor" });
    expect(run.isError, run.text).toBe(false);
    expect(run.data).toMatchObject({ files: 1, totalCases: 2, passed: 2, failed: 0, errors: [] });
    // one case alone, as rung test --case
    expect((await s.call("rung_test", { case: "tests/conveyor.test.yaml#1" })).data).toMatchObject({ totalCases: 1, passed: 1 });
    // a wrong expectation is a failure the agent can read
    writeFileSync(join(s.root, "tests", "conveyor.test.yaml"), readFileSync(join(s.root, "tests", "conveyor.test.yaml"), "utf8").replace("Running: false", "Running: true"));
    const failing = await s.call("rung_test", { filter: "conveyor" });
    expect(failing.data).toMatchObject({ passed: 1, failed: 1 });
    expect(JSON.stringify((failing.data as { failures: unknown[] }).failures)).toContain("Running");
  });

  it("why is this output false", async () => {
    const why = await s.call("rung_why", { path: "plc/PLC_1/blocks/FB_Conveyor.scl", name: "Running" });
    expect(why.isError, why.text).toBe(false);
    const writes = JSON.stringify(why.data);
    expect(writes).toContain("#Running := FALSE;");
    expect(writes).toContain("#Running := TRUE;");
    expect(writes).toContain("#Stop");
    // a variable the block does not have says so
    const typo = await s.call("rung_why", { path: "plc/PLC_1/blocks/FB_Conveyor.scl", name: "Runing" });
    expect([typo.isError, typo.text]).toEqual([true, "FB_Conveyor has no variable Runing: did you mean Running?"]);
  });

  it("sync my change", async () => {
    const path = "plc/PLC_1/blocks/FB_Conveyor.scl";
    writeFileSync(file(path), readFileSync(file(path), "utf8").replace("#Running := FALSE;", "#Running := FALSE;\n    #Setpoint := 0.0;"));
    expect((await s.call("rung_status")).data).toMatchObject({ watching: false, writes: "on" });
    const preview = await s.call("rung_sync_preview");
    expect((preview.data as { plan: { items: { path: string }[] } }).plan.items.map((e) => e.path)).toEqual([path]);
    // preview sends nothing
    expect(s.fake().objects.find((o) => o.address === "plc:PLC_1/blocks/FB_Conveyor")!.content).not.toContain("#Setpoint := 0.0;");
    const sync = await s.call("rung_sync");
    expect(sync.isError, sync.text).toBe(false);
    expect(sync.data).toMatchObject({ imported: 1 });
    expect(s.fake().objects.find((o) => o.address === "plc:PLC_1/blocks/FB_Conveyor")!.content).toContain("#Setpoint := 0.0;");
    expect((await s.call("rung_list", { status: "fileDirty" })).data).toMatchObject({ total: 0 });
  });

  it("compare with the PLC", async () => {
    const r = await s.call("rung_compare");
    expect(r.isError, r.text).toBe(false);
    expect(r.data).toMatchObject({ device: "PLC_1", state: "FolderContentsDifferent", items: [{ state: "Different", file: "plc/PLC_1/blocks/FB_Conveyor.scl" }] });
  });
});
