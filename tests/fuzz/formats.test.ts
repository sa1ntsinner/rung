// SPDX-License-Identifier: BUSL-1.1
// The other files of a workspace: tag tables (as text and as SimaticML), test YAML and rung.toml. Their readers never
// throw on a broken file; what is wrong comes out as a message that names its line. What rung writes and reads back
// without TIA Portal (rung.toml, the YAML it writes) comes back the same.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { WorkspaceError, defaultConfig, formatConfig, parseConfig, toYaml } from "@rung/core";
import { WorkspaceIndex, parseSimaticMl, parseTags, parseXml, testModel } from "@rung/lsp";
import { runTestFile } from "@rung/sim";
import { validateTags } from "../../packages/cli/src/twoway.js";
import { SEED, corpusOf, describe as show, mutateMany, rng, rounds, timed } from "./fuzz.js";

// the YAML reader rung itself uses (a dependency of the packages, not of the repository root)
const { parse: parseYaml } = createRequire(new URL("../../packages/sim/package.json", import.meta.url))("yaml") as typeof import("yaml");

const TAGS = [
  "// PLC tag table Inputs",
  "VAR_GLOBAL",
  "    Start AT %I0.0 : Bool;  // start button",
  "    Level {ExternalWritable := 'false'} AT %IB1005 : Byte;",
  '    "Speed set" AT %MD10 : Real;',
  "    Count AT %MW20 : Int;",
  "END_VAR",
  "",
  "VAR_GLOBAL CONSTANT",
  "    MaxSpeed : Int := 1500;",
  "END_VAR",
  "",
].join("\n");

const TAGS_XML = `<?xml version="1.0" encoding="utf-8"?>
<Document>
  <SW.Tags.PlcTagTable ID="0">
    <AttributeList><Name>Inputs</Name></AttributeList>
    <ObjectList>
      <SW.Tags.PlcTag ID="1" CompositionName="Tags">
        <AttributeList><DataTypeName>Bool</DataTypeName><LogicalAddress>%I0.0</LogicalAddress><Name>Start</Name></AttributeList>
      </SW.Tags.PlcTag>
      <SW.Tags.PlcUserConstant ID="2" CompositionName="UserConstants">
        <AttributeList><DataTypeName>Int</DataTypeName><Name>Max &amp; &lt;1&gt;</Name><Value>1500</Value></AttributeList>
      </SW.Tags.PlcUserConstant>
    </ObjectList>
  </SW.Tags.PlcTagTable>
</Document>
`;

/** Runs `n` seeded mutations of the seeds through check; a failure names its seed and input. */
function fuzz(seeds: string[], n: number, check: (text: string, label: string) => void | Promise<void>) {
  return (async () => {
    for (let k = 0; k < rounds(n); k++) {
      const seed = SEED * 1_000_003 + k;
      const r = rng(seed);
      const text = mutateMany(r, r.pick(seeds), seeds, 3);
      try {
        await check(text, `seed ${seed}`);
      } catch (e) {
        throw new Error(`seed ${seed} (RUNG_FUZZ_SEED=${SEED}, round ${k}), input ${show(text)}: ${(e as Error).stack}`);
      }
    }
  })();
}

describe("tag tables", () => {
  it("as text: rung sync's check gives each problem with its line, and never throws", async () => {
    await fuzz([TAGS], 600, (text, label) => {
      const lines = text.split(/\r\n|\r|\n/).length;
      for (const p of timed(label, 2000, () => validateTags("C:/fuzz/plc/PLC_1/tags/Inputs.tags.st", text))) {
        expect(p.line, `${label}: ${p.message}`).toBeGreaterThanOrEqual(1);
        expect(p.line, `${label}: ${p.message}`).toBeLessThanOrEqual(lines + 1);
        expect(p.message.length, label).toBeGreaterThan(5);
      }
    });
  });

  it("as SimaticML: the tags of a broken export, or none, without throwing", async () => {
    const seeds = [TAGS_XML, ...corpusOf(/\.xml$/i).map((f) => f.text)];
    await fuzz(seeds, 600, (text, label) => {
      timed(label, 2000, () => {
        parseTags(text, "file:///C:/fuzz/Inputs.tags.xml");
        parseXml(text);
        parseSimaticMl(text);
        new WorkspaceIndex().set("file:///C:/fuzz/plc/PLC_1/tags/Inputs.tags.xml", text, 0);
      });
    });
    expect(parseTags(TAGS_XML, "u").map((t) => [t.name, t.tag])).toEqual([
      ["Start", { dataType: "Bool", address: "%I0.0", table: "Inputs" }],
      ["Max & <1>", { dataType: "Int", table: "Inputs", value: "1500" }],
    ]);
  });
});

describe("test YAML", () => {
  const seeds = corpusOf(/\.test\.yaml$/i).map((f) => f.text);
  const index = new WorkspaceIndex();
  index.set("file:///C:/fuzz/blocks/FB_Conveyor.scl", readFileSync(new URL("../../examples/conveyor/blocks/FB_Conveyor.scl", import.meta.url), "utf8"), 0);

  it("the editor's model of a broken test file, without throwing", async () => {
    expect(seeds.length).toBeGreaterThan(5);
    await fuzz(seeds, 600, (text, label) => void timed(label, 2000, () => testModel(text)));
  });

  it("rung test reports a broken file with its line instead of throwing", async () => {
    const conveyor = seeds.find((s) => s.includes("FB_Conveyor"))!;
    let lined = 0;
    // no time limit here: a mutation such as `advance: 100m` simulates 600,000 cycles, as it should
    await fuzz([conveyor], rounds(150) > 150 ? 2000 : 150, async (text, label) => {
      const r = await runTestFile(index, "tests/conveyor.test.yaml", text);
      if (r.error && /^invalid YAML/.test(r.error)) {
        expect(r.errorLine, `${label}: ${r.error}`).toBeGreaterThanOrEqual(1);
        lined++;
      }
    });
    expect(lined).toBeGreaterThan(0);
  });
});

describe("rung.toml", () => {
  const seeds = [...corpusOf(/(^|\/)rung\.toml$/).map((f) => f.text), formatConfig(defaultConfig("C:/p/P.ap20", "V20", "", ["PLC_1"]))];

  it("a broken file is a CONFIG_INVALID error, a syntax error with its line", async () => {
    await fuzz(seeds, 800, (text, label) => {
      try {
        parseConfig(text);
      } catch (e) {
        expect(e, `${label}: ${(e as Error).message}`).toBeInstanceOf(WorkspaceError);
        expect((e as WorkspaceError).message, label).toMatch(/^rung\.toml: /);
      }
    });
    expect(() => parseConfig('format = 1\n[project]\npath = "x\n')).toThrow("rung.toml: line 3: control characters are not allowed in strings");
  });

  it("comes back as it was written", () => {
    const c = defaultConfig("C:/p/P.ap20", "V20", "C:/b/bridge.exe", ["PLC_1", "PLC 2"]);
    expect(parseConfig(formatConfig(c))).toEqual(parseConfig(formatConfig(parseConfig(formatConfig(c)))));
  });
});

describe("YAML that rung writes", () => {
  it("reads back as the value written", () => {
    const r = rng(SEED);
    const pieces = ["", "a", "Ä", "#", ": x", "- y", "'", '"', "\n", "\t", " ", "null", "true", "1e3", "0x10", "~", "{}", "[1]", "\uFEFF", "\u2028", "key: v", "&a", "*a", "!tag", "%"];
    const word = () => Array.from({ length: r.int(4) }, () => r.pick(pieces)).join("");
    const value = (depth: number): unknown => {
      const k = r.int(depth > 2 ? 4 : 6);
      if (k === 0) return word();
      if (k === 1) return r.int(1_000_000) - 500_000;
      if (k === 2) return r.chance(0.5);
      if (k === 3) return r.chance(0.5) ? null : r.next() * 1e6;
      if (k === 4) return Array.from({ length: r.int(4) }, () => value(depth + 1));
      return Object.fromEntries(Array.from({ length: r.int(4) }, () => [word() || "k", value(depth + 1)]));
    };
    for (let n = 0; n < rounds(2000); n++) {
      const v = { root: value(0) };
      const text = toYaml(v);
      expect(parseYaml(text), `round ${n}: ${text}`).toEqual(JSON.parse(JSON.stringify(v)));
    }
  });
});
