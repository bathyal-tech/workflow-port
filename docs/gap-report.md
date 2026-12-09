# What the gap report flags

A conversion exits 2 when the gap report is non-empty: everything mechanical
was rewritten, and each entry names a decision a human still owes. Common
entries:

Custom `agentType`s (Muse only knows `general-purpose` / `workflow-subagent` —
inline the `.claude/agents/<name>.md` prompt by hand); schema keys Muse inline
schemas reject (`description`, `title`, `notes`, and constraint keys such as
`minimum`, `anyOf`, `$ref`, …) are stripped from schema consts and reported —
and recorded in a `wfport:preserve` comment block, so converting the Muse
file back to Claude restores them instead of losing them for good;
schemas over 4 KiB; dynamic
option objects; `Date.now` / `Math.random`; fan-out beyond ~15 children; missing
terminal `return { status, ref, text }`. The `--agents-dir` option (default:
sibling `../agents`) checks whether each custom type's agent file exists.

## Special case: third-party review via GitHub MCP

A Claude workflow that orders a third-party review by
posting a mention through the GitHub MCP tools (for example asking Codex to
review a PR via `mcp__github__add_issue_comment`). Muse children have no
such MCP path, and who a comment posts _as_ depends on which route sends it,
so wfport will not guess. With no directive it emits a `codex-mcp` gap naming
both routes; a comment in the Claude source —
`// wfport:codex-route script-only` (post via a local `scripts/codex-review.ts`
script, as the account `gh` is authenticated as) or
`// wfport:codex-route mcp-first` (keep the MCP-first prompt text) — declares
the choice, and on `script-only` wfport applies the rewrite itself.
