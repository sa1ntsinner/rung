// SPDX-License-Identifier: MIT
// The manifest's new contributions are wired: every command a walkthrough, menu or view uses exists, and every page
// a walkthrough step shows is there.
import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(__dirname, "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const commands = new Set<string>(pkg.contributes.commands.map((c: { command: string }) => c.command));

describe("manifest", () => {
  it("hides PLC mutations from menus and keybindings while read-only", () => {
    const guarded = new Set(["rung.download", "rung.live.modify", "rung.live.run", "rung.live.stop", "rung.writes.on", "rung.projectAssets.apply", "rung.changes.sync"]);
    for (const command of guarded) expect(pkg.contributes.menus.commandPalette.find((item: { command: string }) => item.command === command)?.when ?? "").toContain("!rung.readOnly");
    for (const items of Object.values(pkg.contributes.menus) as { command?: string; when?: string }[][]) {
      for (const item of items) if (guarded.has(item.command ?? "")) expect(item.when).toContain("!rung.readOnly");
    }
    for (const item of pkg.contributes.keybindings) if (guarded.has(item.command)) expect(item.when).toContain("!rung.readOnly");
  });
  it("a folder without rung.toml shows no Project buttons that need one, only the output", () => {
    for (const item of pkg.contributes.menus["view/title"] as { command: string; when: string }[]) {
      if (!/view == rung\.project\b/.test(item.when) || item.command === "rung.showOutput") continue;
      expect(item.when, item.command).toContain("rung.workspace");
    }
  });
  it("a folder with tests and no rung.toml offers to run them before it offers TIA Portal", () => {
    const welcome = pkg.contributes.viewsWelcome.filter((w: { view: string; when?: string }) => w.view === "rung.project" && /!rung\.workspace/.test(w.when ?? ""));
    const tests = welcome.find((w: { when: string }) => /(^|&& )rung\.hasTests/.test(w.when));
    expect(tests?.contents).toMatch(/^[^\n]*without TIA Portal[^\n]*\n\[Run Tests\]\(command:testing\.runAll\)/);
    expect(welcome.filter((w: { when: string }) => !/rung\.hasTests/.test(w.when))).toEqual([]);
    expect(readFileSync(join(root, "src", "testing.ts"), "utf8")).toContain('"setContext", "rung.hasTests"');
  });
  it("needs a VS Code whose Node.js runs the rung it brings (Node.js 22: VS Code 1.101, Electron 35)", () => {
    expect(pkg.engines.vscode).toBe("^1.101.0");
  });
  it("enables encoding detection for legacy SCL exports", () => {
    expect(pkg.contributes.configurationDefaults["[scl]"]).toMatchObject({
      "files.autoGuessEncoding": true,
      "files.candidateGuessEncodings": ["utf8", "windows1252"],
    });
  });
  it("completes the computer check on readiness rather than a command click", () => {
    const step = pkg.contributes.walkthroughs.find((w: { id: string }) => w.id === "rung.getStarted").steps.find((s: { id: string }) => s.id === "check");
    expect(step.completionEvents).toEqual(["onContext:rung.tiaReady"]);
    expect(step.when).toBe("rung.workspace");
  });
  it("offers release in the PLC title menu", () => {
    expect(commands.has("rung.session.release")).toBe(true);
    expect(pkg.contributes.menus["view/title"].some((m: { command: string; when?: string }) => m.command === "rung.session.release" && m.when?.includes("rung.plc"))).toBe(true);
  });
  it("the getting-started walkthrough runs existing commands and has its pages", () => {
    const w = pkg.contributes.walkthroughs.find((x: { id: string }) => x.id === "rung.getStarted");
    expect(w.steps.filter((s: { when?: string }) => !s.when).map((s: { id: string }) => s.id)).toEqual(["declarations", "usages", "test", "debug", "project"]);
    expect(w.steps.filter((s: { when?: string }) => s.when === "rung.workspace").map((s: { id: string }) => s.id)).toEqual(["check", "preview", "writes"]);
    for (const s of w.steps) {
      for (const m of String(s.description).matchAll(/command:([\w.]+)/g)) expect(commands.has(m[1]!)).toBe(true);
      expect(existsSync(join(root, s.media.markdown))).toBe(true);
      for (const e of s.completionEvents ?? []) if (e.startsWith("onCommand:")) expect(commands.has(e.slice(10))).toBe(true);
    }
  });

  it("declarations and usages contributions exist and are reachable", () => {
    for (const c of ["rung.declarations.open", "rung.usages.show", "rung.usages.refresh", "rung.usages.pick"]) expect(commands.has(c)).toBe(true);
    expect(pkg.contributes.views.rung.some((v: { id: string }) => v.id === "rung.usages")).toBe(true);
    expect(pkg.activationEvents).toContain("onWebviewPanel:rung.declarations");
    expect(pkg.contributes.menus["editor/title"].some((m: { command: string }) => m.command === "rung.declarations.open")).toBe(true);
  });

  it("no two keybindings share a key (Alt+Q D is download; declarations are Alt+Q A)", () => {
    const keys = pkg.contributes.keybindings.map((k: { key: string }) => k.key);
    expect(keys.filter((k: string, i: number) => keys.indexOf(k) !== i)).toEqual([]);
    expect(pkg.contributes.keybindings.find((k: { command: string }) => k.command === "rung.declarations.open").key).toBe("alt+q a");
  });

  it("declares every rung setting the extension reads", () => {
    const declared = new Set(pkg.contributes.configuration.flatMap((c: { properties: object }) => Object.keys(c.properties)));
    const src = (f: string) => readFileSync(join(root, "src", f), "utf8");
    const read = [
      ...[...src("commands/init.ts").matchAll(/getConfiguration\("rung"\)\.get<[^>]+>\("([\w.]+)"/g)].map((m) => `rung.${m[1]}`),
      ...[...src("settings.ts").matchAll(/\bc\.get<[^(]+>\("([\w.]+)"/g)].map((m) => `rung.${m[1]}`),
    ];
    expect(read.length).toBeGreaterThan(10);
    expect(read).toContain("rung.remote.host");
    for (const key of read) expect(declared.has(key), key).toBe(true);
  });

  it("no two commands in the palette share a title", () => {
    const hidden = new Set(pkg.contributes.menus.commandPalette.filter((m: { when?: string }) => m.when === "false").map((m: { command: string }) => m.command));
    const titles = pkg.contributes.commands.filter((c: { command: string }) => !hidden.has(c.command)).map((c: { title: string }) => c.title);
    expect(titles.filter((t: string, i: number) => titles.indexOf(t) !== i)).toEqual([]);
  });

  it("the eye in the editor title shows and hides values in the code, apart from the Live Values view", () => {
    const title = (id: string) => pkg.contributes.commands.find((c: { command: string }) => c.command === id)?.title;
    expect(title("rung.monitor.toggle")).toBe("Show Values in Code");
    expect(title("rung.monitor.stop")).toBe("Hide Values in Code");
    expect(pkg.contributes.commands.filter((c: { title: string }) => c.title === "Live Values").map((c: { command: string }) => c.command)).toEqual([]);
    expect(pkg.contributes.views.rung.find((v: { id: string }) => v.id === "rung.live").name).toBe("Live Values");
    expect(pkg.contributes.keybindings.find((k: { key: string }) => k.key === "alt+q v").command).toBe("rung.monitor.toggle");
    expect(pkg.contributes.menus.commandPalette.find((m: { command: string }) => m.command === "rung.monitor.toggle")?.when).toContain("!rung.monitoring");
  });

  it("every command in a menu is a contributed command", () => {
    for (const [, items] of Object.entries(pkg.contributes.menus as Record<string, { command?: string }[]>)) for (const i of items) if (i.command) expect(commands.has(i.command)).toBe(true);
  });
});
