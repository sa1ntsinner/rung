// SPDX-License-Identifier: BUSL-1.1
// What a source import lost (SOURCE_LOSS) reaches the person even when a later import of the same pass is interrupted,
// when the pass is retried, when the object changes before recovery, and when recovery itself is interrupted.
import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateStore, defaultConfig, normalizeText } from "@rung/core";
import { BridgeError } from "@rung/bridge-client";
import { syncOnce } from "../src/index.js";
import { FakeBridge } from "./fake-bridge.js";

const addr = (n: string) => "plc:PLC_1/blocks/" + n;
const reset = (n: string) => `In ${n}, TIA Portal's import of the SCL text reset what the text cannot hold (automatic ENO was on and is now off)`;
const unverified = (n: string) => `In ${n}, rung could not verify the settings and texts its source text cannot hold; check them in TIA Portal.`;

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "rung-loss-"));
  const b = new FakeBridge();
  for (const n of ["A", "B"]) b.add(addr(n), { content: `FUNCTION "${n}" : Void\nBEGIN\n  // 0\nEND_FUNCTION\n` });
  const config = defaultConfig(b.info.path, "V20", "fake");
  config.sync.backup = "off";
  const open = () => StateStore.open(root, { projectPath: b.info.path, tiaVersion: "V20", devices: [] });
  const t = {
    state: await open(),
    stop: "",
    /** the next import of `stop` is refused as stale first (the pass is then retried) */
    staleFirst: false,
    async reopen() {
      await t.state.close();
      t.state = await open();
    },
    edit: (n: string, i: number) => writeFileSync(join(root, `plc/PLC_1/blocks/${n}.scl`), `FUNCTION "${n}" : Void\nBEGIN\n  // ${i}\nEND_FUNCTION\n`),
    sync: () => syncOnce(root, b, t.state, { config }),
    bridge: b,
  };
  const landed = new Set<string>();
  const losses: Record<string, string[]> = {};
  b.compile = async () => [];
  Object.assign(b, {
    receipts: async (ids: string[]) => ids.filter((id) => landed.has(id)),
    receiptLosses: async (ids: string[]) => Object.fromEntries(ids.filter((id) => losses[id]).map((id) => [id, losses[id]!])),
  });
  b.importObject = async (address, _form, path, _rev, op) => {
    const n = address.split("/").pop()!;
    if (address === t.stop && t.staleFirst) {
      t.staleFirst = false;
      throw new BridgeError("STALE_REVISION", "stale");
    }
    b.edit(address, { ".scl": normalizeText(readFileSync(path, "utf8")) });
    landed.add(op!);
    if (address === t.stop) {
      // the source landed; the bridge stopped before the keep step finished, or its answer was lost
      losses[op!] = [unverified(n)];
      throw new BridgeError("OUTCOME_UNKNOWN", "lost reply");
    }
    losses[op!] = [reset(n)];
    return { ...(await b.exportObject(address, "auto", mkdtempSync(join(root, "ret-")))), sourceWarnings: [reset(n)] };
  };
  return t;
}

const lossOf = (r: { warnings: { address: string; code: string; message?: string }[] }) =>
  r.warnings.filter((w) => w.code === "SOURCE_LOSS").map((w) => w.address.split("/").pop() + ": " + w.message);

describe("source loss warnings", () => {
  it.each([false, true])("retries a warning when saving reported fails (reopen: %s)", async (reopen) => {
    const t = await fixture();
    try {
      await t.sync();
      t.state.addLosses("one", addr("A"), [reset("A")]);
      await t.state.flush();
      const flush = t.state.flush.bind(t.state);
      t.state.flush = async (force) => {
        if (!t.state.pendingLosses().length) throw new Error("state write failed");
        await flush(force);
      };
      await expect(t.sync()).rejects.toThrow("state write failed");
      t.state.flush = flush;
      if (reopen) await t.reopen();
      expect(lossOf(await t.sync())).toEqual([`A: ${reset("A")}`]);
      expect(lossOf(await t.sync())).toEqual([]);
    } finally {
      await t.state.close();
    }
  });

  it("reports a loss of one import when a later import of the same pass is interrupted", async () => {
    const t = await fixture();
    try {
      await t.sync();
      t.edit("A", 1);
      expect(lossOf(await t.sync())).toEqual([`A: ${reset("A")}`]);
      t.edit("A", 2);
      t.edit("B", 1);
      t.stop = addr("B");
      await expect(t.sync()).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      t.stop = "";
      await t.reopen();
      const r = await t.sync();
      // A's loss of the interrupted pass, and B's: it landed, but the keep step was never confirmed
      expect(lossOf(r).sort()).toEqual([`A: ${reset("A")}`, `B: ${unverified("B")}`]);
      expect(t.state.get(addr("A"))!.status).toBe("synced");
      expect(t.state.get(addr("B"))!.status).toBe("synced");
      // said once: the next pass is quiet
      expect(lossOf(await t.sync())).toEqual([]);
    } finally {
      await t.state.close();
    }
  });

  it("keeps a loss through a stale retry whose second pass is interrupted", async () => {
    const t = await fixture();
    try {
      await t.sync();
      t.edit("A", 2);
      t.edit("B", 1);
      t.stop = addr("B");
      t.staleFirst = true;
      // A lands with a loss, B is refused as stale, and the retry pass loses B's answer
      await expect(t.sync()).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      t.stop = "";
      await t.reopen();
      expect(lossOf(await t.sync()).sort()).toEqual([`A: ${reset("A")}`, `B: ${unverified("B")}`]);
      expect(lossOf(await t.sync())).toEqual([]);
    } finally {
      await t.state.close();
    }
  });

  it("keeps a loss when the object changes in TIA Portal before recovery", async () => {
    const t = await fixture();
    try {
      await t.sync();
      t.edit("A", 2);
      t.edit("B", 1);
      t.stop = addr("B");
      await expect(t.sync()).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      t.stop = "";
      await t.reopen();
      t.bridge.edit(addr("A"), { ".scl": 'FUNCTION "A" : Void\nBEGIN\n  // later edit in TIA\nEND_FUNCTION\n' });
      expect(lossOf(await t.sync()).sort()).toEqual([`A: ${reset("A")}`, `B: ${unverified("B")}`]);
      expect(lossOf(await t.sync())).toEqual([]);
    } finally {
      await t.state.close();
    }
  });

  it("keeps a recovered loss when the recovery pass is interrupted too", async () => {
    const t = await fixture();
    try {
      await t.sync();
      t.edit("B", 1);
      t.stop = addr("B");
      await expect(t.sync()).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      await t.reopen();
      // the recovery pass sends A, whose answer is lost as well
      t.edit("A", 3);
      t.stop = addr("A");
      await expect(t.sync()).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      t.stop = "";
      await t.reopen();
      expect(lossOf(await t.sync()).sort()).toEqual([`A: ${unverified("A")}`, `B: ${unverified("B")}`]);
      expect(lossOf(await t.sync())).toEqual([]);
    } finally {
      await t.state.close();
    }
  });
});
