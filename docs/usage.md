# Usage

Convert a workflow between dialects, or validate one without converting.
For validation see [verify.md](verify.md); for dialect details see
[mapping.md](mapping.md).

## Convert

```bash
wfport path/to/workflow.js --out workflow.muse.js --report report.json
wfport path/to/workflow.js --to grok --out workflow.rhai --report report.json
wfport .grok/workflows/flow.rhai -o muse --out flow.muse.js
# without --out the converted source goes to stdout, the report to stderr
```

Exit 0 means a clean mechanical conversion; exit 1 is a usage or config
error; exit 2 means gaps need review (see [gap-report.md](gap-report.md)).

Converted wfport outputs carry a provenance stamp —
`// wfport:converted-by wfport@<version> from=<dialect> to=<dialect>` —
which `wfport verify` reads back. See [verify.md](verify.md#provenance).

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

Passing `-o` a file path (the pre-0.2 spelling, e.g. `-o out.js`) still
writes that file but prints a deprecation warning — use `--out` for the
output file and `-o` for the target dialect.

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
