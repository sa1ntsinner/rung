// SPDX-License-Identifier: MIT
const assert = require("node:assert/strict");
const { writeFileSync, readFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const { join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const vscode = require("vscode");

const { UPDATE_CASE: phase, UPDATE_FROM: from, UPDATE_PROFILE: user, UPDATE_SHOTS: shots } = process.env;
const host = "engineer@tia-upgrade.invalid";
const notice = "Writes to TIA Portal are off. Your edits stay in the files.";

async function eventually(fn) {
  for (let i = 0; i < 100; i++) {
    const result = await fn();
    if (result) return result;
    await delay(50);
  }
  assert.fail("Timed out waiting for the VS Code workbench");
}

async function workbench() {
  const [port] = readFileSync(join(user, "DevToolsActivePort"), "utf8").split(/\r?\n/);
  const page = await eventually(async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json())
    .find((target) => target.url.includes("workbench.html")));
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  let id = 0;
  return {
    request(method, params = {}) {
      return new Promise((resolve, reject) => {
        const requestId = ++id;
        const receive = (event) => {
          const message = JSON.parse(event.data);
          if (message.id !== requestId) return;
          socket.removeEventListener("message", receive);
          if (message.error) reject(message.error);
          else resolve(message.result);
        };
        socket.addEventListener("message", receive);
        socket.send(JSON.stringify({ id: requestId, method, params }));
      });
    },
    close: () => socket.close(),
  };
}

exports.run = async () => {
  const old = phase === "before";
  const again = phase === "reopen";
  const legacy = from === "0.3.4" || from === "0.3.5";
  const extension = vscode.extensions.getExtension("sa1ntsinner.rung-scl");
  assert.ok(extension);
  const { window } = createRequire(join(extension.extensionPath, "out", "extension.js"))("vscode");
  const notices = [];
  const originalInfo = window.showInformationMessage;
  const originalPick = window.showQuickPick;
  const originalInput = window.showInputBox;
  window.showInformationMessage = (message, ...items) => {
    if (message === notice) notices.push(message);
    return originalInfo(message, ...items);
  };
  try {
    assert.equal(extension.packageJSON.version, old ? from : process.env.UPDATE_TO);
    const api = await extension.activate();
    console.log("Update test runtime", api.cli.constructor.bundledBase, api.cli.constructor.bundled);
    assert.ok(extension.isActive);
    assert.equal(api.ws.objects.length, 1, "The old state file has one mirrored block");
    assert.match(api.ws.objects[0].path, /FB_Conveyor\.scl$/);
    assert.equal(api.ws.writes, !old && legacy ? "off" : "on");
    assert.equal(api.watch.status, "stopped");
    const installed = await api.cli.capture(["--version"], { quiet: true });
    assert.equal(installed.code, 0, installed.output);
    assert.equal(installed.output.trim(), `rung ${old ? from : process.env.UPDATE_TO}`);
    const modes = await api.cli.capture(["agent-mode", "--json"], { quiet: true });
    assert.equal(modes.code, 0, modes.output);
    assert.deepEqual(JSON.parse(modes.output).plcs.map(({ plc, mode, source }) => ({ plc, mode, source })),
      [{ plc: "PLC_1", mode: "ask", source: "plc" }]);

    // Open TIA Project reaches its host prompt and remembers the answer; cancel before the project lookup.
    // Extension tests keep globalState in memory, so this checks one session; the key check below covers updates.
    let prefill;
    window.showQuickPick = async () => "TIA Portal on another PC (ssh)…";
    window.showInputBox = async (options) => {
      if (options.title === "TIA Portal PC (ssh)") {
        prefill = options.value ?? "";
        return host;
      }
      return undefined;
    };
    api.ws.hasConfig = false;
    try {
      await vscode.commands.executeCommand("rung.init");
      assert.equal(prefill, "");
      await vscode.commands.executeCommand("rung.init");
      assert.equal(prefill, host, "Open TIA Project remembers the host");
    } finally { api.ws.hasConfig = true; }
    // globalState survives an update under the same key: every key the old version used is still read.
    const code = readFileSync(join(extension.extensionPath, "out", "extension.js"), "utf8");
    const stateKeys = [...new Set([...code.matchAll(/globalState\.(?:get|update)\(\s*["'`]([^"'`$]+)/g)].map(([, key]) => key))];
    assert.ok(stateKeys.includes("rung.remote.host"), stateKeys.join(", "));

    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(join(api.ws.root, api.ws.objects[0].path)));
    const editor = await vscode.window.showTextDocument(doc);
    if (!old) {
      // The writes-off notice comes with the first saved edit to a mirrored block, once per workspace.
      for (const n of [1, 2]) {
        await editor.edit((edit) => edit.insert(new vscode.Position(0, 0), `// ${phase} ${n}\n`));
        assert.ok(await doc.save());
        if (legacy && n === 1) await eventually(() => notices.length > 0);
        else await delay(1000);
      }
    }
    const commands = await vscode.commands.getCommands(true);
    const contrib = extension.packageJSON.contributes;
    for (const { command } of contrib.commands) assert.ok(commands.includes(command), command);
    const inventory = {
      commands: contrib.commands.map(({ command }) => command),
      palette: (contrib.menus.commandPalette ?? []).filter(({ when }) => when === "false").map(({ command }) => command),
      settings: (Array.isArray(contrib.configuration) ? contrib.configuration : [contrib.configuration])
        .flatMap(({ properties }) => Object.keys(properties)),
      stateKeys,
    };
    if (old) writeFileSync(join(user, "rung-inventory.json"), JSON.stringify(inventory));
    else {
      const previous = JSON.parse(readFileSync(join(user, "rung-inventory.json"), "utf8"));
      assert.deepEqual(previous.commands.filter((command) => !inventory.commands.includes(command)), []);
      // Hidden on purpose in 0.3.7: Start Watch and Stop Watch stay in the palette, Alt+Q W still toggles.
      const hidden = { "rung.watch.toggle": ["rung.watch.start", "rung.watch.stop"] };
      for (const command of inventory.palette.filter((command) => !previous.palette.includes(command))) {
        assert.ok(hidden[command], `${command} is no longer in the command palette`);
        for (const other of hidden[command]) assert.ok(!inventory.palette.includes(other), other);
      }
      assert.deepEqual(previous.settings.filter((setting) => !inventory.settings.includes(setting)), []);
      assert.deepEqual(previous.stateKeys.filter((key) => !stateKeys.includes(key)), []);
    }

    if (!again) {
      const cdp = await workbench();
      try {
        const evaluate = async (expression) => (await cdp.request("Runtime.evaluate", { expression, returnByValue: true })).result.value;
        const shot = async (kind) => {
          if (shots) {
            const { data } = await cdp.request("Page.captureScreenshot", { format: "png" });
            writeFileSync(join(shots, `108-rung-${from}-${kind}.png`), Buffer.from(data, "base64"));
          }
        };
        if (!old && legacy && notices.length) {
          await eventually(() => evaluate(`document.body.innerText.includes(${JSON.stringify(notice)})`));
          await shot("after");
        } else if (old && legacy) {
          await shot("before");
        }
        await vscode.commands.executeCommand("workbench.action.quickOpen", ">rung: ");
        await eventually(() => evaluate('Array.from(document.querySelectorAll(".quick-input-list .monaco-list-row")).some(row => /rung:/i.test(row.innerText))'));
        if (!old) await shot("palette");
        await vscode.commands.executeCommand("workbench.action.closeQuickOpen");
      } finally { cdp.close(); }
    }
    assert.deepEqual(notices, !old && legacy ? [notice] : [], "One writes-off notice after an update from a grant without a root");
    writeFileSync(join(user, `${phase}.passed`), "ok\n");
  } finally {
    window.showInformationMessage = originalInfo;
    window.showQuickPick = originalPick;
    window.showInputBox = originalInput;
  }
};
