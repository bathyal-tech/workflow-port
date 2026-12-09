import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { convert } from "../src/convert.mjs";
import { emitGrok, emitGrokFromFacts, extractFacts, extractGrokFacts } from "../src/grok.mjs";
import { extractMuseFacts, emitMuseFromFacts } from "../src/muse.mjs";
import { convertMuseToClaude, emitClaudeFromFacts } from "../src/claude.mjs";
import { verifyMuse } from "../src/verify.mjs";
import { VERSION } from "../src/version.mjs";

const here = dirname(fileURLToPath(import.meta.url));

const MUSE_SRC = `export default async function workflow(host) {
  host.phase("Bootstrap");
  host.log("starting");
  const first = await host.agent({ input: "Do it", agentType: "general-purpose", label: "first" });
  const pair = await host.parallel([{ input: "A", label: "a" }, { input: "B" }]);
  return { status: "ok", ref: first, text: "done" };
}
`;

const GROK_SRC = `let meta = #{
    name: "sweep",
    description: "A sweep.",
    when_to_use: "Test only.",
    phases: [#{ title: "Bootstrap" }],
};
let r1 = agent(
    "First prompt",
    #{ label: "first", capability_mode: "read-only", phase: "Bootstrap" },
);
complete(#{ status: "done" });
`;

test("claude->muse->claude: stripped schema keys round-trip via wfport:preserve", () => {
  const claudeSrc = [
    'export const meta = { name: "s", description: "d", whenToUse: "w", phases: [] };',
    "const RESULT_SCHEMA = {",
    '  type: "object",',
    '  description: "top-level schema note",',
    '  required: ["status"],',
    "  properties: {",
    '    status: { type: "string", enum: ["ok"], description: "probe status" },',
    '    count: { type: "integer", minimum: 1 },',
    '    description: { type: "string" },',
    "  },",
    "};",
    'const r = await agent("hi", { label: "x", schema: RESULT_SCHEMA });',
    "return { status: r, ref: r, text: r };",
  ].join("\n");
  const muse = convert(claudeSrc, { inputName: "roundtrip.claude.js" });
  // Muse output cannot carry the keys, but records them for the way back.
  assert.match(muse.code, /\/\/ wfport:preserve-v1 begin/);
  assert.match(muse.code, /\/\/ wfport:preserve \{.*"schema":"RESULT_SCHEMA".*"key":"description"/);
  const schemaText = muse.code.slice(muse.code.indexOf("const RESULT_SCHEMA"));
  assert.doesNotMatch(schemaText.slice(0, schemaText.indexOf("};")), /description: "probe status"/);
  assert.doesNotMatch(schemaText.slice(0, schemaText.indexOf("};")), /minimum/);

  const back = convertMuseToClaude(muse.code, { inputName: "roundtrip.muse.js" });
  assert.match(back.code, /description: "top-level schema note"/);
  assert.match(back.code, /description: "probe status"/);
  assert.match(back.code, /minimum: 1/);
  // The field *named* description survives as a field, exactly once as a keyword restore.
  assert.match(back.code, /description: \{ type: "string" \}/);
  assert.doesNotMatch(back.code, /wfport:preserve/);
  assert.doesNotMatch(back.code, /museDispatchArgs|museSchema/);

  // And the cycle is idempotent: converting back to Muse re-records them.
  const again = convert(back.code, { inputName: "roundtrip2.claude.js" });
  assert.match(again.code, /\/\/ wfport:preserve \{.*"key":"description"/);
});

test("muse->claude: stale preserve entries report a gap, target code wins", () => {
  const src = [
    "// wfport:preserve-v1 begin",
    '// wfport:preserve {"kind":"schema-key","schema":"GONE_SCHEMA","path":[],"key":"description","valueSrc":"\\"lost\\""}',
    "// wfport:preserve-v1 end",
    'const r = await agent({ input: "hi", agentType: "general-purpose", label: "x" });',
    'return { status: "ok", ref: r, text: "done" };',
  ].join("\n");
  const { code, report } = convertMuseToClaude(src, { inputName: "stale.muse.js" });
  assert.doesNotMatch(code, /wfport:preserve/);
  assert.ok(report.gaps.some((g) => g.kind === "preserve" && /GONE_SCHEMA/.test(g.detail)));
});

test("muse->claude: wrapper unwrapped, calls lowered, control flow kept", () => {
  const { code, report } = convertMuseToClaude(MUSE_SRC, { inputName: "flow.muse.js" });
  assert.doesNotMatch(code, /export default async function workflow\(host\)/);
  assert.doesNotMatch(code, /host\.agent/);
  assert.match(code, /export const meta = \{/);
  assert.match(code, /agent\("Do it", \{ agentType: "general-purpose", label: "first" \}\)/);
  assert.match(
    code,
    /parallel\(\[\(\) => agent\("A", \{ label: "a" \}\), \(\) => agent\("B"\)\]\)/,
  );
  assert.match(code, /phase\("Bootstrap"\)/);
  assert.match(code, /log\("starting"\)/);
  assert.match(code, /return \{ status: "ok", ref: first, text: "done" \};/);
  assert.equal(report.source, "muse");
  assert.equal(report.target, "claude");
  assert.equal(report.agentCallSites, 1);
  assert.equal(report.parallelCallSites, 1);
  assert.ok(report.gaps.some((g) => g.kind === "meta"));
  assert.ok(report.gaps.some((g) => g.kind === "agentType"));
});

test("muse facts feed the grok emitter without false capability gaps", () => {
  const facts = extractMuseFacts(MUSE_SRC);
  assert.equal(facts.calls.length, 1);
  assert.equal(facts.calls[0].agentType, "general-purpose");
  assert.equal(facts.parallelSites, 1);
  const { code, gaps } = emitGrokFromFacts(facts, {
    inputName: "flow.muse.js",
    sourceName: "Muse Workflow",
  });
  assert.match(code, /Muse Workflow flow\.muse\.js/);
  assert.match(code, /capability_mode: "all"/);
  assert.ok(!gaps.some((g) => g.kind === "capability_mode"));
  assert.ok(gaps.some((g) => g.kind === "parallel"));
  // claude facts for the same shape also stay quiet on known muse types
  const claudeFacts = extractFacts(
    'const r = await agent("hi", { agentType: "general-purpose" });\nreturn r;\n',
  );
  const again = emitGrokFromFacts(claudeFacts, {});
  assert.ok(!again.gaps.some((g) => g.kind === "capability_mode"));
});

test("muse inline schema is flagged for grok", () => {
  const facts = extractMuseFacts(
    "export default async function workflow(host) {\n" +
      '  const r = await host.agent({ input: "hi", schema: { type: "object" } });\n' +
      "  return r;\n}\n",
  );
  assert.equal(facts.calls[0].schemaInline, true);
  const { gaps } = emitGrokFromFacts(facts, {});
  assert.ok(gaps.some((g) => g.kind === "output_schema"));
});

test("grok facts: meta, labels, capability, terminal complete", () => {
  const facts = extractGrokFacts(GROK_SRC);
  assert.equal(facts.meta?.name, "sweep");
  assert.equal(facts.meta?.whenToUse, "Test only.");
  assert.deepEqual(facts.meta?.phases, ["Bootstrap"]);
  assert.equal(facts.calls.length, 1);
  assert.equal(facts.calls[0].label, "first");
  assert.equal(facts.calls[0].capability, "read-only");
  assert.equal(facts.hasReturn, true);
});

test("grok->muse: labels pass through, read-only and schema need review", () => {
  const facts = extractGrokFacts(GROK_SRC);
  const { code, gaps } = emitMuseFromFacts(facts, { inputName: "flow.rhai" });
  // V1 body shape: no wrapper, no export, bare agent call.
  assert.doesNotMatch(code, /export default async function workflow\(host\)/);
  assert.doesNotMatch(code, /^\s*export\b/m);
  assert.match(code, /agent\(\{ input: "First prompt", label: "first", phase: "Bootstrap" \}\)/);
  assert.match(
    code,
    /^return \{ status: "converted", ref: r1, text: "converted", \.\.\.\{ "status": "done" \} \};/m,
  );
  assert.ok(gaps.some((g) => g.kind === "meta"));
  assert.ok(gaps.some((g) => g.kind === "capability"));
  assert.ok(!gaps.some((g) => g.kind === "control-flow"));
  assert.ok(!gaps.some((g) => g.kind === "return"));
});

test("grok->muse: custom sequential and parallel roles map to valid Muse requests", () => {
  const source = [
    'let worker = agent("Run inventory", #{ agent_type: "tl-reporter", label: "worker", capability_mode: "all" });',
    'let reviews = parallel([#{ prompt: "Review correctness", agent_type: "readonly-reviewer", label: "correctness", capability_mode: "read-only" }, #{ prompt: "Review coverage", agent_type: "readonly-reviewer", label: "coverage", capability_mode: "read-only" }]);',
    "complete(#{ worker: worker, reviews: reviews });",
  ].join("\n");
  const facts = extractGrokFacts(source);
  const agentsDir = join(here, "fixtures", "agents");
  const { code, gaps } = emitMuseFromFacts(facts, { agentsDir });
  const calls = extractMuseFacts(code).calls;
  assert.deepEqual(
    calls.map((call) => call.agentType),
    ["general-purpose", "general-purpose", "general-purpose"],
  );
  assert.deepEqual(
    calls.map((call) => call.label),
    ["worker", "correctness", "coverage"],
  );
  const inputs = calls.map((call) => new Function(`return ${call.promptSrc}`)());
  assert.ok(inputs[0].includes(join(agentsDir, "tl-reporter.md")));
  assert.ok(inputs[0].endsWith("\n\nRun inventory"));
  for (const input of inputs.slice(1)) {
    assert.ok(input.includes(join(agentsDir, "readonly-reviewer.md")));
    assert.match(input, /read-only reviewer/);
  }
  assert.ok(inputs[1].endsWith("\n\nReview correctness"));
  assert.ok(inputs[2].endsWith("\n\nReview coverage"));
  assert.equal(gaps.filter((gap) => gap.kind === "agentType").length, 3);
  assert.equal(gaps.filter((gap) => gap.kind === "capability").length, 2);
  assert.deepEqual(verifyMuse(code).errors, []);
  // The Muse mapping must not mutate shared facts or the Claude route.
  assert.deepEqual(
    facts.calls.map((call) => call.agentType),
    ["tl-reporter", "readonly-reviewer", "readonly-reviewer"],
  );
  const claude = emitClaudeFromFacts(facts);
  assert.match(claude.code, /agentType: "tl-reporter"/);
  assert.match(claude.code, /agentType: "readonly-reviewer"/);
});

test("grok sequential roles ignore commented keys, nested maps, and string contents", () => {
  const source = [
    'let r = agent("Review", #{',
    '  // agent_type: "disabled-reviewer",',
    '  /* agent_type: "block-reviewer", */',
    '  metadata: #{ agent_type: "nested-reviewer" },',
    '  note: "agent_type: \\"string-reviewer\\"",',
    '  agent_type: "general-purpose", capability_mode: "all"',
    "});",
    "complete(r);",
  ].join("\n");
  const facts = extractGrokFacts(source);
  assert.equal(facts.calls[0].agentType, "general-purpose");
  const { code, gaps } = emitMuseFromFacts(facts);
  assert.equal(extractMuseFacts(code).calls[0].agentType, "general-purpose");
  assert.ok(!gaps.some((gap) => gap.kind === "agentType"));
  assert.deepEqual(verifyMuse(code).errors, []);
});

test("grok->muse: missing custom role files retain a named fallback and review gap", () => {
  const facts = extractGrokFacts(
    'let r = parallel([#{ prompt: "Inspect the API", agent_type: "custom-specialist" }]);\ncomplete(r);',
  );
  const { code, gaps } = emitMuseFromFacts(facts, { agentsDir: join(here, "missing-agents") });
  const call = extractMuseFacts(code).calls[0];
  assert.equal(call.agentType, "general-purpose");
  const input = new Function(`return ${call.promptSrc}`)();
  assert.match(input, /You are a custom-specialist agent/);
  assert.ok(input.endsWith("\n\nInspect the API"));
  assert.ok(gaps.some((gap) => gap.kind === "agentType" && /fallback role/.test(gap.detail)));
  assert.deepEqual(verifyMuse(code).errors, []);
});

test("grok->muse: built-in types and prompts remain unchanged", () => {
  const facts = extractGrokFacts(
    [
      "let result = parallel([",
      '#{ prompt: "Do the work", agent_type: "general-purpose" },',
      '#{ prompt: "Run the workflow", agent_type: "workflow-subagent" },',
      '#{ prompt: "Use the default" },',
      "]);",
      "complete(result);",
    ].join("\n"),
  );
  const { code, gaps } = emitMuseFromFacts(facts);
  const calls = extractMuseFacts(code).calls;
  assert.deepEqual(
    calls.map((call) => call.agentType),
    ["general-purpose", "workflow-subagent", null],
  );
  assert.deepEqual(
    calls.map((call) => JSON.parse(call.promptSrc)),
    ["Do the work", "Run the workflow", "Use the default"],
  );
  assert.ok(!gaps.some((gap) => gap.kind === "agentType"));
  assert.deepEqual(verifyMuse(code).errors, []);
});

test("grok->muse: canonical eval seed verifies without custom-agent errors", () => {
  const source = readFileSync(join(here, "eval", "seeds", "seed.grok.rhai"), "utf8");
  const { code, gaps } = emitMuseFromFacts(extractGrokFacts(source), {
    agentsDir: join(here, "eval", "agents"),
  });
  assert.deepEqual(verifyMuse(code).errors, []);
  assert.equal(extractMuseFacts(code).calls.length, 4);
  assert.equal(gaps.filter((gap) => gap.kind === "agentType").length, 4);
  assert.equal(gaps.filter((gap) => gap.kind === "capability").length, 2);
});

test("grok->muse/claude: linear scripts carry no control-flow gap", () => {
  const src = [
    'let meta = #{ name: "edge-commented-parallel", description: "Commented-out parallel job map must not appear", when_to_use: "Edge test only", phases: [#{ title: "Bootstrap" }] };',
    'let RESULT_SCHEMA = #{ "type": "object", "required": ["status"], "properties": #{ "status": #{ "type": "string" } } };',
    'phase("Bootstrap");',
    '// parallel([#{ prompt: "ghost prompt should never run", label: "ghost", capability_mode: "all", output_schema: RESULT_SCHEMA }])',
    'let r1 = agent("Notify the team if the build is green", #{ label: "real", capability_mode: "all", output_schema: RESULT_SCHEMA });',
    "complete(#{ result: r1 });",
    "",
  ].join("\n");
  const facts = extractGrokFacts(src);
  assert.equal(facts.hasControlFlow, false);
  const muse = emitMuseFromFacts(facts, { inputName: "03-commented-parallel.rhai" });
  assert.ok(!muse.gaps.some((g) => g.kind === "control-flow"));
  const claude = emitClaudeFromFacts(facts, { inputName: "03-commented-parallel.rhai" });
  assert.ok(!claude.gaps.some((g) => g.kind === "control-flow"));
});

test("grok->muse/claude: branched scripts keep the control-flow gap", () => {
  const src = [
    'let meta = #{ name: "branched", description: "d", when_to_use: "w", phases: [#{ title: "Bootstrap" }] };',
    'phase("Bootstrap");',
    'let r1 = agent("First", #{ label: "first" });',
    'if mode == "fast" {',
    '  let r2 = agent("Second", #{ label: "second" });',
    "}",
    "complete(#{ result: r1 });",
    "",
  ].join("\n");
  const facts = extractGrokFacts(src);
  assert.equal(facts.hasControlFlow, true);
  const muse = emitMuseFromFacts(facts, { inputName: "branched.rhai" });
  assert.ok(muse.gaps.some((g) => g.kind === "control-flow"));
  const claude = emitClaudeFromFacts(facts, { inputName: "branched.rhai" });
  assert.ok(claude.gaps.some((g) => g.kind === "control-flow"));
});

test("muse body->claude: choke unwrapped, shims stripped, meta restored", () => {
  const { code: museCode } = convert(
    'export const meta = { name: "sweep", description: "d", whenToUse: "w", phases: [] };\n' +
      'const r = await agent("Do it", { agentType: "bg-fix", label: "first" });\n' +
      'const pair = await parallel([() => agent("A", { label: "a" })]);\n' +
      "return { r, pair };\n",
    { inputName: "sweep.js" },
  );
  const { code, report } = convertMuseToClaude(museCode, { inputName: "sweep.muse.js" });
  assert.doesNotMatch(code, /museDispatchArgs|museResult|MUSE_ROLE_FOR/);
  assert.doesNotMatch(code, /host\./);
  assert.match(code, /export const meta = \{/);
  assert.match(code, /agent\("Do it", \{ agentType: "bg-fix", label: "first" \}\)/);
  assert.match(code, /parallel\(\[\(\) => agent\("A", \{ label: "a" \}\)\]\)/);
  // The Muse leg inserted a classified status for its terminal shape; it rides back.
  assert.match(code, /return \{ status: museClassifyStatus\(\[r, pair\]\), r, pair \};/);
  // The classifier definition survives the helper strip (it is plain JS).
  assert.match(code, /const museClassifyStatus = /);
  // No wrapper gap (body shape recognized), no meta gap (carried meta restored).
  assert.ok(!report.gaps.some((g) => g.kind === "wrapper"));
  assert.ok(!report.gaps.some((g) => g.kind === "meta"));
  assert.equal(report.metaName, "sweep");
  assert.ok(report.gaps.some((g) => g.kind === "agentType"));
});

test("grok facts: inline parallel job maps are calls", () => {
  const src = [
    'let meta = #{ name: "s", description: "d", when_to_use: "w", phases: [#{ title: "Review" }] };',
    'let a = agent("First", #{ label: "first" });',
    'let pair = parallel([#{ prompt: "A", label: "a", capability_mode: "read-only" }, #{ prompt: "B", label: "b" }]);',
    "complete(#{ a: a, pair: pair });",
    "",
  ].join("\n");
  const facts = extractGrokFacts(src);
  assert.equal(facts.calls.length, 3);
  assert.equal(facts.calls.filter((c) => c.inParallel).length, 2);
  assert.equal(facts.calls[1].label, "a");
  assert.equal(facts.calls[1].capability, "read-only");
});

test("grok facts: commented and duplicate inline job maps survive", () => {
  const src = [
    'let meta = #{ name: "s", description: "d", when_to_use: "w", phases: [] };',
    "let pair = parallel([",
    "  // correctness axis",
    '  #{ prompt: "A", label: "a" }, // trailing note',
    '  /* tests axis */ #{ prompt: "A", label: "a" },',
    "]);",
    "complete(#{ pair: pair });",
    "",
  ].join("\n");
  const facts = extractGrokFacts(src);
  assert.equal(facts.calls.length, 2);
  assert.notEqual(facts.calls[0].start, facts.calls[1].start);
});

test("grok facts: push builds ignore comments, lookalikes, and resets", () => {
  const src = [
    'let meta = #{ name: "s", description: "d", when_to_use: "w", phases: [] };',
    "let jobs = [];",
    'jobs.push(#{ prompt: "stale", label: "stale" });',
    "jobs = [];",
    'myjobs.push(#{ prompt: "nope", label: "nope" });',
    '// jobs.push(#{ prompt: "ghost", label: "ghost" });',
    'jobs.push(#{ prompt: "real", label: "real" });',
    "let pair = parallel(jobs);",
    "complete(#{ pair: pair });",
    "",
  ].join("\n");
  const facts = extractGrokFacts(src);
  assert.deepEqual(
    facts.calls.map((c) => c.label),
    ["real"],
  );
});

test("grok facts: job-map fields are not read from the prompt string", () => {
  const src = [
    'let meta = #{ name: "s", description: "d", when_to_use: "w", phases: [] };',
    'let pair = parallel([#{ prompt: "set output_schema: Foo before running", output_schema: RESULT_SCHEMA, label: "real" }, #{ prompt: "hello label: ", label: "second" }]);',
    "complete(#{ pair: pair });",
    "",
  ].join("\n");
  const facts = extractGrokFacts(src);
  assert.equal(facts.calls[0].schema, "RESULT_SCHEMA");
  assert.equal(facts.calls[0].label, "real");
  assert.equal(facts.calls[1].label, "second");
});

test("muse body->claude: bare request objects are lowered", () => {
  const src = [
    'const first = await agent({ input: "Do it", agentType: "general-purpose", label: "first" });',
    'return { status: "ok", ref: first, text: "done" };',
    "",
  ].join("\n");
  const { code } = convertMuseToClaude(src, { inputName: "body.muse.js" });
  assert.match(code, /agent\("Do it", \{ agentType: "general-purpose", label: "first" \}\)/);
  assert.doesNotMatch(code, /agent\(\{ input:/);
});

test("muse body facts: choke-routed calls recover prompt and options", () => {
  const { code } = convert(
    'const r = await agent("Do it", { agentType: "bg-fix" });\nreturn r;\n',
    {
      inputName: "s.js",
    },
  );
  const facts = extractMuseFacts(code);
  assert.equal(facts.calls.length, 1);
  assert.equal(facts.calls[0].promptSrc, '"Do it"');
  assert.equal(facts.calls[0].agentType, "bg-fix");
});

test("grok->muse/claude: complete(result) variable resolves, no false no-complete gap", () => {
  const src = [
    'let meta = #{ name: "edge-complete-var", description: "complete(result) with plain variable", when_to_use: "Edge test only", phases: [#{ title: "Bootstrap" }] };',
    'let RESULT_SCHEMA = #{ "type": "object", "required": ["status"], "properties": #{ "status": #{ "type": "string" } } };',
    'phase("Bootstrap");',
    'let r1 = agent("Produce the final audit result", #{ label: "worker", capability_mode: "all", output_schema: RESULT_SCHEMA });',
    'let result = #{ worker: r1, status: "done" };',
    "complete(result);",
    "",
  ].join("\n");
  const facts = extractGrokFacts(src);
  assert.equal(facts.hasReturn, true);
  const muse = emitMuseFromFacts(facts, { inputName: "07-complete-var.rhai" });
  assert.match(muse.code, /"worker": r1/);
  assert.match(muse.code, /"status": "done"/);
  assert.doesNotMatch(muse.code, /TODO: map the Grok complete\(\) value here/);
  assert.ok(!muse.gaps.some((g) => g.kind === "return"));
  const claude = emitClaudeFromFacts(extractGrokFacts(src), {
    inputName: "07-complete-var.rhai",
  });
  assert.match(claude.code, /"worker": r1/);
  assert.match(claude.code, /"status": "done"/);
  assert.doesNotMatch(claude.code, /TODO: map the Grok complete\(\) value here/);
  assert.ok(!claude.gaps.some((g) => g.kind === "return"));
});

test("grok->muse/claude: parallel job lists become one fan-out with carried schema", () => {
  const src = [
    'let meta = #{ name: "edge-push-parallel", description: "Push-built parallel job list", when_to_use: "Edge test only", phases: [#{ title: "Bootstrap" }] };',
    'let RESULT_SCHEMA = #{ "type": "object", "required": ["status"], "properties": #{ "status": #{ "type": "string" } } };',
    'phase("Bootstrap");',
    "let jobs = [];",
    'jobs.push(#{ prompt: "Audit alpha module for defects", label: "alpha", capability_mode: "read-only", output_schema: RESULT_SCHEMA });',
    'jobs.push(#{ prompt: "Audit beta module for defects", label: "beta", capability_mode: "all", output_schema: RESULT_SCHEMA });',
    "let pair = parallel(jobs);",
    "complete(#{ pair: pair });",
    "",
  ].join("\n");
  const facts = extractGrokFacts(src);
  assert.equal(facts.parallelSites, 1);
  assert.equal(facts.calls.filter((c) => c.inParallel).length, 2);
  const claude = emitClaudeFromFacts(facts, { inputName: "01-push-parallel.rhai" });
  assert.match(claude.code, /const RESULT_SCHEMA = \{/);
  assert.match(
    claude.code,
    /const pair = await parallel\(\[\(\) => agent\("Audit alpha module for defects", \{ label: "alpha", schema: RESULT_SCHEMA \}\), \(\) => agent\("Audit beta module for defects", \{ label: "beta", schema: RESULT_SCHEMA \}\)\]\)/,
  );
  assert.doesNotMatch(claude.code, /const r1 = await agent/);
  assert.doesNotMatch(claude.code, /TODO: rebuild each parallel\(\) fan-out/);
  assert.doesNotMatch(claude.code, /TODO: map the Grok complete\(\) value here/);
  assert.ok(!claude.gaps.some((g) => g.kind === "parallel"));
  assert.ok(!claude.gaps.some((g) => g.kind === "schema"));
  const muse = emitMuseFromFacts(facts, { inputName: "01-push-parallel.rhai" });
  assert.match(muse.code, /const RESULT_SCHEMA = \{/);
  assert.match(muse.code, /const pair = await parallel\(\[\(\) => agent\(\{/);
  assert.match(muse.code, /input: "Audit alpha module for defects"/);
  assert.match(muse.code, /input: "Audit beta module for defects"/);
  assert.doesNotMatch(muse.code, /const r1 = await agent/);
  assert.ok(!muse.gaps.some((g) => g.kind === "parallel"));
});

test("grok->claude: meta synthesized, calls lowered, result returned", () => {
  const facts = extractGrokFacts(GROK_SRC);
  const { code, gaps } = emitClaudeFromFacts(facts, { inputName: "flow.rhai" });
  assert.match(code, /export const meta = \{/);
  assert.match(code, /name: "sweep",/);
  assert.match(code, /whenToUse: "Test only\.",/);
  assert.match(
    code,
    /const r1 = await agent\("First prompt", \{ label: "first", phase: "Bootstrap" \}\);/,
  );
  assert.match(code, /return \{ result: \{ "status": "done" \} \};/);
  assert.ok(gaps.some((g) => g.kind === "capability"));
  assert.ok(!gaps.some((g) => g.kind === "return"));
});

test("claude->muse report carries the routing fields", () => {
  const { report } = convert('export const meta = { name: "x" };\nreturn 1;\n', {
    inputName: "f.js",
  });
  assert.equal(report.metaName, "x");
  assert.ok(Array.isArray(report.gaps));
});

test("grok emitter wrapper keeps its legacy shape", () => {
  const { code, facts, gaps } = emitGrok(
    'export const meta = { name: "x" };\nconst r = await agent("hi");\nreturn r;\n',
    { inputName: "f.js" },
  );
  assert.match(code, /Claude Workflow f\.js/);
  assert.equal(facts.calls.length, 1);
  assert.ok(Array.isArray(gaps));
});

test("provenance: reverse and facts-based outputs carry the wfport stamp", () => {
  const v = VERSION.replaceAll(".", "\\.");
  const toClaude = convertMuseToClaude(MUSE_SRC, { inputName: "muse.workflow.js" });
  assert.match(toClaude.code, new RegExp(`// wfport:converted-by wfport@${v} from=muse to=claude`));
  const grokFacts = extractGrokFacts(GROK_SRC);
  const toMuse = emitMuseFromFacts(grokFacts, { inputName: "sweep.rhai" });
  assert.match(toMuse.code, new RegExp(`// wfport:converted-by wfport@${v} from=grok to=muse`));
  const toClaude2 = emitClaudeFromFacts(grokFacts, { inputName: "sweep.rhai" });
  assert.match(
    toClaude2.code,
    new RegExp(`// wfport:converted-by wfport@${v} from=grok to=claude`),
  );
  const museFacts = extractMuseFacts(
    'const r = await agent({ input: "hi", label: "x" });\nreturn { status: "ok", ref: r, text: "done" };\n',
  );
  const toGrok = emitGrokFromFacts(museFacts, {
    inputName: "m.muse.js",
    sourceName: "Muse Workflow",
  });
  assert.match(toGrok.code, new RegExp(`// wfport:converted-by wfport@${v} from=muse to=grok`));
});
