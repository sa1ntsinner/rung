// SPDX-License-Identifier: BUSL-1.1
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { isContained, normalizeText, parseAddress, sha256, WorkspaceError, type ObjectState } from "@rung/core";
import type { ScratchInput } from "@rung/bridge-client";

const forms = new Set(["scl", "awl", "db", "udt", "s7dcl", "xml"]);
const maxBytes = 12 * 1024 * 1024;

/** Snapshot selected files, or just edited program objects when no files were selected. */
export async function scratchInputs(root: string, objects: readonly ObjectState[], device: string, addresses: string[]): Promise<ScratchInput[]> {
  const explicit = addresses.length > 0;
  const selected = explicit ? [...new Set(addresses)].map(address => {
    const object = objects.find(o => o.address === address);
    if (!object) throw new WorkspaceError("NOT_MIRRORED", `${address} is not a mirrored object (run rung pull first)`);
    return object;
  }) : objects;
  const inputs: ScratchInput[] = [];
  let bytes = 0;
  const tooLarge = () => new WorkspaceError("BAD_ARGUMENT", "Scratch sources exceed 12 MiB. Select fewer files per check.");
  for (const object of selected) {
    const a = parseAddress(object.address);
    if (device !== a.device || !["block", "type"].includes(a.kind) || object.readOnly || !forms.has(object.form)) {
      if (explicit) throw new WorkspaceError("BAD_ARGUMENT", `${object.path} is not an editable program object for ${device}`);
      continue;
    }
    const stem = object.path.slice(0, -object.form.length - 1);
    const files: ScratchInput["files"] = [];
    let edited = false;
    for (const file of object.files) {
      const path = resolve(root, file.path);
      if (!(await isContained(root, path))) throw new WorkspaceError("PATH_ESCAPE", `${file.path} resolves outside the workspace`);
      const info = await stat(path).catch((e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT") return null;
        throw e;
      });
      if (!info) {
        if (!explicit && file.role === "primary") break;
        throw new WorkspaceError("BAD_ARGUMENT", `Scratch source is missing: ${file.path}`);
      }
      if (!info.isFile() || !file.path.startsWith(stem + ".")) throw new WorkspaceError("BAD_ARGUMENT", `Invalid scratch source: ${file.path}`);
      if (info.size > maxBytes) throw tooLarge();
      const content = normalizeText(await readFile(path, "utf8"));
      files.push({ name: "obj" + file.path.slice(stem.length), content });
      edited ||= sha256(content) !== file.hash;
    }
    const primary = "obj." + object.form;
    if ((!explicit && !edited) || !files.some(f => f.name === primary)) continue;
    const input = { address: object.address, form: object.form, primary, files };
    bytes += Buffer.byteLength(JSON.stringify(input));
    if (bytes > maxBytes) throw tooLarge();
    inputs.push(input);
  }
  return inputs;
}
