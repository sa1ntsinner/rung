// SPDX-License-Identifier: BUSL-1.1
// The right of one copy of a workspace to write into its project. rung init leaves it off: rung pull mirrors the
// project and edits stay in the files until the person turns writes on. It lives in .rung/ (never in git) and names
// the project it was given for, so a clone, a rebind to another project or another host starts without it. It also
// names the folder it was given in: .rung/ can still come with a repository (committed by force, copied, unzipped),
// and a grant written anywhere else is not this person's.
import { mkdir, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { writeFileAtomic } from "./atomic.js";
import { WorkspaceError } from "./errors.js";
import { isContained } from "./layout.js";
import type { RungConfig } from "./config.js";

export const WRITES_FILE = join(".rung", "writes.json");

export interface WritesGrant {
  project: string;
  /** the workspace folder `rung writes on` ran in */
  root: string;
  host?: string;
  since: string;
}

async function grantPath(root: string): Promise<string> {
  const path = join(root, WRITES_FILE);
  if (!(await isContained(root, path))) throw new WorkspaceError("PATH_ESCAPE", `${path} resolves outside the workspace`);
  return path;
}

async function storedGrant(root: string): Promise<WritesGrant | undefined> {
  try {
    const g = JSON.parse(await readFile(await grantPath(root), "utf8")) as Partial<WritesGrant>;
    if (typeof g.project !== "string" || typeof g.since !== "string" || typeof g.root !== "string") return undefined;
    return { project: g.project, root: g.root, since: g.since, ...(typeof g.host === "string" ? { host: g.host } : {}) };
  } catch {
    return undefined;
  }
}

export async function readWrites(root: string): Promise<WritesGrant | undefined> {
  const grant = await storedGrant(root);
  return grant && samePath(grant.root, resolve(root)) ? grant : undefined;
}

export const OTHER_WRITES_PATH = "Writes were enabled for a different path. Run rung writes on here.";

export async function writeAccess(root: string, config: Pick<RungConfig, "project" | "bridge">): Promise<"on" | "off" | "otherPath"> {
  const grant = await storedGrant(root);
  if (!grant || !writesGranted(grant, config)) return "off";
  return samePath(grant.root, resolve(root)) ? "on" : "otherPath";
}

/** Windows paths compare without letter case; the path is the one rung init recorded from TIA Portal. */
const samePath = (a: string, b: string) => (/^([a-z]:|\\\\)/i.test(a) ? a.toLowerCase() === b.toLowerCase() : a === b);

export function writesGranted(grant: WritesGrant | undefined, config: Pick<RungConfig, "project" | "bridge">): boolean {
  return !!grant && samePath(grant.project, config.project.path) && (grant.host ?? "") === (config.bridge.host ?? "");
}

export async function grantWrites(root: string, config: Pick<RungConfig, "project" | "bridge">, now = new Date()): Promise<void> {
  await mkdir(join(root, ".rung"), { recursive: true });
  const grant: WritesGrant = { project: config.project.path, root: resolve(root), ...(config.bridge.host ? { host: config.bridge.host } : {}), since: now.toISOString() };
  await writeFileAtomic(await grantPath(root), JSON.stringify(grant, null, 2) + "\n");
}

export async function revokeWrites(root: string): Promise<void> {
  await rm(await grantPath(root), { force: true });
}
