// SPDX-License-Identifier: BUSL-1.1
// views/ comes with the repository. If it (or a folder in it) is a link or junction to somewhere else, `rung views`
// must neither write there nor prune (delete) the .yaml files it finds there.
import { expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeModelViews, writeTagViews } from "../src/index.js";

const TAGS = '<?xml version="1.0" encoding="utf-8"?><Document><SW.Tags.PlcTagTable ID="0"><AttributeList><Name>T</Name></AttributeList><ObjectList><SW.Tags.PlcTag ID="1"><AttributeList><DataTypeName>Bool</DataTypeName><LogicalAddress>%I0.0</LogicalAddress><Name>Start</Name></AttributeList></SW.Tags.PlcTag></ObjectList></SW.Tags.PlcTagTable></Document>';

function workspace(link: "views" | "views/tags" | "views/hardware" | "views/tags/Other") {
  const base = mkdtempSync(join(tmpdir(), "rung-views-links-"));
  const outside = join(base, "outside");
  mkdirSync(join(outside, "deep"), { recursive: true });
  writeFileSync(join(outside, "victim.yaml"), "mine: true\n");
  writeFileSync(join(outside, "deep", "victim.yaml"), "mine: true\n");
  const root = join(base, "ws");
  mkdirSync(join(root, "plc", "PLC_1", "tags"), { recursive: true });
  writeFileSync(join(root, "plc", "PLC_1", "tags", "T.tags.xml"), TAGS);
  const at = join(root, ...link.split("/"));
  mkdirSync(join(at, ".."), { recursive: true });
  symlinkSync(outside, at, "junction");
  return { root, outside };
}

it.each(["views", "views/tags"] as const)("rung views refuses a %s that leads out of the workspace", async (link) => {
  const { root, outside } = workspace(link);
  await expect(writeTagViews(root)).rejects.toMatchObject({ code: "PATH_ESCAPE" });
  expect(existsSync(join(outside, "victim.yaml"))).toBe(true);
  expect(existsSync(join(outside, "deep", "victim.yaml"))).toBe(true);
  expect(readdirSync(outside).sort()).toEqual(["deep", "victim.yaml"]);
});

it("model views refuse a scope folder that leads out of the workspace", async () => {
  const { root, outside } = workspace("views/hardware");
  const bridge = { describe: async () => ({ type: "Project", name: "P", attributes: {}, children: { Devices: [{ type: "Device", name: "PLC_1", attributes: {}, children: {} }] } }) };
  await expect(writeModelViews(root, bridge as never, ["hardware"])).rejects.toMatchObject({ code: "PATH_ESCAPE" });
  expect(readdirSync(outside).sort()).toEqual(["deep", "victim.yaml"]);
});

it("pruning never deletes through a link deeper in views/", async () => {
  const { root, outside } = workspace("views/tags/Other");
  await writeTagViews(root).catch(() => undefined);
  expect(readdirSync(outside).sort()).toEqual(["deep", "victim.yaml"]);
  expect(existsSync(join(outside, "deep", "victim.yaml"))).toBe(true);
});
