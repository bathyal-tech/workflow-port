# Mapping

Every source is first normalized to canonical facts — the Muse `agent`
request shape (`input`, `label`, `phase`, `schema`, `model`, original
`agentType`). All emitters derive from those facts, except the JS-to-JS
ports (claude ↔ muse), which rewrite the source text directly so control
flow survives untouched.

| Canonical        | Muse Workflow (V1 body)                                  | Grok Build (Rhai)                                                            |
| ---------------- | -------------------------------------------------------- | ---------------------------------------------------------------------------- |
| run shape        | top-level await, bare globals, no export                 | Rhai script, meta first                                                      |
| meta             | `const meta` (name moves to launch)                      | `let meta = #{ name, description, when_to_use, phases: [#{ title }] }`       |
| one agent        | `agent(museDispatchArgs(prompt, opts)).then(museResult)` | `agent(prompt, #{ label, capability_mode, output_schema, phase })`           |
| fan-out          | `parallel([requests])`                                   | `parallel([#{ prompt, label, ... }])` (job list)                             |
| phase / log      | `phase` / `log`                                          | `phase` / `log`                                                              |
| custom agentType | `general-purpose` + report                               | `capability_mode` (`read-only` for reviewer-like types, else `all`) + report |
| schema           | inline subset checked                                    | `output_schema` (re-quote as `#{ "type": ... }`) + report                    |
| finish           | `return { status, ref, text }`                           | `complete(#{ ... })`                                                         |

Muse output targets the V1 script-body shape the runner wraps as a function
body: top-level `await`, bare `agent` / `parallel` / `phase` / `log` /
`pipeline` / `args` / `budget` globals, no `export`, no `host` object. (An
earlier release emitted the legacy `export default async function
workflow(host)` wrapper with `host.*` calls; the runner's preflight rejects
that shape, so it is no longer emitted — but it is still accepted on input,
alongside the V1 body shape.)

The Grok emitter emits a skeleton: meta and every agent call are lowered, but
JS control flow, interpolated prompts, and dynamically built parallel job
lists are flagged for hand translation — Rhai has no mechanical JS equivalent,
and Grok-only primitives (`await_user`, `pause`, `budget()`) have no source
counterpart to derive from.

## Converted agents

`muse --agents <JSON>` exists but its schema isn't in the exported wire schema
(`muse schema generate-ts`), so converted agents ship as inlined prompts on
`general-purpose` calls — not as launch overlays — until that schema is
published.
