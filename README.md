# workflow-port

[![CI](https://github.com/bathyal-tech/workflow-port/actions/workflows/ci.yml/badge.svg)](https://github.com/bathyal-tech/workflow-port/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/bathyal-tech/workflow-port)](https://github.com/bathyal-tech/workflow-port/releases)
[![License: MIT](https://img.shields.io/github/license/bathyal-tech/workflow-port)](LICENSE)
[![npm](https://img.shields.io/npm/v/wfport)](https://www.npmjs.com/package/wfport)
[![skills.sh](https://skills.sh/b/bathyal-tech/workflow-port)](https://skills.sh/bathyal-tech/workflow-port)

**Your workflow runs on one agent host. Your next project uses another.**

Claude, Muse, and Grok each have a workflow dialect — and none of them
read the others' files. A workflow you tuned on Claude won't run on Muse;
a Grok script won't run anywhere else. Rewriting by hand is slow, and the
easy parts (renaming calls) hide the hard parts (schemas, agent types,
fan-out semantics) that silently change meaning.

**wfport converts them for you — and tells you exactly what it couldn't.**

It does **codemod + gap report**, not a silent semantic port: everything
mechanical is rewritten, and everything that needs a human decision is
listed in a JSON report. What wfport cannot port, it names — never drops.
Zero runtime dependencies; one single-file binary; runs on
[Bun](https://bun.sh) from source.

## How it works

Every source is first normalised to canonical facts — the strictest
dialect's `agent` request shape. JS-to-JS legs (claude ↔ muse) rewrite the
source text directly, so your control flow survives untouched. Legs
touching Grok lower agent calls, meta, and schemas to a reviewable Rhai
skeleton, with the untranslatable parts flagged as gaps. Outputs are
stamped with the wfport version that made them, so `wfport verify` can
tell you if a file predates converter fixes.

Six directions are supported (claude ↔ muse ↔ grok); `wfport verify`
checks any workflow file against its dialect's rules without converting.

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

## Install

Run it without installing, via npm:

```bash
bunx wfport path/to/workflow.js --to muse --out workflow.muse.js   # or: npx wfport …
```

Or download the single binary for your platform from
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

Release binaries self-update when a newer version exists; skip the check
with `--no-update-check`. An agent skill ships in this repo — install it
with `npx skills add bathyal-tech/workflow-port` and your coding agent
drives the CLI for you. Details: [docs/usage.md](docs/usage.md).

## Use it

```bash
wfport path/to/workflow.js --out workflow.muse.js --report report.json
wfport path/to/workflow.js --to grok --out workflow.rhai --report report.json
wfport .grok/workflows/flow.rhai -o muse --out flow.muse.js
wfport verify .claude/workflows/plan.js   # validate without converting
```

Exit 0 means a clean mechanical conversion; exit 1 is a usage or config
error; exit 2 means gaps need review. Without `--out` the converted source
goes to stdout and the report to stderr. Full flags, source/target
inference, and the deprecated `-o <file>` spelling:
[docs/usage.md](docs/usage.md).

| From   | To     | Fidelity                                                        |
| ------ | ------ | --------------------------------------------------------------- |
| claude | muse   | Full codemod; control flow survives                             |
| claude | grok   | Skeleton + gaps (prompts, parallel, control flow need review)   |
| muse   | claude | Full codemod; control flow survives                             |
| muse   | grok   | Skeleton + gaps, same as claude → grok                          |
| grok   | muse   | Skeleton + gaps (capability, schemas, control flow need review) |
| grok   | claude | Skeleton + gaps, same as grok → muse                            |

## Verify

```bash
wfport verify .claude/workflows/plan.js                  # human-readable report
wfport verify .muse/workflows/plan.js --format agent     # compact, for agents
wfport verify .grok/workflows/plan.rhai --format json    # raw result object
wfport verify flow.js --strict                            # warnings fail too
```

Exit 0 means valid (warnings-only is fine without `--strict`); exit 2
means validation errors. No dialect records which host version created a
file, so wfport stamps its own outputs —
`// wfport:converted-by wfport@<version> from=claude to=muse` — and
`verify` warns if that stamp is older (`W_STAMP_OLDER`) or newer
(`W_STAMP_NEWER`) than the running wfport. Per-dialect checks and the
agent/JSON formats: [docs/verify.md](docs/verify.md).

## Limitations

The JS-to-JS legs (claude ↔ muse) are full codemods. Every leg touching
Grok is a **skeleton**: agent calls, meta, and schemas are lowered, but JS
control flow, dynamically built fan-outs, and interpolated prompts arrive
as gaps to translate by hand. Dynamic request entries and one-sided `if`
branches stay explicit gaps, and read-only capability restrictions are
prompt-only. The design intent is that wfport never silently loses
semantics — what it cannot port, it lists. Full detail:
[docs/limitations.md](docs/limitations.md).

## Documentation

| Page                                      | What it covers                                   |
| ----------------------------------------- | ------------------------------------------------ |
| [Usage](docs/usage.md)                    | Convert flags, inference, self-update, skill     |
| [Verify](docs/verify.md)                  | Validation, formats, provenance stamps           |
| [Mapping](docs/mapping.md)                | Dialect-by-dialect lowering, converted agents    |
| [Gap report](docs/gap-report.md)          | Every flagged gap kind, the MCP special case     |
| [Limitations](docs/limitations.md)        | What stays manual, and why                       |
| [Design notes](docs/design-notes.md)      | Why canonicalise Muse, why gaps over silence     |
| [Development](docs/development.md)        | Gates, prior art, built-with note                |
| [Eval harness](docs/roundtrip-harness.md) | LLM-judged tri-host conversion eval (local-only) |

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
