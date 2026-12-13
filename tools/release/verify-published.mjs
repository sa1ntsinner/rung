// SPDX-License-Identifier: MIT
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { parseChecksums } from "./checksums.mjs";

const repo = "https://github.com/sa1ntsinner/rung";
const releaseApi = "https://api.github.com/repos/sa1ntsinner/rung/releases";
const marketplaceUrl = "https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery";
const publisher = "sa1ntsinner";
const extension = "rung-scl";
const cli = "@rung-plc/cli";
const sumsFile = "SHA256SUMS.txt";

export async function verifyPublished(version, fetchResponse = fetch, write = console.log) {
  const tag = `v${version}`;

  async function request(url, options) {
    const response = await fetchResponse(url, { signal: AbortSignal.timeout(15_000), ...options });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response;
  }

  function checkVersion(found) {
    if (found !== version) throw new Error(`expected ${version}, found ${found ?? "no version"}`);
    return found;
  }

  const checks = [
    ["GitHub", async () => {
      const release = await (await request(`${releaseApi}/tags/${tag}`)).json();
      if (release.tag_name !== tag || release.draft || release.prerelease) throw new Error(`expected public stable release ${tag}`);
      const assets = new Map(release.assets.filter((asset) => asset.state === "uploaded" && asset.size > 0)
        .map((asset) => [asset.name, asset.digest]));
      const names = [`rung-${version}-win-x64.zip`, "rung.cjs", "rung.exe", "rung-scl.vsix", `rung-plc-cli-${version}.tgz`];
      for (const name of [...names, sumsFile]) {
        if (!assets.has(name)) throw new Error(`missing uploaded asset ${name}`);
      }

      const response = await request(`${repo}/releases/download/${tag}/${sumsFile}`);
      const manifest = Buffer.from(await response.arrayBuffer());
      const digest = createHash("sha256").update(manifest).digest("hex");
      if (assets.get(sumsFile) !== `sha256:${digest}`) throw new Error(`checksum mismatch for ${sumsFile}`);
      const checksums = parseChecksums(manifest.toString("utf8"));
      // GitHub reports the uploaded files' digests, so weekly checks need only download the manifest.
      for (const name of names) {
        const sum = checksums.get(name);
        if (!sum) throw new Error(`missing checksum for ${name}`);
        if (assets.get(name) !== `sha256:${sum}`) throw new Error(`checksum mismatch for ${name}`);
      }
      return `${tag} (${names.length} asset checksums match)`;
    }],
    ["VS Code Marketplace", async () => {
      const result = await (await request(marketplaceUrl, {
        method: "POST",
        headers: { accept: "application/json;api-version=7.1-preview.1", "content-type": "application/json" },
        body: JSON.stringify({
          filters: [{ criteria: [{ filterType: 7, value: `${publisher}.${extension}` }], pageNumber: 1, pageSize: 1 }],
          flags: 512, // IncludeLatestVersionOnly
        }),
      })).json();
      const entry = result.results?.[0]?.extensions?.find(
        (item) => item.publisher?.publisherName === publisher && item.extensionName === extension,
      );
      return checkVersion(entry?.versions?.[0]?.version);
    }],
    ["Open VSX", async () => {
      const entry = await (await request(`https://open-vsx.org/api/${publisher}/${extension}`)).json();
      return checkVersion(entry.namespace === publisher && entry.name === extension ? entry.version : undefined);
    }],
    ["npm", async () => {
      const entry = await (await request(`https://registry.npmjs.org/${cli}`)).json();
      const latest = checkVersion(entry.name === cli ? entry["dist-tags"]?.latest : undefined);
      if (entry.versions?.[latest]?.version !== latest) throw new Error(`missing package metadata for ${latest}`);
      return latest;
    }],
    ["Site", async () => {
      const html = await (await request("https://sa1ntsinner.github.io/rung/")).text();
      const tile = [...html.matchAll(/<div class="tile">([\s\S]*?)<\/div>/g)]
        .find((match) => match[1].includes(`href="${repo}/releases"`));
      return checkVersion(tile?.[1].match(/<p class="nm">\s*([^<]+?)\s*<\/p>/)?.[1]);
    }],
  ];

  const results = await Promise.allSettled(checks.map(([, check]) => check()));
  results.forEach((result, index) => {
    const detail = result.status === "fulfilled" ? result.value : `FAIL — ${result.reason.message}`;
    write(`${checks[index][0]}: ${detail.replace(/\s*\r?\n\s*/g, " ")}`);
  });
  return results.some((result) => result.status === "rejected") ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [version, ...extra] = process.argv.slice(2);
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version ?? "") || extra.length) {
    console.error("Usage: node tools/release/verify-published.mjs <major.minor.patch>");
    process.exitCode = 2;
  } else {
    process.exitCode = await verifyPublished(version);
  }
}
