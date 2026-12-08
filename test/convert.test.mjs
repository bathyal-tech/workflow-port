import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  convert,
  splitTopLevel,
  codeOnly,
  stripSchemaProps,
  museHelpers,
  collectAgentTypes,
} from "../src/convert.mjs";
import { emitGrok, extractFacts } from "../src/grok.mjs";
import { verifyClaude, verifyGrok, verifyMuse } from "../src/verify.mjs";
import { VERSION } from "../src/version.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const sample = readFileSync(join(here, "fixtures", "sample.workflow.js.txt"), "utf8");
const toilShape = readFileSync(join(here, "fixtures", "toil-shape.workflow.js.txt"), "utf8");
const toilRounds = readFileSync(join(here, "fixtures", "toil-rounds.workflow.js.txt"), "utf8");

test("mechanical mapping: V1 body shape with bare globals", () => {
  const { code } = convert(sample, { inputName: "sample.workflow.js" });
  // No wrapper, no export keyword, no host object — the runner wraps this as a body.
  assert.doesNotMatch(code, /export default async function workflow\(host\)/);
  assert.doesNotMatch(code, /^\s*export\b/m);
  assert.doesNotMatch(code, /host\./);
  assert.match(code, /agent\(museDispatchArgs\(`Do the thing/);
  assert.match(code, /phase\("Bootstrap"\)/);
  assert.match(code, /log\("starting"\)/);
  assert.match(code, /parallel\(\[/);
  assert.match(code, /schema: RESULT_SCHEMA/);
  assert.match(code, /^return \{ status: museClassifyStatus\(\[first, pair\]\), first, pair \};/m);
});

test("custom agentType is mapped at runtime and reported", () => {
  const { code, report } = convert(sample, { inputName: "sample.workflow.js" });
  // Original types ride into the choke point so the role prompt survives.
  assert.match(code, /agentType: "bg-fix"/);
  assert.match(code, /"bg-fix": "You are a bg-fix agent/);
  assert.match(code, /"readonly-reviewer": "You are a read-only reviewer/);
  // Every dispatch goes through museDispatchArgs and unwraps with museResult.
  assert.doesNotMatch(code, /(?<![\w$.])agent\(\{ input:/);
  const values = report.agentTypes.map((a) => a.value).sort();
  assert.deepEqual(values, ["bg-fix", "readonly-reviewer"]);
});

test("schema descriptions are stripped and reported, not flagged", () => {
  const { code, report } = convert(sample, { inputName: "sample.workflow.js" });
  const schema = report.schemas.find((s) => s.name === "RESULT_SCHEMA");
  assert.ok(schema);
  assert.deepEqual(schema.issues, []);
  assert.doesNotMatch(code, /description: "outcome"/);
  assert.ok(
    report.gaps.some(
      (g) => g.kind === "schema" && /RESULT_SCHEMA: removed 1 description/.test(g.detail),
    ),
  );
});

test("splitTopLevel keeps commas inside templates and calls", () => {
  const parts = splitTopLevel("`a,b ${f(1,2)}`, { x: 1, y: 2 }");
  assert.equal(parts.length, 2);
  assert.match(parts[0], /`a,b/);
});

test("grok: meta and agent calls lower to Rhai", () => {
  const { code } = emitGrok(sample, { inputName: "sample.workflow.js" });
  assert.match(code, /let meta = #\{/);
  assert.match(code, /name: "sample-sweep"/);
  assert.match(code, /when_to_use: "Fixture only\."/);
  assert.match(code, /#\{ title: "Bootstrap"(, detail: "[^"]*")? \}/);
  assert.match(code, /let first = agent\(/);
  assert.match(code, /let pair = parallel\(jobs\)/);
  assert.match(code, /capability_mode: "all"/); // bg-fix
  assert.match(code, /capability_mode: "read-only"/); // readonly-reviewer
  assert.match(code, /output_schema: RESULT_SCHEMA/);
  assert.match(code, /complete\(#\{[^}]*first[^}]*pair[^}]*\}\);/);
});

test("grok: multiline return lowers to a balanced complete() with renamed bindings", () => {
  const src = [
    "export const meta = {",
    '  name: "c1-multiline-return",',
    '  description: "Multiline top-level return object",',
    '  whenToUse: "edge test",',
    '  phases: [{ title: "Work", detail: "do work" }],',
    "};",
    'const first = await agent("Do first thing", { label: "first" });',
    'const second = await agent("Do second thing", { label: "second" });',
    "return {",
    '  status: "ok",',
    '  summary: "both done",',
    "  first: first,",
    "  second: second,",
    "  count: 2",
    "};",
  ].join("\n");
  const { code, gaps } = emitGrok(src, { inputName: "c1-multiline-return.js" });
  assert.match(
    code,
    /complete\(#\{"status": "ok", "summary": "both done", "first": r1, "second": r2, "count": 2\}\);/,
  );
  assert.doesNotMatch(code, /"first": first/);
  assert.doesNotMatch(code, /complete\(\{\);/);
  assert.ok(!gaps.some((g) => g.kind === "complete"));
  assert.equal(verifyGrok(code).ok, true);
});

test("grok: if/else agent branches lower to a conditional, never `= ();`", () => {
  const src = [
    "export const meta = {",
    '  name: "c5-nested-control",',
    '  description: "Agent inside if/else",',
    '  whenToUse: "edge test",',
    '  phases: [{ title: "Work", detail: "do work" }],',
    "};",
    'const mode = args ? args.mode : "fast";',
    "let picked = null;",
    'if (mode === "fast") {',
    '  picked = await agent("Fast path task", { label: "fast" });',
    "} else {",
    '  picked = await agent("Slow path task", { label: "slow" });',
    "}",
    'return { status: "ok", picked: picked };',
  ].join("\n");
  const { code, gaps } = emitGrok(src, { inputName: "c5-nested-control.js" });
  assert.doesNotMatch(code, /= \(\);/);
  assert.match(code, /let picked = if mode == "fast"/);
  assert.match(code, /agent\(\s*"Fast path task"/);
  assert.match(code, /agent\(\s*"Slow path task"/);
  assert.doesNotMatch(code, /let r1 = agent\(/);
  assert.doesNotMatch(code, /let r2 = agent\(/);
  assert.ok(
    gaps.some((g) => g.kind === "control-flow" && /if\/else/.test(g.detail)),
    "expected a precise if/else control-flow gap",
  );
  assert.equal(verifyGrok(code).ok, true);
});

test("grok: effort/isolation with no Grok equivalent are flagged, not dropped", () => {
  const src = [
    "export const meta = {",
    '  name: "effort-isolation",',
    '  description: "Agent with effort and isolation options",',
    '  whenToUse: "Edge test",',
    '  phases: [{ title: "Work", detail: "do work" }],',
    "};",
    'phase("Work");',
    'const r = await agent("Do the thing carefully", { label: "one", effort: "high", isolation: "worktree" });',
    'const s = await agent("Other thing", { label: "two", effort: "low", isolation: "remote" });',
    "return { r, s };",
  ].join("\n");
  const { code, gaps } = emitGrok(src, { inputName: "c3-effort-isolation.js" });
  const optGaps = gaps.filter((g) => g.kind === "options");
  assert.equal(optGaps.length, 4);
  assert.ok(optGaps.some((g) => /effort/.test(g.detail) && /high/.test(g.detail)));
  assert.ok(optGaps.some((g) => /isolation/.test(g.detail) && /worktree/.test(g.detail)));
  assert.ok(optGaps.some((g) => /effort/.test(g.detail) && /low/.test(g.detail)));
  assert.ok(optGaps.some((g) => /isolation/.test(g.detail) && /remote/.test(g.detail)));
  assert.ok(!/(?:effort|isolation)\s*:/.test(code));
  assert.equal(verifyGrok(code).ok, true);
});

test("grok: interpolated prompt and parallel are flagged", () => {
  const { gaps, facts } = emitGrok(sample, { inputName: "sample.workflow.js" });
  assert.equal(facts.calls.length, 3);
  assert.ok(gaps.some((g) => g.kind === "prompt"));
  assert.ok(gaps.some((g) => g.kind === "parallel"));
  assert.ok(gaps.some((g) => g.kind === "output_schema"));
  assert.ok(gaps.some((g) => g.kind === "control-flow"));
});

test("dynamic options are spread and flagged", () => {
  const src = "const r = await agent(p, agentOptions(spec, spec.label));\nreturn r;\n";
  const { code, report } = convert(src, { inputName: "dyn.js" });
  assert.match(
    code,
    /agent\(museDispatchArgs\(p, \{ \.\.\.agentOptions\(spec, spec\.label\) \}\)\)\.then\(museResult\)/,
  );
  assert.ok(report.gaps.some((g) => g.kind === "dynamic-options"));
});

test("agent() calls without options still route through the choke point", () => {
  const { code } = convert("const r = await agent(p);\nreturn r;\n", { inputName: "bare.js" });
  assert.match(code, /agent\(museDispatchArgs\(p, \{\}\)\)\.then\(museResult\)/);
});

test("agent-looking text in comments and strings is left alone", () => {
  const src = [
    "// `await agent()` is the completion barrier.",
    "const doc = `call agent(p, { label: 'x' }) or phase(\"Y\") when done`;",
    "const r = await agent(p, { label: 'real' });",
    "return r;",
  ].join("\n");
  const { code } = convert(src, { inputName: "comments.js" });
  assert.match(code, /\/\/ `await agent\(\)` is the completion barrier\./);
  assert.match(code, /call agent\(p, \{ label: 'x' \}\) or phase\("Y"\) when done/);
  assert.match(code, /agent\(museDispatchArgs\(p, \{ label: 'real' \}\)\)\.then\(museResult\)/);
});

test("converted output compiles as a runner-wrapped body (preflight shape)", async () => {
  const vm = await import("node:vm");
  for (const name of ["sample.workflow.js.txt", "toil-shape.workflow.js.txt"]) {
    const src = readFileSync(join(here, "fixtures", name), "utf8");
    const { code } = convert(src, { inputName: name });
    const wrapped =
      "async function __muse_workflow(agent, parallel, phase, log, pipeline, args, budget) {\n" +
      `${code}\n}`;
    vm.compileFunction(wrapped, []);
  }
});

test("envelope unwrap: helper maps error_kind/null to null, data to data", () => {
  const { code } = convert(sample, { inputName: "sample.workflow.js" });
  assert.match(code, /const museResult = \(res\) => \{/);
  assert.match(code, /const museDispatchArgs = \(input, opts\) => \{/);
  const dispatches = [...code.matchAll(/museDispatchArgs\(/g)].length;
  const unwrapped = [...code.matchAll(/\.then\(museResult\)/g)].length;
  assert.ok(dispatches > 0);
  assert.equal(unwrapped, dispatches);
  const museResult = new Function(`${museHelpers([])}\n; return museResult;`)();
  assert.equal(museResult(null), null);
  assert.equal(museResult(undefined), null);
  assert.equal(museResult({ error_kind: "stalled" }), null);
  assert.deepEqual(museResult({ ref: "r1", data: { status: "ok" } }), { status: "ok" });
  assert.equal(museResult({ ref: "r1", data: null }), null);
});

test("non-meta exports are stripped so the wrapped body compiles", async () => {
  const src = [
    'export const meta = { name: "s", description: "d", whenToUse: "w", phases: [] };',
    "export const AGENT_TOOLS = { runner: ['read'] };",
    "export function helper() { return 1; }",
    "export const r = await agent('hi', { label: 'x' });",
    "export { helper };",
    "return { r };",
  ].join("\n");
  const { code, report } = convert(src, { inputName: "exports.js" });
  assert.doesNotMatch(code, /^\s*export\b/m);
  assert.match(code, /const AGENT_TOOLS = /);
  assert.match(code, /function helper\(\)/);
  assert.ok(report.gaps.some((g) => g.kind === "export" && /AGENT_TOOLS/.test(g.detail)));
  // The whole point: the runner's wrapped-body compilation must succeed.
  const vm = await import("node:vm");
  const wrapped =
    "async function __muse_workflow(agent, parallel, phase, log, pipeline, args, budget) {\n" +
    `${code}\n}`;
  vm.compileFunction(wrapped, []);
});

test("E2: fields named pattern/format/minimum under properties: are not schema issues", () => {
  const src = [
    'export const meta = { name: "edge", description: "d", whenToUse: "w", phases: [] };',
    "const RESULT_SCHEMA = {",
    '  type: "object",',
    '  required: ["pattern"],',
    "  properties: {",
    '    pattern: { type: "string" },',
    '    format: { type: "string" },',
    '    minimum: { type: "number" },',
    "  },",
    "};",
    'const r = await agent("Report the fields.", { label: "x", schema: RESULT_SCHEMA });',
    "return { r };",
  ].join("\n");
  const { code, report } = convert(src, { inputName: "02-keyword-named-fields.js" });
  const schema = report.schemas.find((s) => s.name === "RESULT_SCHEMA");
  assert.ok(schema);
  assert.deepEqual(schema.issues, []);
  assert.ok(!report.gaps.some((g) => g.kind === "schema"));
  // The converted output keeps the fields and must verify clean.
  assert.match(code, /pattern: \{ type: "string" \}/);
  const checked = verifyMuse(code);
  assert.ok(!checked.errors.some((e) => e.code === "E_SCHEMA"));
});

test("E4: inline agent() schemas are stripped, preserved, and size-checked", () => {
  const small = [
    'export const meta = { name: "edge", description: "d", whenToUse: "w", phases: [] };',
    "const r = await agent('Score the thing.', { label: 'score',",
    "  schema: { type: 'object', required: ['score'],",
    "    properties: { score: { type: 'integer', description: 'the score', minimum: 0 } } } });",
    "return { r };",
  ].join("\n");
  const { code, report } = convert(small, { inputName: "01-inline-desc-minimum.js" });
  // The executable inline schema is clean; rejected keys survive only as
  // data in the wfport:preserve block.
  const at = code.indexOf("await agent(");
  assert.ok(at >= 0);
  assert.doesNotMatch(code.slice(at), /the score/);
  assert.doesNotMatch(code.slice(at), /minimum/);
  assert.ok(report.preserved.some((e) => e.schema === "inline schema" && e.key === "description"));
  assert.ok(report.preserved.some((e) => e.schema === "inline schema" && e.key === "minimum"));
  assert.ok(
    report.gaps.some((g) => g.kind === "schema" && /inline schema.*removed/.test(g.detail)),
  );
  const checked = verifyMuse(code);
  assert.ok(!checked.errors.some((e) => e.code === "E_SCHEMA"));

  // An inline schema over 4 KiB cannot go clean: the report carries the gap.
  const fields = Array.from({ length: 200 }, (_, i) => `f${i}: { type: 'string' }`).join(", ");
  const big = [
    'export const meta = { name: "edge", description: "d", whenToUse: "w", phases: [] };',
    `const r = await agent('Do big thing.', { label: 'x', schema: { type: 'object', properties: { ${fields} } } });`,
    "return { r };",
  ].join("\n");
  const bigReport = convert(big, { inputName: "05-large-inline.js" }).report;
  const inline = bigReport.schemas.find((s) => s.name === "inline schema");
  assert.ok(inline);
  assert.ok(inline.issues.some((i) => /4 KiB/.test(i)));
  assert.ok(
    bigReport.gaps.some((g) => g.kind === "schema" && /inline schema.*4 KiB/.test(g.detail)),
  );
});

test("dispatch sanitizes schemas at runtime, whatever built them", () => {
  const museDispatchArgs = new Function(`${museHelpers([])}\n; return museDispatchArgs;`)();
  const out = museDispatchArgs("brief", {
    label: "x",
    schema: {
      type: "object",
      description: "top-level description the Muse runner rejects",
      additionalProperties: false,
      required: ["status"],
      properties: {
        status: { type: "string", enum: ["ok"], description: "nested, also rejected" },
        // A field *named* description is data, not a schema keyword: keep it.
        description: { type: "string", title: "kept field, dropped keyword" },
        tags: { type: "array", items: { type: "string", description: "in items" } },
      },
    },
  });
  assert.deepEqual(out.schema, {
    type: "object",
    required: ["status"],
    properties: {
      status: { type: "string", enum: ["ok"] },
      description: { type: "string" },
      tags: { type: "array", items: { type: "string" } },
    },
  });
  // Non-schema options and non-object schemas pass through untouched.
  const plain = museDispatchArgs("brief", { label: "y", schema: "RESULT_SCHEMA" });
  assert.equal(plain.schema, "RESULT_SCHEMA");
  assert.equal(plain.label, "y");
});

test("dispatch warns on an unknown agentType instead of mapping silently", () => {
  /** @type {string[]} */
  const logs = [];
  const museDispatchArgs = new Function(
    "log",
    `${museHelpers(["known-type"])}\n; return museDispatchArgs;`,
  )((/** @type {unknown} */ msg) => logs.push(String(msg)));
  const out = museDispatchArgs("brief", { agentType: "mystery" });
  assert.equal(out.agentType, "general-purpose");
  assert.equal(out.input, "brief");
  assert.equal(logs.length, 1);
  assert.match(logs[0] ?? "", /unknown agentType "mystery"/);
  // A known type dispatches with its role and no warning.
  const known = museDispatchArgs("brief", { agentType: "known-type" });
  assert.match(known.input, /known-type agent/);
  assert.equal(logs.length, 1);
});

test("model pins map to Muse models at dispatch, per-type pins from agent files", () => {
  const museDispatchArgs = new Function(
    "log",
    `${museHelpers(["tl-reflect"], {}, { "tl-reflect": "muse-wonder-1.0" })}\n; return museDispatchArgs;`,
  )(() => {});
  assert.equal(museDispatchArgs("b", { model: "sonnet" }).model, "muse-spark-1.3");
  assert.equal(museDispatchArgs("b", { model: "claude-opus-4-1" }).model, "muse-wonder-1.0");
  assert.equal(museDispatchArgs("b", { model: "muse-ember-1.0" }).model, "muse-ember-1.0");
  assert.equal(museDispatchArgs("b", { agentType: "tl-reflect" }).model, "muse-wonder-1.0");
  assert.equal("model" in museDispatchArgs("b", { model: "gpt-x" }), false);
  // Agent-file model: frontmatter reaches the helper via convert().
  const src = [
    'export const meta = { name: "s", description: "d", whenToUse: "w", phases: [] };',
    'const r = await agent("hi", { agentType: "modeled-type", label: "x" });',
    "return { r };",
  ].join("\n");
  const { code, report } = convert(src, {
    inputName: "modeled.js",
    agentsDir: join(here, "fixtures", "agents"),
  });
  assert.match(code, /"modeled-type": "muse-wonder-1\.0"/);
  assert.equal(report.agentTypes.find((a) => a.value === "modeled-type")?.model, "muse-wonder-1.0");
});

test("codex MCP mention stays a gap even when the project script exists", () => {
  const src = [
    'export const meta = { name: "s", description: "d", whenToUse: "w", phases: [] };',
    'const r = await agent("Post the mention with mcp__github__add_issue_comment, never via the MCP web UI.", { label: "codex-request" });',
    "return { r };",
  ].join("\n");
  const plain = convert(src, { inputName: "codex.js" });
  assert.match(plain.code, /mcp__github__add_issue_comment/);
  const routed = convert(src, {
    inputName: "codex.js",
    codexReviewScript: "scripts/codex-review.ts",
  });
  // Neither wfport nor the source can know the session's gh identity, so
  // no strategy is baked into prompts: the MCP order stays, flagged.
  assert.match(routed.code, /mcp__github__add_issue_comment/);
  assert.doesNotMatch(routed.code, /bun scripts\/codex-review\.ts request/);
  assert.ok(
    routed.report.gaps.some(
      (g) => g.kind === "codex-mcp" && /identity|authenticated/.test(g.detail),
    ),
  );
  assert.ok(
    routed.report.gaps.some(
      (g) => g.kind === "codex-mcp" && /scripts\/codex-review\.ts/.test(g.detail),
    ),
  );
  // Both candidate prompt variants are named so the chooser sees them.
  assert.ok(
    routed.report.gaps.some(
      (g) => g.kind === "codex-mcp" && /Variant A/.test(g.detail) && /Variant B/.test(g.detail),
    ),
  );
  // And the override syntax itself is stated in the gap, not just in docs.
  assert.ok(
    routed.report.gaps.some(
      (g) => g.kind === "codex-mcp" && /wfport:codex-route script-only/.test(g.detail),
    ),
  );
});

test("template-literal prompts survive conversion and still compile", async () => {
  const src = [
    'export const meta = { name: "s", description: "d", whenToUse: "w", phases: [] };',
    "const r = await agent(`Post the mention with mcp__github__add_issue_comment for ${pr}.`, { label: 'x' });",
    "return { r };",
  ].join("\n");
  const { code } = convert(src, {
    inputName: "codex-tmpl.js",
    codexReviewScript: "scripts/codex-review.ts",
  });
  const vm = await import("node:vm");
  const wrapped =
    "async function __muse_workflow(agent, parallel, phase, log, pipeline, args, budget) {\n" +
    `${code}\n}`;
  vm.compileFunction(wrapped, []);
});

test("model constants and model: literals are mapped in the text, not just at dispatch", () => {
  const src = [
    'export const meta = { name: "s", description: "d", whenToUse: "w", phases: [] };',
    'const CITATION_AUDIT_MODEL = "sonnet";',
    'const r = await agent("hi", { label: "x", model: "opus" });',
    "return { r };",
  ].join("\n");
  const { code } = convert(src, { inputName: "models.js" });
  assert.match(code, /const CITATION_AUDIT_MODEL = "muse-spark-1\.3";/);
  assert.match(code, /model: "muse-wonder-1\.0"/);
  assert.doesNotMatch(code, /= "sonnet"|model: "opus"/);
});

test("known Claude-only tool names drop from inventories; spread returns keep their shape", () => {
  const src = [
    'export const meta = { name: "s", description: "d", whenToUse: "w", phases: [] };',
    'const AGENT_TOOLS = ["Read", "Artifact", "Monitor", "TaskStop"];',
    'const r = await agent("hi", { label: "x" });',
    "return { ...r, extra: 1 };",
  ].join("\n");
  const { code, report } = convert(src, { inputName: "tools3.js" });
  assert.doesNotMatch(code, /"Artifact"|"Monitor"|"TaskStop"/);
  assert.ok(report.gaps.some((g) => g.kind === "tool-names" && /Artifact/.test(g.detail)));
  // A spread may already carry status: converter must not hardcode one.
  assert.doesNotMatch(code, /status: "ok", \.\.\.r/);
});

test("trailing whitespace is trimmed outside template literals only", () => {
  const src =
    'export const meta = { name: "s", description: "d", whenToUse: "w", phases: [] };   \n' +
    "const s = `keep me   \nnext`;\n" +
    'const r = await agent("hi", { label: "x" });  \n' +
    "return { r };\n";
  const { code } = convert(src, { inputName: "ws.js" });
  assert.doesNotMatch(code, /phases: \[\] \};   \n/);
  assert.doesNotMatch(code, /label: "x" \}\);  \n/);
  assert.match(code, /keep me   \nnext`/);
});

test("extended tool names map and terminal return gains status", () => {
  const src = [
    'export const meta = { name: "s", description: "d", whenToUse: "w", phases: [] };',
    'const AGENT_TOOLS = ["TodoWrite", "WebFetch", "WebSearch", "NotebookRead"];',
    'const r = await agent("hi", { label: "x" });',
    "return { r };",
  ].join("\n");
  const { code, report } = convert(src, { inputName: "tools2.js" });
  assert.match(
    code,
    /\["muse\.write_todos", "muse\.web_fetch", "muse\.web_search", "muse\.read_file"\]/,
  );
  assert.match(code, /return \{ status: museClassifyStatus\(\[r\]\), r \};/);
  assert.ok(report.gaps.some((g) => g.kind === "return" && /status/.test(g.detail)));
});

test("toil-shape: fragments, notes, titles, dynamic types, model pin, mcp", () => {
  const { code, report } = convert(toilShape, { inputName: "toil-shape.workflow.js" });
  // Choke points cover every dispatch, including the helper-defined ones.
  assert.match(code, /const MUSE_ROLE_FOR = \{/);
  assert.match(code, /"tl-runner": "You are a mechanical runner/);
  assert.match(code, /"tl-select": "You are the toil-block selector/);
  assert.match(code, /"tl-fix": "You are the toil-block fixer/);
  assert.match(code, /"readonly-reviewer": "You are a read-only reviewer/);
  const dispatches = [...code.matchAll(/museDispatchArgs\(/g)].length;
  assert.ok(dispatches >= 6);
  assert.equal([...code.matchAll(/\.then\(museResult\)/g)].length, dispatches);
  // Fragment + schema descriptions stripped; field names (titles, notes) kept.
  assert.match(code, /const INHERITED_PROPERTY = \{\s*type: "boolean",\s*\};/);
  assert.match(code, /notes: \{ type: "string" \}/);
  assert.match(code, /title: \{ type: "string" \}/);
  assert.doesNotMatch(code, /description: "One line for the manifest/);
  const values = report.agentTypes.map((a) => a.value).sort();
  assert.deepEqual(values, ["readonly-reviewer", "tl-fix", "tl-runner", "tl-select"]);
  assert.ok(
    report.gaps.some(
      (g) => g.kind === "agentType" && /dynamic agentType spec\.agentType/.test(g.detail),
    ),
  );
  assert.ok(
    report.gaps.some(
      (g) => g.kind === "agentType" && /dynamic agentType options\.runnerType/.test(g.detail),
    ),
  );
  assert.ok(report.gaps.some((g) => g.kind === "model"));
  assert.ok(report.gaps.some((g) => g.kind === "codex-mcp"));
  // Comment-text banned mentions are not uses; stripped schemas are clean.
  assert.ok(!report.gaps.some((g) => g.kind === "banned-api"));
  assert.ok(!report.banned.length);
  for (const s of report.schemas) assert.deepEqual(s.issues, []);
});

test("read-only agent file tools are a blocking tool-restriction gap for muse", () => {
  const { report } = convert(sample, {
    inputName: "sample.workflow.js",
    agentsDir: join(here, "fixtures", "agents"),
  });
  const gap = report.gaps.find((g) => g.kind === "tool-restriction");
  assert.ok(gap, "expected a tool-restriction gap");
  // The generated file itself discloses the loss in its header, not just the report.
  const { code } = convert(sample, {
    inputName: "sample.workflow.js",
    agentsDir: join(here, "fixtures", "agents"),
  });
  assert.match(
    code,
    /WARNING: agent tool caps are prompt-only in this port for: readonly-reviewer/,
  );
  assert.match(gap.detail, /readonly-reviewer/);
  assert.match(gap.detail, /Read, Glob, Grep/);
  assert.match(gap.detail, /prompt-only|NOT enforced/);
  const entry = report.agentTypes.find((a) => a.value === "readonly-reviewer");
  assert.deepEqual(entry?.tools, ["Read", "Glob", "Grep"]);
  // A write-capable agent file (Read, Write) is not read-only gated, but
  // its cap is still a named tool-restriction gap (all caps are, now).
  const { report: rep2 } = convert(toilRounds, {
    inputName: "toil-rounds.workflow.js",
    agentsDir: join(here, "fixtures", "agents"),
  });
  const capGap = rep2.gaps.find(
    (g) => g.kind === "tool-restriction" && /tl-reporter/.test(g.detail),
  );
  assert.ok(capGap, "expected a tool-restriction gap for tl-reporter");
  assert.match(capGap.detail, /cap is not enforced/);
  assert.doesNotMatch(capGap.detail, /allowUnenforcedReadonly/);
});

test("existing agent files are pointed at, not collapsed to one-line roles", () => {
  const { code, report } = convert(sample, {
    inputName: "sample.workflow.js",
    agentsDir: join(here, "fixtures", "agents"),
  });
  // readonly-reviewer.md exists: pointer plus the one-line contract summary.
  assert.match(code, /"readonly-reviewer": "Read .*readonly-reviewer\.md first and follow it/);
  assert.match(code, /follow it[^"]*You are a read-only reviewer/);
  // No invented role prose: the pointer plus the source-derived summary only.
  assert.doesNotMatch(code, /full role contract/);
  // Read-only roles carry the binds-exactly instruction (hand-port wording).
  assert.match(code, /binds exactly as if it were one/);
  assert.doesNotMatch(code, /"readonly-reviewer": "You are a read-only reviewer/);
  // bg-fix has no agent file: the short fallback role stays.
  assert.match(code, /"bg-fix": "You are a bg-fix agent/);
  const entry = report.agentTypes.find((a) => a.value === "readonly-reviewer");
  assert.match(entry?.action ?? "", /points at/);
});

test("maintainer-notes blocks are carried through conversion verbatim", () => {
  const src = [
    "// wfport:maintainer-notes begin",
    "// Fork note: the Codex round is script-only in this project.",
    "// wfport:maintainer-notes end",
    'export const meta = { name: "s", description: "d", whenToUse: "w", phases: [] };',
    'const r = await agent("hi", { label: "x" });',
    "return { r };",
  ].join("\n");
  const { code } = convert(src, { inputName: "notes.js" });
  assert.match(
    code,
    /\/\/ wfport:maintainer-notes begin\n\/\/ Fork note: the Codex round is script-only in this project\.\n\/\/ wfport:maintainer-notes end/,
  );
});

test("mcp__ tool orders in prompts are flagged for muse children", () => {
  const src = [
    'export const meta = { name: "s", description: "d", whenToUse: "w", phases: [] };',
    'const r = await agent("Request review with mcp__github__add_issue_comment, then collect it.", { label: "codex-request" });',
    "return { r };",
  ].join("\n");
  const { report } = convert(src, { inputName: "mcp.js" });
  const gap = report.gaps.find((g) => g.kind === "mcp-tool");
  assert.ok(gap, "expected an mcp-tool gap");
  assert.match(gap.detail, /mcp__github__add_issue_comment/);
  assert.match(gap.detail, /no MCP tools/);
});

test("codex-review fallback path is flagged even without tl-runner", () => {
  const src = [
    'export const meta = { name: "s", description: "d", whenToUse: "w", phases: [] };',
    'const r = await agent("Fall back to scripts/codex-review.ts when the mention fails.", { label: "codex-request" });',
    "return { r };",
  ].join("\n");
  const { report } = convert(src, { inputName: "codex-fallback.js" });
  assert.ok(report.gaps.some((g) => g.kind === "codex-mcp"));
});

test("tool inventories map Claude tool names to Muse names; mcp/ToolSearch flagged", () => {
  const src = [
    'export const meta = { name: "s", description: "d", whenToUse: "w", phases: [] };',
    'const AGENT_TOOLS = { runner: ["Read", "Write", "Bash", "Glob", "Grep"], reviewer: ["Read", "ToolSearch", "mcp__github__add_issue_comment"] };',
    "const recordToolGaps = (held) => AGENT_TOOLS.runner.filter((t) => !held.includes(t));",
    'const r = await agent("Do it.", { label: "x" });',
    "return { r };",
  ].join("\n");
  const { code, report } = convert(src, { inputName: "tools.js" });
  // Whole-string inventory entries become Muse tool names.
  assert.match(code, /"muse\.read_file", "muse\.write_file", "muse\.bash", "muse\.search"/);
  // Glob and Grep both map to muse.search: the duplicate is dropped.
  assert.doesNotMatch(code, /"muse\.search", "muse\.search"/);
  assert.doesNotMatch(code, /"(Read|Write|Bash|Glob|Grep)"/);
  // Names with no Muse equivalent are dropped from inventory arrays (and
  // reported), so tool-gap checks never chase tools no Muse child holds.
  assert.doesNotMatch(code, /"ToolSearch"|"mcp__github__add_issue_comment"/);
  const gap = report.gaps.find((g) => g.kind === "tool-names" && /ToolSearch/.test(g.detail));
  assert.ok(gap, "expected a tool-names gap for ToolSearch");
  assert.match(gap.detail, /no Muse equivalent/);
  assert.ok(
    report.gaps.some((g) => g.kind === "tool-names" && /Read->muse\.read_file/.test(g.detail)),
  );
  // The ruling is stated: mapped lists are carried requirements, not a
  // claim about held tools (Muse children inherit the full session set).
  assert.ok(
    report.gaps.some(
      (g) => g.kind === "tool-names" && /inherit the full session toolset/.test(g.detail),
    ),
  );
  // Prose mentioning a tool is not an inventory entry and is left alone.
  const prose = convert(
    'export const meta = { name: "s", description: "d", whenToUse: "w", phases: [] };\nconst r = await agent("Use the Read tool first, then Bash.", { label: "x" });\nreturn { r };\n',
    { inputName: "prose.js" },
  );
  assert.match(prose.code, /Use the Read tool first, then Bash\./);
});

test("conditional-required descriptions and stripped constraints are named gaps", () => {
  const src = [
    'export const meta = { name: "s", description: "d", whenToUse: "w", phases: [] };',
    "const SELECT_SCHEMA = {",
    '  type: "object",',
    '  required: ["status"],',
    "  properties: {",
    '    status: { type: "string", enum: ["picked", "none"] },',
    '    labels: { type: "array", items: { type: "string" }, description: "Required when status is picked." },',
    '    specIssue: { type: "integer", minimum: 1 },',
    '    specRevision: { type: "string", pattern: "^[a-f0-9]{64}$" },',
    "  },",
    "};",
    'const r = await agent("Pick.", { label: "select", schema: SELECT_SCHEMA });',
    "return { r };",
  ].join("\n");
  const { report } = convert(src, { inputName: "conditional.js" });
  const cond = report.gaps.find((g) => g.kind === "conditional-required");
  assert.ok(cond, "expected a conditional-required gap");
  assert.match(cond.detail, /labels/);
  assert.match(cond.detail, /Required when status is picked/);
  assert.ok(
    report.gaps.some((g) => g.kind === "schema-constraint" && /specIssue.*minimum/.test(g.detail)),
  );
  assert.ok(
    report.gaps.some(
      (g) => g.kind === "schema-constraint" && /specRevision.*pattern/.test(g.detail),
    ),
  );
});

test("root-level schema keys name the schema once", () => {
  const src = [
    'export const meta = { name: "s", description: "d", whenToUse: "w", phases: [] };',
    "const RESULT_SCHEMA = {",
    '  type: "object",',
    '  required: ["item"],',
    "  properties: {",
    '    item: { $ref: "#/definitions/item" },',
    '    extra: { type: "object", additionalProperties: { type: "string" } },',
    "  },",
    "  additionalProperties: false,",
    "};",
    'const r = await agent("Fetch item.", { label: "x", schema: RESULT_SCHEMA });',
    "return { r };",
  ].join("\n");
  const { report } = convert(src, { inputName: "07-ref-additional.js" });
  assert.ok(
    !report.gaps.some((g) => /RESULT_SCHEMA\.RESULT_SCHEMA/.test(g.detail)),
    "root gap must not repeat the schema name",
  );
  assert.ok(
    report.gaps.some(
      (g) => g.kind === "schema-constraint" && /RESULT_SCHEMA\.additionalProperties/.test(g.detail),
    ),
  );
});

test("every agent-file tool cap is a named gap, not only the reviewer's", () => {
  const src = [
    'export const meta = { name: "s", description: "d", whenToUse: "w", phases: [] };',
    'const a = await agent("Work.", { agentType: "modeled-type", label: "a" });',
    'const b = await agent("Post.", { agentType: "mcp-type", label: "b" });',
    "return { a };",
  ].join("\n");
  const { report } = convert(src, {
    inputName: "caps.js",
    agentsDir: join(here, "fixtures", "agents"),
  });
  // modeled-type caps at Read, Write (write-capable, still a cap).
  assert.ok(
    report.gaps.some((g) => g.kind === "tool-restriction" && /modeled-type/.test(g.detail)),
  );
  // mcp-type's granted MCP tool is lost in Muse.
  assert.ok(
    report.gaps.some(
      (g) =>
        g.kind === "tool-restriction" &&
        /mcp-type/.test(g.detail) &&
        /mcp__github__add_issue_comment/.test(g.detail),
    ),
  );
});

test("museClassifyStatus only treats failed outcomes as needs-fix", () => {
  const museClassifyStatus = new Function(`${museHelpers([])}\n; return museClassifyStatus;`)();
  // Healthy: falsy primitives (0, false, "") and skipped strings are fine.
  assert.equal(
    museClassifyStatus([{ status: "ok" }, [{ status: "ok" }], "skipped", 0, false, ""]),
    "ok",
  );
  // Legitimately null optional legs (sweepStop, reflect) are not failures.
  assert.equal(museClassifyStatus([null, undefined, { status: "ok" }]), "ok");
  assert.equal(museClassifyStatus([[{ status: "needs-fix" }]]), "needs-fix");
  assert.equal(museClassifyStatus([{ status: "abort" }]), "needs-fix");
});

test("codex route can be declared by a project override directive", () => {
  const src = [
    "// wfport:codex-route script-only",
    'export const meta = { name: "s", description: "d", whenToUse: "w", phases: [] };',
    'const r = await agent("Post the mention with mcp__github__add_issue_comment.", { label: "codex-request" });',
    "return { r };",
  ].join("\n");
  const { code, report } = convert(src, {
    inputName: "codex-override.js",
    codexReviewScript: "scripts/codex-review.ts",
  });
  assert.doesNotMatch(code, /mcp__github__add_issue_comment/);
  assert.match(code, /bun scripts\/codex-review\.ts request/);
  assert.ok(report.gaps.some((g) => g.kind === "codex-mcp" && /project override/.test(g.detail)));
});

test("repeated MCP orders dedupe to one gap per tool", () => {
  const src = [
    'export const meta = { name: "s", description: "d", whenToUse: "w", phases: [] };',
    'const a = await agent("Use mcp__mem0__search_memories first.", { label: "a" });',
    'const b = await agent("Use mcp__mem0__search_memories again.", { label: "b" });',
    "return { a };",
  ].join("\n");
  const { report } = convert(src, { inputName: "mcp-dedupe.js" });
  const hits = report.gaps.filter(
    (g) => g.kind === "mcp-tool" && /mcp__mem0__search_memories/.test(g.detail),
  );
  assert.equal(hits.length, 1);
  assert.match(hits[0]?.detail ?? "", /2 sites/);
});

test("unmapped names inside a TOOLS inventory drop instead of leaking", () => {
  const src = [
    'export const meta = { name: "s", description: "d", whenToUse: "w", phases: [] };',
    'const AGENT_TOOLS = ["Read", "DesignSync", "SomethingCustom"];',
    'const r = await agent("hi", { label: "x" });',
    "return { r };",
  ].join("\n");
  const { code, report } = convert(src, { inputName: "tools-leak.js" });
  assert.doesNotMatch(code, /"DesignSync"|"SomethingCustom"/);
  assert.ok(report.gaps.some((g) => g.kind === "tool-names" && /DesignSync/.test(g.detail)));
});

test("read-only dispatch warns by default and only throws when strict", () => {
  /** @type {string[]} */
  const logs = [];
  const make = (/** @type {unknown} */ argsVal) =>
    new Function(
      "log",
      "args",
      `${museHelpers(["readonly-reviewer"], {}, {}, {}, ["readonly-reviewer"])}\n; return museDispatchArgs;`,
    )((/** @type {unknown} */ m) => logs.push(String(m)), argsVal);
  // Default: dispatch proceeds, with a loud warning (fork-compatible).
  const out = make({})("brief", { agentType: "readonly-reviewer" });
  assert.equal(out.agentType, "general-purpose");
  assert.ok(logs.some((l) => /prompt-only/.test(l)));
  // Strict: the caller can turn the warning into a refusal.
  assert.throws(
    () => make({ strictReadonlyGate: true })("brief", { agentType: "readonly-reviewer" }),
    /strictReadonlyGate|allowUnenforcedReadonly/,
  );
  // Explicit opt-in silences the warning.
  const before = logs.length;
  make({ allowUnenforcedReadonly: true })("brief", { agentType: "readonly-reviewer" });
  assert.equal(logs.length, before);
});

test("banned APIs count only in code, with real lines", () => {
  const src = [
    "// no `Date.now()` here — comment only",
    "const r = await agent(`at ${Date.now()}`, { label: 'a' });",
    "return r;",
  ].join("\n");
  const { report } = convert(src, { inputName: "banned.js" });
  assert.deepEqual(report.banned, ["Date.now"]);
  const gap = report.gaps.find((g) => g.kind === "banned-api");
  assert.ok(gap);
  assert.equal(gap.line, 2);
});

test("stripSchemaProps keeps field names and runtime notes", () => {
  const { text, removed } = stripSchemaProps(
    [
      "{",
      '  type: "object",',
      "  properties: {",
      '    title: { type: "string" },',
      '    note: { type: "string" },',
      '    notes: { type: "string" },',
      '    about: { type: "string", description: "Why." },',
      "  },",
      "}",
    ].join("\n"),
  );
  assert.deepEqual(removed, { description: 1, title: 0, notes: 0, constraints: 0 });
  assert.match(text, /title: \{ type: "string" \}/);
  assert.match(text, /note: \{ type: "string" \}/);
  assert.match(text, /notes: \{ type: "string" \}/);
  assert.doesNotMatch(text, /description/);
  const kept = stripSchemaProps('`x`; const r = { notes: value ? "a" : "b" };');
  assert.deepEqual(kept.removed, { description: 0, title: 0, notes: 0, constraints: 0 });
  // A genuine schema-level notes key is still stripped.
  const dropped = stripSchemaProps('{ type: "object", notes: { text: "freeform" } }');
  assert.equal(dropped.removed.notes, 1);
  assert.doesNotMatch(dropped.text, /notes/);
});

test("stripSchemaProps removes rejected constraint keys but keeps keyword-named fields", () => {
  const { text, removed } = stripSchemaProps(
    [
      "{",
      '  type: "object",',
      "  properties: {",
      '    issue: { type: "integer", minimum: 1 },',
      '    pattern: { type: "string" },',
      '    choice: { type: "string", anyOf: [{ type: "string" }, { type: "number" }], format: "slug" },',
      "  },",
      "  additionalProperties: false,",
      "}",
    ].join("\n"),
  );
  // minimum, anyOf, format, additionalProperties go; the field named
  // `pattern` stays because its value is a schema object, not a pattern.
  assert.equal(removed.constraints, 4);
  assert.doesNotMatch(text, /minimum|anyOf|format:|additionalProperties/);
  assert.match(text, /issue: \{ type: "integer"\s*\}/);
  assert.match(text, /pattern: \{ type: "string" \}/);
});

test("E1: enum values containing ', description:' text survive stripping byte-identical", () => {
  const src = [
    "export const meta = { name: 's', description: 'd', whenToUse: 'w', phases: [] };",
    "const RESULT_SCHEMA = {",
    '  type: "object",',
    '  required: ["status"],',
    "  properties: {",
    '    status: { type: "string", enum: ["a, description: \'x\'", "plain"] },',
    '    label: { type: "string", description: "real description here", enum: ["one, description: \'y\'", "two"] },',
    "  },",
    "};",
    "const r = await agent('Classify.', { label: 'x', schema: RESULT_SCHEMA });",
    "return { r };",
  ].join("\n");
  const { code } = convert(src, { inputName: "06-enum-literal-description.js" });
  assert.match(code, /"a, description: 'x'"/);
  assert.match(code, /"one, description: 'y'"/);
  // The genuine key is stripped from the executable schema (it survives only
  // as data in the wfport:preserve comment block for round-trip restore).
  assert.doesNotMatch(code.slice(code.indexOf("const RESULT_SCHEMA")), /real description here/);
});

test("E3: field named notes inside properties: survives while required lists it", () => {
  const src = [
    "export const meta = { name: 's', description: 'd', whenToUse: 'w', phases: [] };",
    "const RESULT_SCHEMA = {",
    '  type: "object",',
    '  required: ["notes", "status"],',
    "  properties: {",
    '    notes: { type: "string" },',
    '    status: { type: "string", enum: ["ok", "bad"] },',
    "  },",
    "};",
    "const r = await agent('Give notes and status.', { label: 'x', schema: RESULT_SCHEMA });",
    "return { r };",
  ].join("\n");
  const { code, report } = convert(src, { inputName: "04-notes-required.js" });
  // The field name under properties: is data and is kept, so required stays
  // satisfiable; nothing is stripped, so no schema gap and no preserve block.
  assert.match(code, /notes: \{ type: "string" \}/);
  assert.match(code, /required: \["notes", "status"\]/);
  assert.deepEqual(report.schemas[0]?.issues, []);
  assert.ok(!report.gaps.some((g) => g.kind === "schema" && /notes/.test(g.detail)));
  assert.deepEqual(report.preserved, []);
});

test("E6: meta rewrite tolerates whitespace and scopes name: to the meta object", () => {
  const spaced = [
    "export  const  meta  =  {",
    '  name: "whitespace-meta",',
    '  description: "Meta with extra whitespace",',
    '  whenToUse: "Edge test",',
    '  phases: [{ title: "Work", detail: "do work" }],',
    "};",
    'const r = await agent("Do the thing", { label: "one" });',
    "return { r };",
  ].join("\n");
  const spacedOut = convert(spaced, { inputName: "c1-meta-whitespace.js" });
  assert.match(
    spacedOut.code,
    /^const meta \/\* Muse: name\/description move to the Workflow launch \*\/ = \{$/m,
  );
  assert.doesNotMatch(spacedOut.code, /\*\/ta  =  \{/);
  assert.equal(spacedOut.report.metaName, "whitespace-meta");

  const newlines = [
    "export",
    "  const",
    "  meta = {",
    '  name: "nl-meta",',
    '  description: "d",',
    '  whenToUse: "w",',
    "  phases: [],",
    "};",
    'const r = await agent("hi", {label:"x"});',
    "return {r};",
  ].join("\n");
  const newlinesOut = convert(newlines, { inputName: "c1b-meta-newlines.js" });
  assert.match(
    newlinesOut.code,
    /^const meta \/\* Muse: name\/description move to the Workflow launch \*\/ = \{$/m,
  );
  assert.doesNotMatch(newlinesOut.code, /\*\/meta = \{/);
  assert.equal(newlinesOut.report.metaName, "nl-meta");

  const noName = [
    "export const meta = {",
    '  description: "No name here",',
    '  whenToUse: "Edge test",',
    '  phases: [{ title: "Work", detail: "do work" }],',
    "};",
    'const opts = { name: "unrelated-thing", label: "keep" };',
    'phase("Work");',
    'const r = await agent("Do the thing", opts);',
    'const s = await agent("Other", { name: "something", label: "two" });',
    "return { r, s };",
  ].join("\n");
  const noNameOut = convert(noName, { inputName: "c2-meta-no-name.js" });
  assert.equal(noNameOut.report.metaName, null);
  assert.ok(noNameOut.report.gaps.some((g) => g.kind === "meta"));
  assert.doesNotMatch(noNameOut.code, /Converted from Claude Workflow "unrelated-thing"/);
});

test("convert strips rejected schema constraints and reports them clean", () => {
  const src = [
    "export const meta = { name: 's', description: 'd', whenToUse: 'w', phases: [] };",
    "const RESULT_SCHEMA = { type: 'object', properties: { issue: { type: 'integer', minimum: 1 } } };",
    "const r = await agent('hi', { label: 'x', schema: RESULT_SCHEMA });",
    "return { r };",
  ].join("\n");
  const { code, report } = convert(src, { inputName: "min.js" });
  // The executable schema is clean; the word survives only as data in the
  // wfport:preserve comment, where the Muse runner ignores it.
  assert.doesNotMatch(code.slice(code.indexOf("const RESULT_SCHEMA")), /minimum/);
  assert.match(code, /\/\/ wfport:preserve \{.*"key":"minimum"/);
  assert.deepEqual(report.schemas[0]?.issues, []);
  assert.ok(report.gaps.some((g) => g.kind === "schema" && /rejected constraint/.test(g.detail)));
});

test("codeOnly blanks comments and strings but keeps interpolation code", () => {
  const src = [
    "// Date.now in a comment",
    "const a = \"agentType: 'x'\";",
    "const t = `at ${Date.now()} done`;",
    "const r = await agent(p, { agentType: spec.agentType });",
  ].join("\n");
  const masked = codeOnly(src);
  assert.doesNotMatch(masked, /Date\.now in a comment/);
  assert.match(masked, /\$\{Date\.now\(\)\}/);
  const found = collectAgentTypes(src);
  assert.deepEqual(
    found.dynamics.map((d) => d.expr),
    ["spec.agentType"],
  );
  assert.deepEqual(found.literals, []);
});

test("grok: comment mentions are not call sites; prompts/structure carry over", () => {
  const { code, facts, gaps } = emitGrok(toilRounds, {
    inputName: "toil-rounds.workflow.js",
    agentsDir: join(here, "fixtures", "agents"),
  });
  // One comment mention (`await agent()`), one helper, one parallel of two
  // thunks, one schema const: 4 real agent() calls, 1 parallel() site.
  assert.equal(facts.calls.length, 4);
  assert.equal(facts.parallelSites, 1);
  assert.equal(
    facts.calls.filter((c) => toilRounds.split("\n")[c.line - 1].trimStart().startsWith("//"))
      .length,
    0,
  );
  // Zero agent() calls for the comment: every emitted agent( traces to a
  // real source line, and no TODO prompt names the comment's line.
  const commentLine = toilRounds.split("\n").findIndex((l) => l.includes("not a call site")) + 1;
  assert.ok(commentLine > 0);
  assert.doesNotMatch(code, new RegExp(`TODO: translate prompt \\(source line ${commentLine}\\)`));
  // The report never points output_schema at the options object.
  assert.ok(!gaps.some((g) => g.kind === "output_schema" && /options/.test(g.detail)));
  assert.ok(gaps.some((g) => g.kind === "parallel"));
  // Proxy for validate_only (no Rhai engine in this repo): the script must
  // be self-contained Rhai — meta first, no JS-only syntax, every
  // output_schema defined, no TODO prompts, result carried to complete().
  assert.match(code, /^\s*(?:\/\/.*\n|\n)*let meta = #\{/);
  assert.doesNotMatch(code, /`/);
  assert.doesNotMatch(code, /\bawait\s/);
  assert.doesNotMatch(code, /\basync\s/);
  assert.doesNotMatch(code, /^\s*export\s/m);
  assert.doesNotMatch(code, /===|!==|\?\?|\?\.|TODO: translate prompt/);
  assert.doesNotMatch(code, /output_schema: options\b/);
  assert.doesNotMatch(code, /museDispatchArgs\(\s*,/);
  assert.match(code, /let REVIEW_SCHEMA = #\{/);
  assert.match(code, /agent_type: "readonly-reviewer"/);
  assert.match(code, /agent_type: "tl-reporter"/);
  assert.match(code, /capability_mode: "read-only"/);
  assert.match(code, /capability_mode: "all"/);
  // Agent files resolve both modes from their tools lists: the reviewer
  // (Read/Glob/Grep) verifies read-only, the reporter (Read/Write)
  // verifies all — neither carries a placeholder gap. tl-runner has no
  // agent file, so its heuristic mode keeps the confirm-by-hand gap.
  const capGaps = gaps.filter((g) => g.kind === "capability_mode");
  assert.ok(!capGaps.some((g) => g.detail.includes("readonly-reviewer")));
  assert.ok(!capGaps.some((g) => g.detail.includes("tl-reporter")));
  assert.ok(capGaps.some((g) => g.detail.includes("tl-runner")));
  assert.match(code, /output_schema: REVIEW_SCHEMA/);
  assert.match(code, /#\{ title: "Review", detail: "review axes in rounds" \}/);
  assert.match(code, /phase\("Bootstrap"\);/);
  assert.match(code, /phase\("Review"\);/);
  assert.match(code, /args\.maxRounds/);
  assert.match(code, /while round < maxRounds \{/);
  assert.match(code, /parallel\(\[/);
  assert.match(code, /prompt: "Review " \+ json_encode\(axis\)/);
  assert.match(code, /label: "review:" \+ axis/);
  assert.match(code, /fn dispatchOne\(options\) \{/);
  assert.match(code, /complete\(#\{[^}]*report[^}]*\}\);/);
  // Every output_schema reference resolves to a definition in the output.
  for (const m of code.matchAll(/output_schema: ([A-Za-z_$][\w$]*)/g)) {
    assert.ok(
      new RegExp(`let ${m[1]} = #\\{`).test(code),
      `output_schema ${m[1]} is not defined in the output`,
    );
  }
});

test("E7: helper-only returns do not satisfy the top-level return check", () => {
  const src = [
    "export const meta = {",
    '  name: "c2-helper-only",',
    '  description: "Only return is inside helper function",',
    '  whenToUse: "edge test",',
    '  phases: [{ title: "Work", detail: "do work" }],',
    "};",
    "function pickBest(candidates) {",
    "  if (candidates.length === 0) {",
    '    return { status: "empty", pick: null };',
    "  }",
    '  return { status: "ok", pick: candidates[0] };',
    "}",
    'const first = await agent("Gather candidates", { label: "gather" });',
    'log("gathered");',
  ].join("\n");
  const { code, report } = convert(src, { inputName: "c2-helper-only-return.js" });
  assert.ok(
    report.gaps.some((g) => g.kind === "return"),
    "expected a return-kind gap for a body with no top-level return",
  );
  const claudeResult = verifyClaude(src);
  assert.ok(
    claudeResult.errors.some((e) => e.code === "E_NO_RETURN"),
    "expected verifyClaude to flag the missing top-level return",
  );
  const museResult = verifyMuse(code);
  assert.ok(
    museResult.errors.some((e) => e.code === "E_NO_RETURN"),
    "expected verifyMuse to flag the converted output's missing top-level return",
  );
});

test("provenance: claude->muse and claude->grok outputs carry the wfport stamp", () => {
  const stamp = new RegExp(
    `// wfport:converted-by wfport@${VERSION.replaceAll(".", "\\.")} from=claude to=`,
  );
  const muse = convert(sample, { inputName: "sample.workflow.js" });
  assert.match(muse.code, new RegExp(`${stamp.source}muse`));
  const grok = emitGrok(sample, { inputName: "sample.workflow.js" });
  assert.match(grok.code, new RegExp(`${stamp.source}grok`));
  // The stamp must not break the dialect checks on the outputs.
  assert.equal(verifyMuse(muse.code).provenance?.wfport, VERSION);
  assert.equal(verifyGrok(grok.code).provenance?.wfport, VERSION);
});
