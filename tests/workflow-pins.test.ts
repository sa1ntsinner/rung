// SPDX-License-Identifier: MIT
// Every action a workflow runs is pinned to a commit, with its version in a comment: a moved tag changes nothing.
import { expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

it("pins every GitHub action to a commit", () => {
  const dir = resolve(".github/workflows");
  const loose = readdirSync(dir)
    .filter((f) => /\.ya?ml$/.test(f))
    .flatMap((f) => readFileSync(join(dir, f), "utf8").split(/\r?\n/).map((line) => [f, line.trim()] as const))
    .filter(([, line]) => /^(?:- )?uses:/.test(line))
    .filter(([, line]) => !/uses:\s*\.\//.test(line) && !/uses:\s*[\w.-]+\/[\w.\/-]+@[0-9a-f]{40} # \S+$/.test(line));
  expect(loose).toEqual([]);
});
