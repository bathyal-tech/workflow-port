import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { verifyWorkflow } from "../src/verify.mjs";
import { detectSource } from "../src/route.mjs";

const here = dirname(fileURLToPath(import.meta.url));

// The LLM eval itself is local-only (test/eval/run.mjs); this test only
// guarantees the six seed/harness artifacts stay syntactically valid in
// their dialects so they cannot rot between local runs.
const FILES = [
  "eval/seeds/seed.claude.js",
  "eval/seeds/seed.muse.js",
  "eval/seeds/seed.grok.rhai",
  "eval/harness/harness.claude.js",
  "eval/harness/harness.muse.js",
  "eval/harness/harness.grok.rhai",
];

for (const rel of FILES) {
  test(`eval artifact verifies clean: ${rel}`, () => {
    const path = join(here, rel);
    const source = readFileSync(path, "utf8");
    const dialect = detectSource(path, source, null);
    const agentsDir = join(here, "eval", "agents");
    const result = verifyWorkflow(source, dialect, { agentsDir });
    assert.deepEqual(
      result.errors.map((e) => `${e.code}: ${e.message}`),
      [],
      `${rel} (${dialect}) must verify with no errors`,
    );
    assert.ok(result.stats.agentCalls > 0, `${rel} must dispatch agents`);
  });
}

test("eval converters and judges use disjoint host artifact directories", () => {
  const dialects = ["claude", "grok", "muse"];
  /** @type {Record<string, string>} */
  const extensions = { claude: "claude.js", grok: "grok.rhai", muse: "muse.js" };
  const allArtifacts = new Set();

  for (const host of dialects) {
    const extension = host === "grok" ? "rhai" : "js";
    const source = readFileSync(
      join(here, "eval", "harness", `harness.${host}.${extension}`),
      "utf8",
    );
    const paths = [...source.matchAll(/"(test\/eval\/out\/[^"\n]+)"/g)].map((match) => match[1]);
    assert.equal(
      paths.length,
      24,
      `${host}: six converter/judge pairs must each use two artifacts`,
    );

    for (const from of dialects) {
      for (const to of dialects) {
        if (from === to) continue;
        const dir = `test/eval/out/${host}/${from}-to-${to}`;
        for (const file of [`seed.${extensions[to]}`, "report.json"]) {
          const path = `${dir}/${file}`;
          assert.equal(
            paths.filter((candidate) => candidate === path).length,
            2,
            `${host}: converter and judge must both reference ${path}`,
          );
          assert.ok(!allArtifacts.has(path), `${path} must belong to only one host and leg`);
          allArtifacts.add(path);
        }
      }
    }
  }

  assert.equal(allArtifacts.size, 36, "tri-host runs must preserve all 18 candidate/report pairs");
  const gitignore = readFileSync(join(here, "..", ".gitignore"), "utf8");
  assert.ok(gitignore.split(/\r?\n/).includes("test/eval/out/"), "all eval artifacts stay ignored");
});
