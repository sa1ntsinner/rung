// SPDX-License-Identifier: BUSL-1.1
import { fileURLToPath, pathToFileURL } from "node:url";

// WHATWG file URLs discard the localhost authority. Windows uses it as a real UNC server.
export function fileUri(path: string): string {
  const unc = process.platform === "win32" && /^[\\/]{2}localhost[\\/]/i.test(path);
  if (!unc) return pathToFileURL(path).href;
  return pathToFileURL(path.replace(/^[\\/]{2}localhost/i, "\\\\localhost.invalid")).href.replace("file://localhost.invalid/", "file://localhost/");
}

export function sourcePath(uri: string): string {
  if (process.platform !== "win32" || !/^file:\/\/localhost\//i.test(uri)) return fileURLToPath(uri);
  return fileURLToPath(uri.replace(/^file:\/\/localhost\//i, "file://localhost.invalid/")).replace(/^\\\\localhost\.invalid\\/i, "\\\\localhost\\");
}
