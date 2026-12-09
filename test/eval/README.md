# Conversion eval (local only)

Six one-way `wfport` conversion checks with hard gates and an LLM
judge. Design record: [docs/roundtrip-harness.md](../../docs/roundtrip-harness.md).

- `seeds/` — one canonical workflow (`seed-audit`) hand-written per
  dialect; each seed sources its two outbound legs.
- `harness/` — the same test workflow per dialect: six conversion
  agents (via the installed `wfport` skill), then six independent
  judge agents. A leg passes only on clean `wfport verify`, all
  gaps fixed or waived, and all four judge axes passing.
- `agents/` — role files the seeds reference.
- `run.mjs` — launcher. Probes `PATH` for `claude`/`grok`/`muse`,
  checks the `wfport` skill per host, launches each available
  host’s harness on its floating-latest model, and writes a merged
  report to `out/` (git-ignored). No host or no skill is a skip.

Each host keeps candidates and gap reports under `out/<host>/<leg>/`
(for example, `out/muse/claude-to-grok/seed.grok.rhai` and
`out/muse/claude-to-grok/report.json`). Converter and judge agents
use the same host-specific paths, so running all three hosts preserves
each host’s candidates. `--only muse` writes candidates only under
`out/muse/`; rerunning that host replaces its previous candidates.
Host logs live at `out/<host>/host.log`, and merged run reports stay
at `out/run-<timestamp>.json`. The run report records each host’s
`outputDir` and, when launched, `logFile`.

```bash
bun run eval -- --dry-run   # probes only, launches nothing
bun run eval                # launch every available host
bun run eval -- --only muse # one host
```

Never runs in CI or `bun test`; CI only verifies the six files
parse (`wfport verify`). Launch templates can be overridden with
`WFPORT_EVAL_<HOST>_CMD` (`{harness}` is substituted).
