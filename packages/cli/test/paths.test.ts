// SPDX-License-Identifier: BUSL-1.1
import { describe, it, expect } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bridgeExecutable, installKind, installRoot, tiaOf, tiaOfProject, onlineExecutable } from "../src/paths.js";

describe("installRoot", () => {
  it("finds the installed online host and honors its explicit override", () => {
    const root = mkdtempSync(join(tmpdir(), "rung-online-path-"));
    mkdirSync(join(root, "bridge"));
    const host = join(root, "bridge", "rung-online.exe");
    writeFileSync(host, "");
    expect(onlineExecutable({ RUNG_HOME: root })).toBe(host);
    expect(onlineExecutable({ RUNG_HOME: root, RUNG_ONLINE_HOST: "custom.dll" })).toBe("custom.dll");
  });
  it("is the folder of rung.cjs, also when npm starts it through a link named rung", (ctx) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "rung-paths-")));
    const pkg = join(dir, "lib", "node_modules", "@rung-plc", "cli");
    mkdirSync(pkg, { recursive: true });
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(pkg, "rung.cjs"), "");
    expect(installRoot({}, join(pkg, "rung.cjs"))).toBe(pkg);
    try {
      symlinkSync(join(pkg, "rung.cjs"), join(dir, "bin", "rung"));
    } catch {
      return ctx.skip(); // Windows without the right to make links: npm makes rung.cmd there, which runs rung.cjs by its path
    }
    expect(installRoot({}, join(dir, "bin", "rung"))).toBe(pkg);
  });

  it("is none for a script that is not rung's, and RUNG_HOME wins", () => {
    expect(installRoot({}, join(tmpdir(), "vitest.mjs"))).toBeUndefined();
    expect(installRoot({ RUNG_HOME: "/opt/rung" }, "/whatever/rung.cjs")).toBe("/opt/rung");
  });

  it("tells npm, the VS Code extension, the release and a source checkout apart", () => {
    expect(installKind({}, "/usr/lib/node_modules/@rung-plc/cli/rung.cjs")).toBe("npm");
    expect(installKind({}, "/home/me/.config/Code/User/globalStorage/sa1ntsinner.rung-scl/rung-0.3.5/rung.cjs")).toBe("vscode");
    expect(installKind({}, "/opt/rung/rung.cjs")).toBe("exe");
    expect(installKind({}, join(tmpdir(), "vitest.mjs"))).toBe("source");
  });
});

describe("TIA Portal versions", () => {
  it("come from the project file's extension, and V20 is the default", () => {
    expect([tiaOfProject("D:/P/Line.ap19"), tiaOfProject("Line.AP21"), tiaOfProject("x.ap20"), tiaOfProject("x.project")]).toEqual(["V19", "V21", "V20", undefined]);
    expect([tiaOfProject("D:/P/Line.ap18"), tiaOf("V18"), bridgeExecutable({}, "V18").endsWith("rung-bridge-v18.exe")]).toEqual(["V18", "V18", true]);
    expect([tiaOf("V19"), tiaOf("V21"), tiaOf("CODESYS"), tiaOf(undefined)]).toEqual(["V19", "V21", "V20", "V20"]);
  });
});
