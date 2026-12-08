# Synthetic edge-case conversion sweep

> Public hardening log: twelve edge cases found by converting synthetic
> adversarial workflows, each fixed with a regression test in `test/`. The
> synthetic datasets and repro outputs were generated under `/tmp/wfport-edge/`
> and are not committed; the regression tests are the durable record.

Datasets and repro outputs live under `/tmp/wfport-edge/` (`schemas/`, `control/`,
`meta/`, `grok/`, `out/`, `reports/`, `repro/`). Each issue below cites the
minimal repro that demonstrates it. Repro artefacts quoted here are in
`/tmp/wfport-edge/repro/` unless noted otherwise.

## Critical / silent

- [x] ### E1 — Enum/string corruption by schema stripping inside string literals
  - **Severity:** critical (silent data corruption)
  - **Repro:** `/tmp/wfport-edge/schemas/06-enum-literal-description.js`
    → `repro/06.muse.js`, `repro/06.json`
  - **Observed behaviour:** the input enum value `"a, description: 'x'"` becomes
    `"a, "` in the converted output (`repro/06.muse.js`:
    `enum: ["a, ", "plain"]`), and `"one, description: 'y'"` becomes `"one, "`.
    The schema-key stripper matches `description` text inside string literals.
  - **Expected behaviour:** stripping only removes real schema keys; string
    literal contents (including enum values) are byte-identical after conversion.
    The genuine `description: "real description here"` key is still stripped and
    recorded in the `wfport:preserve` block (as `repro/06.json` shows).
  - **Affected source area:** `src/muse.mjs` (inline-schema key stripping /
    `museSchema` rebuild) and the equivalent static stripper in `src/claude.mjs`.
  - **Acceptance criteria:** failing-first regression test converting
    `schemas/06-enum-literal-description.js` asserting enum values round-trip
    unchanged; fix; focused schema tests green.

- [x] ### E5 — Claude → Grok multiline return truncated to `complete({);`
  - **Severity:** critical (silent; converter exits 0 with no gaps)
  - **Repro:** `/tmp/wfport-edge/control/c1-multiline-return.js`
    → `repro/c1.rhai`, `repro/c1.json`
  - **Observed behaviour:** the multiline top-level return object
    (`return { status: "ok", summary: ..., first, second, count: 2 }`) is emitted
    as the syntactically broken `complete({);`. `repro/c1.json` reports zero gaps
    and a clean exit, so the breakage is silent. The single-line control
    (`control/c1b-singleline-return.js` → `control/c1b-out.rhai`) converts
    correctly, isolating the bug to multiline returns. Related symptom: Grok
    output references pre-rename variable names — e.g.
    `out/c3.grok.rhai` emits `complete(#{"r": r, "s": s})` while the converted
    bindings are `r1`/`r2` (source `const r` / `const s` renamed at the agent
    call sites but not in the `complete()` map).
  - **Expected behaviour:** multiline returns convert to a complete, balanced
    `complete(#{...})` map referencing the renamed bindings; any unconvertible
    return produces a gap instead of exiting 0 with broken output.
  - **Affected source area:** `src/grok.mjs` (Claude → Grok return lowering and
    binding rename propagation into `complete()`).
  - **Acceptance criteria:** failing-first regression test on
    `control/c1-multiline-return.js` asserting balanced `complete(#{...})`
    containing the renamed bindings; fix; focused Grok-target tests green.

## High

- [x] ### E2 — Keyword-named fields falsely flagged `E_SCHEMA`
  - **Severity:** high (false verify failure blocks conversion)
  - **Repro:** `/tmp/wfport-edge/schemas/02-keyword-named-fields.js`
    → `schemas/02-keyword-named-fields.report.json`
  - **Observed behaviour:** `verify` / `analyzeSchemas` reports
    `uses "format"`, `uses "pattern"`, `uses "minimum"` — not allowed in Muse
    inline schemas — but `pattern`, `format`, `minimum` here are _field names_
    under `properties:`, not schema keys. The field subschemas
    (`{ type: "string" }`, `{ type: "number" }`) are clean.
  - **Expected behaviour:** keys directly under `properties:` are treated as data
    (field names) and never matched against the banned-key list; only real
    subschema keys are checked. (The runtime `museSchema` already recurses this
    way — see the helper comment in `repro/06.muse.js`.)
  - **Affected source area:** `src/verify.mjs` (`analyzeSchemas` / schema walker).
  - **Acceptance criteria:** failing-first regression test verifying
    `schemas/02-keyword-named-fields.js` reports zero schema issues; fix;
    focused verify tests green.

- [x] ### E3 — `notes` field in `properties:` deleted while `required` lists it
  - **Severity:** high (verify-failing output)
  - **Repro:** `/tmp/wfport-edge/schemas/04-notes-required.js`
    → `repro/04.muse.js`, `repro/04.json`
  - **Observed behaviour:** the converter strips the _field_ `notes` from
    `properties:` (confusing the field name with the banned free-form-text key),
    leaving `required: ["notes", "status"]` pointing at a missing property.
    `repro/04.json` records `preserved: []` — no preserve block — and
    `repro/04.muse.js` emits `properties: { status: ... }` only.
  - **Expected behaviour:** field names under `properties:` are data and are kept;
    only genuine schema-level `notes` keys are stripped, and any stripped key is
    recorded in the `wfport:preserve` block.
  - **Affected source area:** `src/muse.mjs` / `src/claude.mjs` (static schema
    stripping — must recurse into `properties:` values, not filter their names).
  - **Acceptance criteria:** failing-first regression test converting
    `schemas/04-notes-required.js` asserting `properties.notes` survives and
    `required` stays satisfiable; fix; focused schema tests green.

- [x] ### E4 — Inline `agent()` schemas unstripped and 4 KiB-unchecked
  - **Severity:** high (converter emits verify-failing output)
  - **Repro:** `/tmp/wfport-edge/schemas/01-inline-desc-minimum.js`,
    `/tmp/wfport-edge/schemas/05-large-inline.js`
    → `schemas/05-large-inline.report.json`
  - **Observed behaviour:** schemas inlined in the `agent()` options object
    (e.g. `score: { type: "integer", description: ..., minimum: 0 }` in `01`,
    the >4 KiB 80-field schema in `05`) pass through the converter untouched:
    `schemas: []` in the `05` report, no stripping, no size check, no preserve
    block — while identical named-const schemas are stripped. Converting `05`
    therefore emits output `verify` rejects.
  - **Expected behaviour:** inline `agent()` schemas get the same treatment as
    named schemas: key stripping with preserve block, plus the 4 KiB size check
    with a gap when exceeded.
  - **Affected source area:** `src/muse.mjs` / `src/convert.mjs` (schema
    collection — must also visit inline `schema:` objects at `agent()` call
    sites).
  - **Acceptance criteria:** failing-first regression tests on `01` (inline
    `description`/`minimum` stripped + preserved) and `05` (oversize gap
    reported); fix; focused schema tests green.

- [x] ### E6 — Meta rewrite corrupts whitespace variants, steals unrelated `name`
  - **Severity:** high (corrupt output; wrong workflow identity)
  - **Repro:** `/tmp/wfport-edge/meta/c1-meta-whitespace.js` → `repro/meta1.muse.js`;
    `/tmp/wfport-edge/meta/c2-meta-no-name.js` → `repro/meta2.muse.js`
  - **Observed behaviour:** (a) fixed-length slice rewriting of the `meta` block
    corrupts non-canonical whitespace: `repro/meta1.muse.js` emits
    `const meta /* ... */ta  =  {` — the slice assumes `export const meta =`
    has one exact length. The newline variant (`meta/c1b-meta-newlines.js`)
    has the same exposure. (b) Unbounded `name:` search steals an unrelated
    name: `c2` has no `meta.name`, but `const opts = { name:
    "unrelated-thing", ... }` exists, so the converter reports
    `metaName: "unrelated-thing"` (`repro/meta2.json`) and rewrites the wrong
    binding (`{ name: "something", ... }` also present at the second call site).
  - **Expected behaviour:** meta rewriting parses (or pattern-matches with
    whitespace tolerance) only the exported `meta` object; `metaName` is
    `null`/missing when `meta` has no `name`, never lifted from an unrelated
    object literal.
  - **Affected source area:** `src/claude.mjs` / `src/muse.mjs` (meta extraction
    and Muse `metaName` rewrite).
  - **Acceptance criteria:** failing-first regression tests on both repros
    (whitespace variants byte-clean; `c2` metaName absent); fix; focused
    meta tests green.

## Medium

- [x] ### E7 — Helper-function returns satisfy top-level return checks
  - **Severity:** medium (missing gap on unterminated workflow)
  - **Repro:** `/tmp/wfport-edge/control/c2-helper-only-return.js`
    → `repro/c2.muse.js`, `repro/c2.json`
  - **Observed behaviour:** the only `return` statements sit inside
    `function pickBest` (a helper); the workflow body itself ends with
    `log("gathered")` and no top-level return. `repro/c2.json` reports zero
    gaps and the output has no terminal `return { status, ... }`.
  - **Expected behaviour:** return detection only counts top-level workflow
    returns; a body with no top-level return emits a `return`-kind gap (or
    synthesizes the terminal return) instead of passing silently.
  - **Affected source area:** `src/convert.mjs` / `src/verify.mjs` (terminal
    return detection — must ignore function-scoped returns).
  - **Acceptance criteria:** failing-first regression test on `c2` asserting a
    `return` gap (or synthesized terminal status return); fix; focused
    control-flow tests green.

- [x] ### E8 — Grok `complete(result)` variable falsely reported missing
  - **Severity:** medium (false gap + dropped value)
  - **Repro:** `/tmp/wfport-edge/grok/07-complete-var.rhai`
    → `repro/g7.muse.js`, `repro/g7.json`
  - **Observed behaviour:** `let result = #{ worker: r1, status: "done" };
    complete(result);` converts to `// TODO: map the Grok complete() value
    here. return { status: "converted", ref: r1, text: "converted" };` — the
    `result` variable is dropped and a spurious `no complete()` gap is reported
    (`repro/g7.json`), even though `complete(result)` is present. (The Grok →
    Claude leg shows the same family: `out/07-complete-var.claude.out` emits
    `return { result: r1 }` with a `no complete()` gap in
    `reports/07-complete-var.claude.json`.)
  - **Expected behaviour:** `complete(<identifier>)` resolves the variable and
    carries its value/shape into the target return; no `return`-kind gap when a
    `complete()` call exists.
  - **Affected source area:** `src/grok.mjs` (Grok `complete()` lowering —
    resolve identifier argument to its bound map).
  - **Acceptance criteria:** failing-first regression test on `07` asserting the
    converted return carries `result`'s fields with no `return` gap; fix;
    focused Grok-source tests green.

- [x] ### E9 — `effort:` / `isolation:` silently dropped Claude → Grok
  - **Severity:** medium (silent option loss)
  - **Repro:** `/tmp/wfport-edge/meta/c3-effort-isolation.js`
    → `out/c3.grok.rhai`, `out/c3-effort-isolation.muse.js`
    (control report `control/c3-report-grok.json` for the parallel analogue)
  - **Observed behaviour:** `effort: "high", isolation: "worktree"` (and the
    `low`/`remote` leg) vanish in the Grok output — `out/c3.grok.rhai` emits
    plain `#{ label: "one", capability_mode: "all" }` with no gap noting the
    loss. (The Muse leg preserves them via `museDispatchArgs`, so the drop is
    Grok-target-specific.)
  - **Expected behaviour:** unsupported-per-target options are either mapped to
    the closest Grok equivalent or reported as explicit gaps; never silently
    dropped.
  - **Affected source area:** `src/grok.mjs` (Claude → Grok option mapping).
  - **Acceptance criteria:** failing-first regression test on `c3` asserting a
    gap per dropped option (or a documented mapping); fix; focused
    option-mapping tests green.

- [x] ### E10 — Claude → Grok `if`/`else` flattened, `let picked = ();` emitted
  - **Severity:** medium (broken Rhai output)
  - **Repro:** `/tmp/wfport-edge/control/c5-nested-control.js`
    → `control/c5-out.rhai`
  - **Observed behaviour:** the `if (mode === "fast") { ... } else { ... }`
    branch is flattened: both leg agents are emitted unconditionally as `r1`
    and `r2`, the declaration `let picked = null` becomes the invalid
    `let picked = ();`, and the final `complete(...)` references `picked`,
    which is never assigned. (The report, `control/c5-report.json`, only flags
    a generic `ternary carried as if/else` gap at line 1 — mismatched with the
    actual `if`/`else` source.)
  - **Expected behaviour:** branch structure is carried into Rhai (or a precise
    control-flow gap names the untranslatable construct); emitted Rhai parses
    and references only assigned bindings.
  - **Affected source area:** `src/grok.mjs` (Claude → Grok control-flow
    lowering: branching and `null` initializer emission).
  - **Acceptance criteria:** failing-first regression test on `c5` asserting no
    `= ();` in output and branch-conditioned agent calls (or an exact gap);
    fix; focused control-flow tests green.

- [x] ### E11 — Grok/Muse → Claude parallel job lists flattened to sequential calls
  - **Severity:** medium (parallelism lost; undefined schema reference)
  - **Repro:** `/tmp/wfport-edge/grok/01-push-parallel.rhai`
    → `out/01-push-parallel.claude.out`, `reports/01-push-parallel.claude.json`
    (inline variant `grok/02-inline-parallel.rhai`; prebuilt-array control
    `control/c6-parallel-prebuilt.js`)
  - **Observed behaviour:** `parallel(jobs)` / `parallel([...])` fan-outs become
    sequential `const r1 = await agent(...); const r2 = await agent(...);` with
    only a TODO comment (`rebuild each parallel() fan-out as
    parallel([() => agent(...)])`) and the final return carries just the last
    leg (`return { result: r2 }`). The output references `RESULT_SCHEMA`, which
    the report itself admits `was not carried — define it in the Claude script`,
    so the emitted file is not runnable as-is.
  - **Expected behaviour:** parallel fan-outs convert to the target's parallel
    form (`parallel([() => agent(...)])` for Claude) carrying all legs into the
    result; referenced schemas are carried or the gap blocks clean exit.
  - **Affected source area:** `src/claude.mjs` (Grok/Muse → Claude parallel
    lowering) and `src/convert.mjs` (schema const carry-over).
  - **Acceptance criteria:** failing-first regression test on `01` asserting a
    `parallel([...])` fan-out with both legs and a defined/carried schema; fix;
    focused parallel tests green.

## Low

- [x] ### E12 — Spurious control-flow gap on linear Grok scripts + duplicated schema name
  - **Severity:** low (noise; misleading gap text)
  - **Repro:** `/tmp/wfport-edge/grok/07-complete-var.rhai`
    → `reports/07-complete-var.muse.json` (= `repro/g7.json`),
    `reports/07-complete-var.claude.json`
  - **Observed behaviour:** a fully linear script (two agent calls, no
    branching/loops) still gets `Rhai control flow was not translated — rewrite
    branching/loops by hand`. The schema gap text repeats the schema name
    (`RESULT_SCHEMA: ... RESULT_SCHEMA: ...` style duplication across the
    `output_schema`/`schema` gap details).
  - **Expected behaviour:** no control-flow gap when the source contains no
    branching/loop constructs; gap text names each schema once.
  - **Affected source area:** `src/verify.mjs` (gap emission — gate
    control-flow gaps on actual constructs) and `src/grok.mjs` (gap wording).
  - **Acceptance criteria:** failing-first regression test on `07` asserting zero
    `control-flow` gaps and single-mention schema gap text; fix; focused
    report-text tests green.

## Confirmed-correct (do not regress)

These sweep cases already convert correctly; keep them green:

- Nested `anyOf`/`oneOf` and `$ref` / `additionalProperties` stripping with a
  complete preserve block (`schemas/03-nested-anyof-one.js`,
  `schemas/07-ref-additional.js`).
- Dynamic `parallel(items.map(...))` and prebuilt `parallel(jobs)` Claude →
  Muse, preserving fan-out shape (`control/c3-dynamic-parallel.js` →
  `control/c3-out.muse.js`; `control/c6-parallel-prebuilt.js`).
- `pipeline()` (`control/c4-pipeline.js`), dynamic `agentType`
  (`meta/c5-dynamic-agenttype.js`), bare `agent(prompt)` (`meta/c6a-no-options.js`),
  template prompts (`meta/c6b-template-prompt.js`), JSON-string `args`
  (`meta/c7-args-json.js`).
- Commented-out Grok ghost jobs ignored, prompt-embedded `label:` /
  `output_schema:` text not treated as fields, and the `myjobs` lookalike
  producing no phantoms (`grok/03-commented-parallel.rhai`,
  `grok/04-prompt-field-injection.rhai`, `grok/06-myjobs-lookalike.rhai`).
