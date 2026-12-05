// SPDX-License-Identifier: BUSL-1.1
// Read-only client for the S7-1500 Web API (JSON-RPC 2.0 over HTTPS, /api/jsonrpc).
// rung only reads: login, browse, read values and the diagnostic buffer. It never writes to a PLC.
import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";
import { plcReadOnly } from "@rung/core";

export interface WebApiOptions {
  /** Base URL, e.g. https://192.168.0.1 (http:// only for tests/simulators). */
  url: string;
  user: string;
  password: string;
  /** Skip certificate verification. Off by default. */
  insecure?: boolean;
  readOnly?: boolean;
  timeoutMs?: number;
}

export function isWebApiLoopback(url: URL): boolean {
  return url.hostname === "localhost" || url.hostname === "[::1]" || /^127\.(\d{1,3}\.){2}\d{1,3}$/.test(url.hostname);
}

export function webApiHostAllowed(url: URL, env: NodeJS.ProcessEnv): boolean {
  const entries = env.RUNG_WEBAPI_HOSTS?.toLowerCase().split(/[\s,]+/) ?? [];
  return isWebApiLoopback(url) || entries.includes(url.origin) || (url.protocol === "https:" && entries.includes(url.host));
}

export function webApiHostRefusal(url: URL): string {
  return `Web API host ${url.origin} needs approval. Add ${url.origin} to RUNG_WEBAPI_HOSTS in your environment.`;
}

/**
 * Why the password must not go to this URL, or undefined: the Web API login sends it, and over plain http anyone
 * on the network can read it. rung simulate on this PC (loopback) is fine; RUNG_WEBAPI_ALLOW_HTTP=1 allows the rest.
 */
export function plainHttpRefusal(url: string, env: Record<string, string | undefined>): string | undefined {
  const target = new URL(url);
  if (target.protocol !== "http:" || isWebApiLoopback(target)) return undefined;
  if (plcReadOnly(undefined, undefined, env)) return "Plain HTTP refused by the read-only lock (RUNG_READ_ONLY=1); use verified HTTPS";
  if (env.RUNG_WEBAPI_ALLOW_HTTP === "1") return undefined;
  return `${target.origin} uses HTTP. Use HTTPS or set RUNG_WEBAPI_ALLOW_HTTP=1 to send the password unencrypted.`;
}

export function webApiTransport(url: URL, env: NodeJS.ProcessEnv, readOnly?: boolean): { origin: string; insecure: boolean } {
  if (env.RUNG_WEBAPI_PASSWORD_ORIGIN !== undefined && env.RUNG_WEBAPI_PASSWORD_ORIGIN !== url.origin)
    throw new WebApiError("CONFIG_INVALID", "Web API target changed. Start monitoring again.");
  const insecure = url.protocol === "https:" && env.RUNG_WEBAPI_INSECURE === "1";
  const locked = readOnly || plcReadOnly(undefined, undefined, env);
  const refused = plainHttpRefusal(url.origin, locked ? { RUNG_READ_ONLY: "1" } : env);
  if (locked && (insecure || refused)) throw new WebApiError("PLC_READ_ONLY", "Unsafe Web API transport refused by the read-only lock (RUNG_READ_ONLY=1 or PLC read_only = true); use verified HTTPS");
  if (refused) throw new WebApiError("CONFIG_INVALID", refused);
  return { origin: url.origin, insecure };
}

export class WebApiError extends Error {
  override name = "WebApiError";
  constructor(
    public readonly code: number | string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

interface RpcResponse {
  id: number;
  result?: unknown;
  error?: { code: number; message: string };
}

/** Methods rung is allowed to call. Anything that writes is deliberately absent. */
const READ_ONLY_METHODS = new Set(["Api.Login", "Api.Logout", "Api.Ping", "Api.GetPermissions", "Api.Version", "PlcProgram.Read", "PlcProgram.Browse", "DiagnosticBuffer.Browse", "Plc.ReadOperatingMode"]);
const CERTIFICATE_ERRORS = new Set(["DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "CERT_REVOKED", "CERT_SIGNATURE_FAILURE", "CERT_UNTRUSTED", "CERT_REJECTED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "ERR_TLS_CERT_ALTNAME_INVALID", "INVALID_CA", "INVALID_PURPOSE"]);

export class WebApiClient {
  private token: string | undefined;
  private nextId = 1;
  constructor(private readonly opts: WebApiOptions) { this.checkTransport(); }

  private checkTransport(): void {
    if ((this.opts.readOnly || plcReadOnly()) && (this.opts.insecure || plainHttpRefusal(this.opts.url, { RUNG_READ_ONLY: "1" })))
      throw new WebApiError("PLC_READ_ONLY", "Unsafe Web API transport refused by the read-only lock (RUNG_READ_ONLY=1 or PLC read_only = true); use verified HTTPS");
  }

  private post(body: unknown): Promise<RpcResponse[] | RpcResponse> {
    this.checkTransport();
    const url = new URL("/api/jsonrpc", this.opts.url);
    const data = Buffer.from(JSON.stringify(body), "utf8");
    const req = url.protocol === "https:" ? httpsRequest : httpRequest;
    return new Promise((resolve, reject) => {
      const r = req(
        url,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "Content-Length": data.length, ...(this.token ? { "X-Auth-Token": this.token } : {}) },
          rejectUnauthorized: !this.opts.insecure,
          timeout: this.opts.timeoutMs ?? 10_000,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            if ((res.statusCode ?? 500) >= 400) return reject(new WebApiError(res.statusCode ?? 500, `HTTP ${res.statusCode}: ${text.slice(0, 200)}`));
            try {
              resolve(JSON.parse(text));
            } catch {
              reject(new WebApiError("BAD_RESPONSE", `not JSON: ${text.slice(0, 200)}`));
            }
          });
        },
      );
      r.on("timeout", () => r.destroy(new WebApiError("TIMEOUT", "PLC did not answer")));
      r.on("error", (e: NodeJS.ErrnoException) => reject(e instanceof WebApiError ? e : new WebApiError(CERTIFICATE_ERRORS.has(e.code ?? "") ? "CERTIFICATE_UNTRUSTED" : "NETWORK", e.message, { cause: e })));
      r.end(data);
    });
  }

  async call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    if (!READ_ONLY_METHODS.has(method)) throw new WebApiError("NOT_ALLOWED", `${method} is not a read-only Web API method; rung never writes to a PLC`);
    const id = this.nextId++;
    const res = (await this.post({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })) as RpcResponse;
    if (res.error) throw new WebApiError(res.error.code, `${method}: ${res.error.message}`);
    return res.result as T;
  }

  async login(): Promise<void> {
    // S7-1500 answers { token: "..." } (Web API manual); older firmware and test doubles answer the bare token
    const r = await this.call<string | { token?: string }>("Api.Login", { user: this.opts.user, password: this.opts.password });
    this.token = typeof r === "string" ? r : r?.token;
    if (!this.token) throw new WebApiError("BAD_RESPONSE", "Api.Login returned no token");
  }

  /** Reads several variables in one batch request; names use TIA syntax, e.g. "Fx_Global".Counter. */
  async read(names: string[]): Promise<{ name: string; value?: unknown; error?: string }[]> {
    if (!this.token) await this.login();
    const base = this.nextId;
    this.nextId += names.length;
    const batch = names.map((n, i) => ({ jsonrpc: "2.0", id: base + i, method: "PlcProgram.Read", params: { var: webApiName(n) } }));
    const res = await this.post(batch);
    const list = Array.isArray(res) ? res : [res];
    return names.map((name, i) => {
      const r = list.find((x) => x.id === base + i);
      if (!r) return { name, error: "no answer" };
      return r.error ? { name, error: `${r.error.code}: ${r.error.message}` } : { name, value: r.result };
    });
  }

  async browse(name?: string): Promise<unknown> {
    if (!this.token) await this.login();
    return this.call("PlcProgram.Browse", name ? { var: name, mode: "children" } : { mode: "children" });
  }

  async diagnosticBuffer(count = 50): Promise<unknown> {
    if (!this.token) await this.login();
    return this.call("DiagnosticBuffer.Browse", { count });
  }

  async logout(): Promise<void> {
    if (!this.token) return;
    try {
      await this.call("Api.Logout");
    } finally {
      this.token = undefined;
    }
  }
}

/**
 * The Web API wants the DB or tag name in quotes ("Fx_Global".Count). Shells often eat the quotes
 * (PowerShell passing arguments to .cmd files does), so an unquoted first segment is quoted here.
 */
export function webApiName(name: string): string {
  const n = name.trim();
  if (n.startsWith('"') || n.startsWith("%")) return n; // already quoted, or an absolute address such as %MW10
  const m = /^([^.[\s]+)(.*)$/.exec(n);
  return m ? `"${m[1]}"${m[2]}` : n;
}
