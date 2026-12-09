# Limitations

The JS-to-JS legs (claude ↔ muse) are full codemods. Every leg touching Grok
is a **skeleton**: agent calls, meta, and schemas are lowered, but JS control
flow, dynamically built fan-outs, and interpolated prompts have no mechanical
Rhai equivalent — they arrive as gaps to translate by hand, and the raw output
of a Grok leg may need those gaps closed before `wfport verify` passes.
Muse→Grok synthesises reviewable meta from the source filename and carries
static `parallel()` request lists and schema constants
([#34](https://github.com/bathyal-tech/workflow-port/issues/34)). Dynamic request
entries and unsupported conditional branches remain explicit gaps; in
particular, calls in an uncarried one-sided `if` may run unconditionally
until repaired. Grok→Muse maps custom `agent_type` values to
`general-purpose` with a role prompt and an explicit gap
([#35](https://github.com/bathyal-tech/workflow-port/issues/35)); read-only
capability restrictions remain prompt-only. The design intent
is that wfport never silently loses semantics: what it cannot port, it lists
in the gap report (exit 2). Fidelity is exercised end-to-end by an LLM-judged
eval on all three hosts — see [roundtrip-harness.md](roundtrip-harness.md).
