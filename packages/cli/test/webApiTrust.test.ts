// SPDX-License-Identifier: BUSL-1.1
import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { join } from "node:path";
import { defaultConfig, saveConfig } from "@rung/core";
import { WebApiClient } from "@rung/live";
import { brokerReader, startLiveServer } from "../src/liveServer.js";
import { webApiFor } from "../src/live.js";
import { main } from "../src/main.js";

const origin = "https://192.0.2.10:8443";
const password = { RUNG_WEBAPI_PASSWORD: "fixture" };
const cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

async function fixture() {
  const dir = await mkdtemp(join(process.cwd(), ".webapi-test-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "repo");
  const configHome = join(dir, "user");
  const env = { ...password, APPDATA: configHome, XDG_CONFIG_HOME: configHome };
  const config = defaultConfig("fixture.ap20", "V20", "", ["P"]);
  config.live = { webapi: { url: origin, user: "fixture", insecure: true } };
  await saveConfig(root, config);
  return { root, config, env };
}

it("refuses an unlisted Web API destination before contacting it or starting a broker", async () => {
  const { root, env } = await fixture();
  const server = await startLiveServer(root, env);
  cleanup.push(server.close);
  const read = vi.spyOn(WebApiClient.prototype, "read").mockResolvedValue([]);
  await expect(webApiFor(root, env)).rejects.toThrow(/RUNG_WEBAPI_HOSTS/);
  await expect(brokerReader(root, env, {})).rejects.toThrow(/RUNG_WEBAPI_HOSTS/);
  expect(read).not.toHaveBeenCalled();
});

it("uses user TLS policy instead of the repository's insecure flag", async () => {
  const { root, env } = await fixture();
  const allowed = { ...env, RUNG_WEBAPI_HOSTS: origin };
  const verified = await webApiFor(root, allowed);
  expect(verified).not.toMatchObject({ opts: { insecure: true } });
  expect(await webApiFor(root, { ...allowed, RUNG_WEBAPI_INSECURE: "1" })).toMatchObject({ opts: { insecure: true } });
});

it("refuses a credential bound to a different origin even when the new target is loopback", async () => {
  const { root, config, env } = await fixture();
  config.live!.webapi!.url = "http://127.0.0.1:8080";
  await saveConfig(root, config);
  await expect(webApiFor(root, { ...env, RUNG_WEBAPI_HOSTS: origin, RUNG_WEBAPI_PASSWORD_ORIGIN: origin })).rejects.toThrow(/Web API target changed/i);
});

it("keeps TLS verification on for the next broker reader after a user opts out", async () => {
  const { root, config, env } = await fixture();
  const tls = createServer({
    key: await readFile(new URL("../../live/test/fixtures/localhost.key", import.meta.url)),
    cert: await readFile(new URL("../../live/test/fixtures/localhost.crt", import.meta.url)),
  });
  let logins = 0;
  tls.on("request", async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    if (request.method === "Api.Login") logins++;
    const reply = (r: { id: number; method: string }) => ({ id: r.id, result: r.method === "Api.Login" ? "token" : 42 });
    res.end(JSON.stringify(Array.isArray(request) ? request.map(reply) : reply(request)));
  });
  await new Promise<void>(resolve => tls.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise(resolve => tls.close(() => resolve())));
  config.live!.webapi!.url = `https://127.0.0.1:${(tls.address() as { port: number }).port}`;
  await saveConfig(root, config);
  const broker = await startLiveServer(root, env);
  cleanup.push(broker.close);
  const insecure = await brokerReader(root, { ...env, RUNG_WEBAPI_INSECURE: "1" }, {});
  cleanup.push(insecure.close);
  expect(await insecure.read(["x"])).toMatchObject([{ value: 42 }]);
  const verified = await brokerReader(root, env, {});
  cleanup.push(verified.close);
  await expect(verified.read(["x"])).rejects.toMatchObject({ code: "CERTIFICATE_UNTRUSTED" });
  expect(logins).toBe(1);
});

it("asks once in the terminal, refuses a changed port, and requires an allowlist without a prompt", async () => {
  const { root, config, env } = await fixture();
  const diag = vi.spyOn(WebApiClient.prototype, "diagnosticBuffer").mockResolvedValue([]);
  const prompt = vi.fn(async () => origin);
  const errors: string[] = [];
  const io = { cwd: root, env, stdout() {}, stderr: (s: string) => errors.push(s), prompt };
  const cmd = ["live", "diag"];
  prompt.mockResolvedValueOnce("");
  expect(await main(cmd, io)).toBe(1);
  expect(diag).not.toHaveBeenCalled();
  expect(await main(cmd, io)).toBe(0);
  expect(await main(cmd, io)).toBe(0);
  expect(prompt).toHaveBeenCalledTimes(2);
  expect(prompt).toHaveBeenLastCalledWith(expect.stringContaining(origin));
  await expect(webApiFor(root, env)).rejects.toThrow(/RUNG_WEBAPI_HOSTS/);
  for (const nonInteractive of [{ CI: "1" }, { RUNG_AGENT: "1" }]) {
    expect(await main(cmd, { ...io, env: { ...env, ...nonInteractive } })).toBe(1);
    expect(errors.at(-1)).toMatch(/RUNG_WEBAPI_HOSTS/);
  }
  expect(await main([...cmd, "--json"], io)).toBe(1);
  expect(prompt).toHaveBeenCalledTimes(2);
  config.live!.webapi!.url = "https://192.0.2.10:8444";
  await saveConfig(root, config);
  expect(await main(cmd, io)).toBe(1);
  expect(prompt).toHaveBeenCalledTimes(3);
  expect(errors.at(-1)).toMatch(/192\.0\.2\.10:8444/);
  expect(diag).toHaveBeenCalledTimes(2);
});
