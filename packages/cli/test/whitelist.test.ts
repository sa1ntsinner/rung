// SPDX-License-Identifier: BUSL-1.1
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WindowsInventory } from "@rung/core";
import { describe, expect, it } from "vitest";
import { bridgesHere, entryStatus, whitelistKey } from "../src/setup.js";

const entry = (path: string, hash = "B9R84T8U=") =>
  `HKEY_LOCAL_MACHINE\\SOFTWARE\\Siemens\\Automation\\Openness\\20.0\\Whitelist\\rung-bridge-v20.exe\\Entry\r\n    Path    REG_SZ    ${path}\r\n    DateModified    REG_SZ    2026/10/04 13:10:54.000\r\n    FileHash    REG_SZ    ${hash}\r\n`;
const EXT = "C:\\Users\\me\\.vscode\\extensions\\sa1ntsinner.rung-scl-0.2.0\\rung\\bridge\\rung-bridge-v20.exe";
const COPY = "C:\\Users\\me\\AppData\\Roaming\\Code\\User\\globalStorage\\sa1ntsinner.rung-scl\\rung-0.2.0+abc\\bridge\\rung-bridge-v20.exe";
const MTIME = new Date("2026-10-04T13:10:54.000Z");

describe("the Openness whitelist entry, as TIA Portal reads it", () => {
  it("is ok only for the same file at the same path", () => {
    expect(entryStatus(entry(EXT), EXT, "B9R84T8U=", MTIME)).toBe("ok");
    expect(entryStatus(entry(EXT.toUpperCase()), EXT, "B9R84T8U=", MTIME)).toBe("ok");
    // the same bridge copied elsewhere (the extension's storage folder): TIA Portal still asks
    expect(entryStatus(entry(EXT), COPY, "B9R84T8U=", MTIME)).toBe("stale");
    // another build at the same path
    expect(entryStatus(entry(EXT, "OTHER="), EXT, "B9R84T8U=", MTIME)).toBe("stale");
    expect(entryStatus("", EXT, "B9R84T8U=", MTIME)).toBe("missing");
  });

  it("reads reg export's format too (UTF-16 on disk, so a user folder outside ASCII stays intact)", () => {
    const jorg = "C:\\Users\\Jörg\\AppData\\Roaming\\Code\\User\\globalStorage\\sa1ntsinner.rung-scl\\rung-0.2.0+abc\\bridge\\rung-bridge-v20.exe";
    const exported = `Windows Registry Editor Version 5.00\r\n\r\n[HKEY_LOCAL_MACHINE\\SOFTWARE\\Siemens\\Automation\\Openness\\20.0\\Whitelist\\rung-bridge-v20.exe\\Entry]\r\n"Path"="${jorg.split("\\").join("\\\\")}"\r\n"DateModified"="2026/10/04 13:10:54.000"\r\n"FileHash"="B9R84T8U="\r\n`;
    expect(entryStatus(exported, jorg, "B9R84T8U=", MTIME)).toBe("ok");
    expect(entryStatus(exported, EXT, "B9R84T8U=", MTIME)).toBe("stale");
  });

  it("requires the timestamp and path the bridge checks, even when the hash matches", () => {
    const mtime = new Date("2026-10-04T13:10:54.001Z");
    expect(entryStatus(entry(EXT), EXT, "B9R84T8U=", mtime)).toBe("stale");
    expect(entryStatus(entry(EXT).replace(/    Path.*\r\n/, ""), EXT, "B9R84T8U=", MTIME)).toBe("stale");
  });
});

describe("where TIA Portal keeps its Openness allow list", () => {
  it("per version up to V20, in one AllowList from V21 on (seen on V21: entries in 21.0\\Whitelist are not read)", () => {
    expect(whitelistKey("20.0", "C:\\b\\rung-bridge-v20.exe")).toBe("HKLM\\SOFTWARE\\Siemens\\Automation\\Openness\\20.0\\Whitelist\\rung-bridge-v20.exe\\Entry");
    expect(whitelistKey("19.0", "C:\\b\\rung-bridge-v19.exe")).toBe("HKLM\\SOFTWARE\\Siemens\\Automation\\Openness\\19.0\\Whitelist\\rung-bridge-v19.exe\\Entry");
    expect(whitelistKey("21.0", "C:\\b\\rung-bridge-v21.exe")).toBe("HKLM\\SOFTWARE\\Siemens\\Automation\\Openness\\AllowList\\rung-bridge-v21.exe\\Entry");
  });
});

describe("the bridges rung checks and registers", () => {
  it("finds the bridges for TIA Portal installations listed in the registry", async () => {
    const root = mkdtempSync(join(tmpdir(), "rung-bridges-"));
    const folder = join(root, "bridge");
    mkdirSync(folder);
    for (const v of ["19", "20", "21"]) writeFileSync(join(folder, `rung-bridge-v${v}.exe`), "");
    const inventory: WindowsInventory = {
      installed: ["20", "21"].map((v) => ({ name: `Siemens Totally Integrated Automation Portal V${v} - STEP 7`, version: `${v}.00.0000` })),
      opennessApis: [],
      inOpennessGroup: true,
      twincatDir: null,
      codesys: [],
    };
    const env = { RUNG_HOME: root, ProgramFiles: join(root, "unused-program-files") };
    expect(await bridgesHere(env, inventory)).toEqual([
      { exe: join(folder, "rung-bridge-v20.exe"), version: "20.0" },
      { exe: join(folder, "rung-bridge-v21.exe"), version: "21.0" },
    ]);
  });

  it("is the one RUNG_BRIDGE names when it is set: the bridge sync and watch start", async () => {
    expect(await bridgesHere({ RUNG_BRIDGE: "D:/dev/rung-bridge-v21.exe" })).toEqual([{ exe: "D:/dev/rung-bridge-v21.exe", version: "21.0" }]);
    expect(await bridgesHere({ RUNG_BRIDGE: "D:/dev/fake-bridge.exe" })).toEqual([{ exe: "D:/dev/fake-bridge.exe", version: "20.0" }]);
  });
});
