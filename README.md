# workflow-port

[![CI](https://github.com/bathyal-tech/workflow-port/actions/workflows/ci.yml/badge.svg)](https://github.com/bathyal-tech/workflow-port/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/bathyal-tech/workflow-port)](https://github.com/bathyal-tech/workflow-port/releases)
[![License: MIT](https://img.shields.io/github/license/bathyal-tech/workflow-port)](LICENSE)
[![skills.sh](https://skills.sh/b/bathyal-tech/workflow-port)](https://skills.sh/bathyal-tech/workflow-port)

Convert [Claude Workflow](https://docs.claude.com) scripts
(`.claude/workflows/*.js`) to
[Muse Workflow](https://muse.ai) scripts or
[Grok Build](https://github.com/xai-org/grok-build) (`.grok/workflows/*.rhai`)
scripts. Zero runtime dependencies; runs on [Bun](https://bun.sh).

It does **codemod + gap report**, not a silent semantic port: everything
mechanical is rewritten, and everything that needs a human decision is listed
in a JSON report.

## Quick look

Input — a Claude workflow:

```js
export const meta = { name: "review", description: "Review a diff" };
const FINDINGS = { type: "object", properties: { risks: { type: "array" } } };
const findings = await parallel([
  () => agent("List correctness risks in this diff", { label: "correctness", schema: FINDINGS }),
  () => agent("List test gaps in this diff", { label: "tests", agentType: "readonly-reviewer" }),
]);
return { findings };
```

Convert it:

```bash
wfport review.js --to muse --out review.muse.js --report report.json   # exit 2: gaps to review
```

Output (Muse dialect; the converter-injected dispatch shim is elided):

```js
const meta /* Muse: name/description move to the Workflow launch */ = {
  name: "review",
  description: "Review a diff",
};
const findings = await parallel([
  () =>
    agent(
      museDispatchArgs("List correctness risks in this diff", {
        label: "correctness",
        schema: FINDINGS,
      }),
    ).then(museResult),
  () =>
    agent(
      museDispatchArgs("List test gaps in this diff", {
        label: "tests",
        agentType: "readonly-reviewer",
      }),
    ).then(museResult),
]);
return { status: museClassifyStatus([findings]), findings };
```

And the gap report says exactly what a human still owes:

```json
[
  {
    "kind": "agentType",
    "line": 5,
    "detail": "readonly-reviewer — mapped to general-purpose via museDispatchArgs; refine the role prompt by inlining .claude/agents/readonly-reviewer.md"
  },
  {
    "kind": "return",
    "line": 7,
    "detail": "terminal return gained status: museClassifyStatus([...returned values]) — needs-fix only when a returned outcome reports needs-fix/abort/error/failed (legitimate null optional outcomes are ignored); confirm that classification matches the run's real outcomes"
  }
]
```

Six directions are supported (claude ↔ muse ↔ grok); `wfport verify` checks
any workflow file against its dialect's rules without converting.

## Install

Download the single binary for your platform from
[GitHub Releases](https://github.com/bathyal-tech/workflow-port/releases) —
no runtime to install:

```bash
# example: linux x64 — download under the asset name so the checksum matches,
# verify, then rename to wfport
curl -LO https://github.com/bathyal-tech/workflow-port/releases/latest/download/wfport-linux-x64
curl -LO https://github.com/bathyal-tech/workflow-port/releases/latest/download/checksums.sha256
grep wfport-linux-x64 checksums.sha256 | sha256sum -c -   # macOS: shasum -a 256 -c -
gh attestation verify ./wfport-linux-x64 --repo bathyal-tech/workflow-port   # optional provenance check
mv wfport-linux-x64 wfport
chmod +x wfport
./wfport --help
```

Release binaries are not yet code-signed, so first run needs one extra step:
macOS — `xattr -d com.apple.quarantine ./wfport` (or right-click → Open);
Windows — SmartScreen → **More info** → **Run anyway**.

Or run from source with Bun, from a checkout of this repo:

```bash
git clone https://github.com/bathyal-tech/workflow-port.git
cd workflow-port
bun install
bun bin/cli.mjs path/to/workflow.js --out workflow.muse.js --report report.json
```

## Self-update

Release binaries check GitHub Releases on every run, like the Codex CLI.
When a newer version exists, interactive runs ask: **Update now**,
**Skip**, or **Skip until next version** (remembered in
`~/.config/wfport/update-state.json`). Updating replaces the binary and
exits — rerun your command afterwards. Non-interactive runs print a
one-line notice and continue. Skip the check with `--no-update-check` or
`WFPORT_NO_UPDATE_CHECK=1`. Runs from source (`bun bin/cli.mjs`) never
check: there is no installed binary to replace.

## Agent skill

An agent skill for `wfport` ships in this repo at
`.agents/skills/wfport/SKILL.md`. It tells coding agents to run the CLI
(download the binary, check `--help`, convert, read the gap report)
instead of reimplementing the conversion by hand. Install it with the
[`skills`](https://www.skills.sh/) CLI:

```bash
npx skills add bathyal-tech/workflow-port
```

## Usage

```bash
wfport path/to/workflow.js --out workflow.muse.js --report report.json
wfport path/to/workflow.js --to grok --out workflow.rhai --report report.json
wfport .grok/workflows/flow.rhai -o muse --out flow.muse.js
# without --out the converted source goes to stdout, the report to stderr
```

Exit 0 means a clean mechanical conversion; exit 1 is a usage or config
error; exit 2 means gaps need review.

## Verify

Validate any workflow file — an input before conversion or an output after
it — without converting:

```bash
wfport verify .claude/workflows/plan.js                  # human-readable report
wfport verify .muse/workflows/plan.js --format agent     # compact, for agents
wfport verify .grok/workflows/plan.rhai --format json    # raw result object
wfport verify flow.js --strict                            # warnings fail too
```

The dialect is inferred the same way as conversion (`-i` pins it).
`--format agent` prints one `ERROR`/`WARN` line per issue plus a `RESULT`
summary line — concise messages, no prose. The default human format adds
the offending source line, a hint for each issue, and next steps. `--strict`
exits 2 on warnings as well as errors. Exit 0 means valid (or
warnings-only without `--strict`); exit 2 means validation errors.

Provenance: no dialect records which host version created a workflow file
(meta carries only name/description/whenToUse/phases, and Muse has no meta
at all), so wfport stamps its own outputs —
`// wfport:converted-by wfport@<version> from=claude to=muse` — and `verify`
reads the stamp back (the `RESULT` line gains `converted_by=…`). If the
stamp is older than the running wfport you get a `W_STAMP_OLDER` warning
(re-convert to pick up converter fixes); if it is newer, `W_STAMP_NEWER`
(upgrade wfport before trusting the file). Hand-authored files have no
stamp and report no provenance.

Checks per dialect include: the right meta block (`export const meta` for
Claude, `let meta = #{...}` for Grok; Muse takes name/description at
launch), the correct call shapes (`agent(prompt, opts)` + thunk fan-out for
Claude, request objects for Muse, `#{...}` option maps + `complete()` for
Grok), Muse-only restrictions (no `export`/`host.*`, built-in `agentType`s,
the inline-schema subset), no JS syntax in Rhai, and shared rules (no
imports, no `Date.now`/`Math.random`, top-level return, sane fan-out).
Converter outputs verify clean: converter fingerprints (choke-routed
dispatches, carried meta, prebuilt job lists, thunk fan-out) are recognized
and reported as warnings at most.

## Sources and targets

The input can be any workflow dialect. `-i` / `--input` / `--from`
(`claude|muse|grok`) pins the source; when omitted it is inferred from the
input path (`.claude`, `.grok`, `muse`, or `.rhai` segments), then from the
file content, and defaults to `claude`.

`-o` / `--output` / `--to` (`claude|muse|grok`) pins the target. It defaults
to `muse` for `claude` inputs and is required otherwise — a non-Claude input
with no `-o` flag is an error, since there is no safe default to convert to.

| From   | To     | Fidelity                                                        |
| ------ | ------ | --------------------------------------------------------------- |
| claude | muse   | Full codemod; control flow survives                             |
| claude | grok   | Skeleton + gaps (prompts, parallel, control flow need review)   |
| muse   | claude | Full codemod; control flow survives                             |
| muse   | grok   | Skeleton + gaps, same as claude → grok                          |
| grok   | muse   | Skeleton + gaps (capability, schemas, control flow need review) |
| grok   | claude | Skeleton + gaps, same as grok → muse                            |

## Limitations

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
eval on all three hosts — see [docs/roundtrip-harness.md](docs/roundtrip-harness.md).

Passing `-o` a file path (the pre-0.2 spelling, e.g. `-o out.js`) still
writes that file but prints a deprecation warning — use `--out` for the
output file and `-o` for the target dialect.

## Mapping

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

## What the report flags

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

One special case: a Claude workflow that orders a third-party review by
posting a mention through the GitHub MCP tools (for example asking Codex to
review a PR via `mcp__github__add_issue_comment`). Muse children have no
such MCP path, and who a comment posts _as_ depends on which route sends it,
so wfport will not guess. With no directive it emits a `codex-mcp` gap naming
both routes; a comment in the Claude source —
`// wfport:codex-route script-only` (post via a local `scripts/codex-review.ts`
script, as the account `gh` is authenticated as) or
`// wfport:codex-route mcp-first` (keep the MCP-first prompt text) — declares
the choice, and on `script-only` wfport applies the rewrite itself.

## Design note: one canonical language?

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

## Converted agents

`muse --agents <JSON>` exists but its schema isn't in the exported wire schema
(`muse schema generate-ts`), so converted agents ship as inlined prompts on
`general-purpose` calls — not as launch overlays — until that schema is
published.

## Development

```bash
bun install   # install dependencies
bun test      # run the test suite (fixture in test/fixtures/)
bun run verify  # format check + lint + typecheck + tests
bun run build   # compile the single-file binary to dist/wfport
bun run build:all  # cross-compile release binaries for all targets
```

Verification is set up with:

- [tsgo](https://github.com/microsoft/typescript-go) (`@typescript/native-preview`)
  for typechecking JSDoc-annotated JavaScript (`bun run typecheck`)
- [oxfmt](https://oxc.rs/docs/guide/usage/formatter) for formatting
  (`bun run format`, `bun run format:check`)
- [oxlint](https://oxc.rs/docs/guide/usage/linter) for linting (`bun run lint`)
- [Husky](https://typicode.github.io/husky/) +
  [lint-staged](https://github.com/lint-staged/lint-staged) for the pre-commit
  hook, and [commitlint](https://commitlint.js.org/) with the
  [conventional commits](https://www.conventionalcommits.org/) preset for
  commit-message linting

## Prior art and references

- [jscodeshift](https://github.com/facebook/jscodeshift) — the classic JS
  codemod toolkit; this tool's Muse emitter follows the same rewrite-plus-review
  philosophy on a narrower domain
- [Bun single-file executables](https://bun.sh/docs/bundler/executables) —
  how the release binaries are built
- [TypeScript-Go (tsgo)](https://github.com/microsoft/typescript-go) — the
  native typechecker behind `bun run typecheck`
- [Oxc](https://oxc.rs/) — the toolchain behind oxlint and oxfmt
- [Claude Code docs](https://docs.claude.com) and
  [grok-build](https://github.com/xai-org/grok-build) — the source and target
  workflow dialects

## Built with Muse

This package — the Bun migration, the verification setup (Husky,
commitlint, lint-staged, tsgo, oxlint, oxfmt), the release automation, and
this documentation — was built entirely with
[Muse Code](https://muse.ai), an agentic coding assistant, working from a
short brief. Every change went through the same gates a human contributor
hits: `bun run verify` (format, lint, typecheck, tests), conventional-commit
message linting, and pre-commit hooks. The converter logic itself is
intentionally conservative: it rewrites what is mechanical and reports what
needs a person, and the assistant that built it worked the same way.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). PRs run the full gate on Linux and
macOS plus binary smoke tests; releases go through the `release` workflow
(run it from Actions with the next version — never push tags by hand).
Security issues:
[SECURITY.md](SECURITY.md). Participation follows the
[Code of Conduct](CODE_OF_CONDUCT.md).

## Contributors

<!-- Avatars are pre-cropped circles (transparent corners): GitHub strips
     inline style from README HTML, so border-radius cannot round them.
     Regenerate from https://github.com/<user>.png?size=400 with a circular
     alpha mask at 200x200 and drop the PNG in docs/assets/contributors/. -->

<a href="https://github.com/wynx1123" title="wynx1123 — first outside contributor: per-host eval artifacts (#41), grok→muse agent_type mapping (#42), muse→grok structure preservation (#44)"><img src="docs/assets/contributors/wynx1123.png" width="50" height="50" alt="wynx1123" /></a>

## License

[MIT](LICENSE) — copyright held by bathyal-tech contributors.

## Trademarks

workflow-port is an independent project, not affiliated with or endorsed by
Anthropic, Meta, or xAI. Claude, Muse, and Grok are trademarks of
their respective owners, used here only to name the workflow dialects the
tool converts between.
