// SPDX-License-Identifier: MIT
// `rung interfaces`: every PG/PC interface TIA Portal offers; `--scan --use` then searches the one the person
// names (no other is searched). Choosing one saves it as [plc.<device>] through `rung connect --use`; Esc only looks.
import * as vscode from "vscode";
import { Args, parseInterfaces } from "../core/args";
import { RungCli } from "../runner/cli";
import { offerInit, type RungWorkspace } from "../workspace";
import type { Connector } from "./connect";
import { deviceTarget } from "./targets";

export async function interfacesCommand(ws: RungWorkspace, cli: RungCli, connector: Connector, arg: unknown): Promise<void> {
  if (!ws.hasConfig || !ws.root) {
    offerInit();
    return;
  }
  const device = await deviceTarget(ws, arg, "Interfaces");
  if (!device) return;
  // TIA Portal's search sends to the network: list first, then search only the interface the person names
  const listed = await cli.capture(Args.interfaces(device), { progress: `rung: listing PG/PC interfaces for ${device}…`, cancellable: true });
  if (listed.error || listed.code === null) return;
  if (listed.code !== 0) {
    void vscode.window.showErrorMessage(`rung interfaces failed: ${RungCli.summary(listed.output)}`);
    return;
  }
  const pcs = [...new Map(parseInterfaces(listed.output).map((o) => [`${o.pcInterface}|${o.pcInterfaceNumber}`, { name: o.pcInterface, number: o.pcInterfaceNumber }])).values()];
  const on = await connector.searchWhich(device, pcs);
  if (!on) return;
  const r = await cli.capture(Args.interfaces(device, on), { progress: `rung: searching ${on.name} for ${device}…`, cancellable: true });
  if (r.error || r.code === null) return;
  if (r.code !== 0) {
    void vscode.window.showErrorMessage(`rung interfaces failed: ${RungCli.summary(r.output)}`);
    return;
  }
  const options = parseInterfaces(r.output);
  const reachable = options.filter((o) => o.reachable.length).length;
  await connector.pickInterface(
    device,
    options,
    `Interfaces for ${device}: ${reachable ? `devices answer on ${reachable} of ${options.length}` : "no device answered"}`,
    "Choose one to save it as the connection in rung.toml (Esc: only look)",
  );
}
