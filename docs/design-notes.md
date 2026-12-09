# Design notes

## One canonical language?

Grok has a third workflow dialect, so should there be one canonical definition
with the rest derived — or a new agnostic language? This tool's bet:
**canonize the strictest existing dialect (Muse's `agent` request-object
form) and derive the others from it**, rather than inventing a fourth language.
Muse's form is the most constrained (inline-schema subset, child caps,
`result.ref` handoffs), so anything expressible there lowers cleanly to
Claude's looser form; the reverse needs exactly the gap report this tool emits.
A new agnostic DSL would also need to pick a side on semantics that genuinely
differ (parallel-null-on-throw, resume replay, schema strictness) — that's a
runtime project, not a converter. If a canonical IR emerges, it should be
Muse's script-body shape, with emitters, not a fresh syntax.

## Why codemod + gap report, not a silent port

The dialects differ in semantics, not just syntax: fan-out error behaviour,
schema strictness, capability restrictions, and result handoffs do not map
one-to-one. Rewriting what is mechanical and listing the rest keeps every
loss explicit and reviewable — the converted file plus its gap report is
the deliverable, never the file alone.
