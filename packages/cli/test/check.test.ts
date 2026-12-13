// SPDX-License-Identifier: BUSL-1.1
import { describe, it, expect } from "vitest";
import { formatChecks, runChecks, type Probes, type WindowsInventory } from "@rung/core";

function probes(o: Partial<Probes> & { inv?: Partial<WindowsInventory>; on?: string[] } = {}): Probes {
  const inv: WindowsInventory = { installed: [], opennessApis: [], inOpennessGroup: false, twincatDir: null, codesys: [], ...o.inv };
  return {
    platform: "win32",
    nodeVersion: "v24.1.0",
    home: "C:\\Users\\me",
    exists: () => false,
    which: (c) => ((o.on ?? []).includes(c) ? `C:\\bin\\${c}.exe` : null),
    windows: async () => inv,
    vscodeExtensions: async () => [],
    zedExtensions: () => null,
    bridgeWhitelisted: async () => "missing",
    ...o,
  };
}
const byId = async (p: Probes) => Object.fromEntries((await runChecks(p)).map((i) => [i.id, i]));

describe("rung check", () => {
  it("on a bare Windows PC says what to install for each platform, with links", async () => {
    const r = await byId(probes());
    expect(r.tia).toMatchObject({ status: "missing", link: expect.stringContaining("siemens.com") });
    expect(r.twincat).toMatchObject({ status: "missing", fix: expect.stringMatching(/TE1000/) });
    expect(r.codesys).toMatchObject({ status: "missing", link: expect.stringContaining("codesys") });
    expect(r.git).toMatchObject({ status: "missing" });
    expect(r["openness-group"]).toBeUndefined(); // only asked about when TIA is there
  });

  it("with TIA Portal installed checks Openness, the group and the whitelist", async () => {
    const r = await byId(
      probes({
        inv: { installed: [{ name: "Siemens Totally Integrated Automation Portal V20 - STEP 7 Single SetupPackage  V20.0", version: "20.00.0000" }, { name: "SIMATIC S7-PLCSIM V20", version: "S7-PLCSIM V20" }], opennessApis: ["V20"], inOpennessGroup: false },
        bridgeWhitelisted: async () => "stale",
      }),
    );
    expect(r.tia).toMatchObject({ status: "ok", detail: "V20" });
    expect(r.openness).toMatchObject({ status: "ok" });
    expect(r["openness-group"]).toMatchObject({ status: "missing", fix: expect.stringMatching(/administrator.*sign out and back in/) });
    expect(r.whitelist).toMatchObject({ status: "missing", fix: "rung setup openness", detail: expect.stringMatching(/changed/) });
    expect(r.plcsim).toMatchObject({ status: "ok", detail: "V20" });
  });

  it("finds Openness where TIA Portal setup registered it, also on another drive (issue #3, V21 on D:)", async () => {
    const installed = ["V20", "V21"].map((v) => ({ name: `Siemens Totally Integrated Automation Portal ${v} - STEP 7 Single SetupPackage  ${v}.0`, version: `${v.slice(1)}.00.0000` }));
    const opennessRegistered = [
      { version: "V20", path: "D:\\Program Files\\Siemens\\Automation\\Portal V20\\PublicAPI\\V20\\Siemens.Engineering.dll" },
      { version: "V21", path: "D:\\Program Files\\Siemens\\Automation\\Portal V21\\PublicAPI\\V21\\net48\\Siemens.Engineering.Base.dll" },
      { version: "V19", path: "D:\\gone\\Siemens.Engineering.dll" }, // left behind by an uninstall
    ];
    const r = await byId(probes({ inv: { installed, opennessRegistered, inOpennessGroup: true }, exists: (p) => p.startsWith("D:\\Program Files\\") }));
    expect(r.openness).toMatchObject({ status: "ok", detail: "V20, V21" });
  });

  it("when rung's bridge is not found, says so instead of sending you to rung setup openness, which needs it", async () => {
    const tia = { installed: [{ name: "Siemens Totally Integrated Automation Portal V20 - STEP 7 Single SetupPackage  V20.0", version: "20.00.0000" }], opennessApis: ["V20"], inOpennessGroup: true };
    const r = await byId(probes({ inv: tia, bridgeWhitelisted: async () => "unknown" }));
    expect(r.whitelist).toMatchObject({ status: "warn", detail: expect.stringContaining("could not find the rung bridge"), fix: "Keep the bridge folder of the release next to rung.exe, then run rung setup openness" });
  });

  it("names the way back to the bridge the way rung was installed", async () => {
    const tia = { installed: [{ name: "Siemens Totally Integrated Automation Portal V20 - STEP 7 Single SetupPackage  V20.0", version: "20.00.0000" }], opennessApis: ["V20"], inOpennessGroup: true };
    const fix = async (install: Probes["install"]) => (await byId(probes({ inv: tia, install, bridgeWhitelisted: async () => "unknown" }))).whitelist!.fix;
    expect(await fix("npm")).toBe("Reinstall rung (npm install -g @rung-plc/cli), then run rung setup openness");
    expect(await fix("vscode")).toBe("Reinstall the rung extension in VS Code, then run rung setup openness");
    expect(await fix("source")).toBe("Build the bridge (dotnet build bridge/src/Rung.Bridge.V20 -c Release), then run rung setup openness");
  });

  it("lists several TIA Portal versions in order, whatever order Windows lists them in", async () => {
    const installed = ["V18", "V21", "V19", "V20"].map((v) => ({ name: `Siemens Totally Integrated Automation Portal ${v} - STEP 7 Single SetupPackage  ${v}.0`, version: `${v.slice(1)}.00.0000` }));
    const r = await byId(probes({ inv: { installed, opennessApis: ["V20"], inOpennessGroup: true } }));
    expect(r.tia).toMatchObject({ status: "ok", detail: "V18, V19, V20, V21" });
    expect(r.openness).toMatchObject({ status: "warn", detail: "V20", fix: expect.stringContaining("V21") });
  });

  it("reports an unreadable user group check without claiming the user is out of the group", async () => {
    const installed = [{ name: "Siemens Totally Integrated Automation Portal V21 - STEP 7", version: "21.0" }];
    const r = await byId(probes({ inv: { installed, opennessApis: ["V21"], inOpennessGroup: null } }));
    expect(r["openness-group"]).toMatchObject({ status: "warn", detail: "could not check group membership" });
    expect(r["openness-group"]?.fix).not.toContain("net localgroup");
  });

  it("without the rung extension in VS Code, names the command that installs it from the Marketplace", async () => {
    const r = await byId(probes({ on: ["code"] }));
    expect(r.vscode).toMatchObject({ status: "warn", fix: "rung setup, or: code --install-extension sa1ntsinner.rung-scl" });
  });

  it("finds editors, rung extensions and agents", async () => {
    const r = await byId(probes({ on: ["code", "claude", "git"], vscodeExtensions: async () => ["sa1ntsinner.rung-scl"], exists: (p) => p.endsWith(".codex") }));
    expect(r.vscode).toMatchObject({ status: "ok", detail: "rung extension installed" });
    expect(r.claude).toMatchObject({ status: "ok" });
    expect(r.codex).toMatchObject({ status: "ok", detail: expect.stringContaining(".codex") });
    expect(r.cursor).toMatchObject({ status: "missing" });
  });

  it("on Linux explains that TIA Portal needs Windows instead of claiming it is missing", async () => {
    const r = await byId(probes({ platform: "linux" }));
    expect(r.tia).toMatchObject({ status: "na", fix: expect.stringMatching(/Windows only/) });
    expect(r.twincat).toBeUndefined();
  });

  it("prints fixes only for what is not ok", async () => {
    const text = formatChecks(await runChecks(probes({ on: ["git"] })), false);
    expect(text).toMatch(/✓ Git/);
    expect(text).toMatch(/· TIA Portal \(STEP 7\)\n.*\n\s+→ Install TIA Portal/);
    expect(text).not.toMatch(/✓ Git\n\s+→/);
  });
});
