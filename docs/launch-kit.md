# Launch kit — workflow-port

Status: v0.3.11 released 2026-12-08 with `checksums.sha256` (README install
flow re-verified end-to-end against it). Still outstanding before posting:
(a) fresh tri-host `bun run eval` post-epic (issue #37, owner's machine),
(b) social-preview image uploaded (Settings → General → Social preview —
web UI only).

## Show HN title (pick one)

1. `Show HN: workflow-port – convert agent workflows between Claude, Muse, and Grok`
2. `Show HN: A codemod that ports agent workflows across Claude / Muse / Grok dialects`

(1) recommended: names all three dialects, no hype words.

## Post body

> Claude Code workflows, Muse workflows, and Grok Build workflows are
> three incompatible dialects of the same idea: a script that fans out
> LLM sub-agents with schemas and phases. Moving a workflow between them
> by hand means rewriting call shapes, schema rules, and terminal
> conventions — and silently losing semantics where the dialects disagree.
>
> workflow-port is a CLI (single Bun binary, no runtime deps) that does
> the mechanical rewrite and emits a **gap report** for everything that
> needs a human decision: custom agent types, schemas outside the target's
> inline subset, read-only roles the target can't enforce, control flow
> with no equivalent. Exit 2 means "converted, with gaps listed" — it
> never silently drops semantics. `wfport verify` checks any workflow
> file against its dialect's rules without converting.
>
> The JS↔JS legs (Claude ↔ Muse) are full codemods; legs touching Grok
> emit honest skeletons. Fidelity is exercised by an LLM-as-judge eval
> (six one-way conversions, run on whichever host you have installed)
> that has reached 6/6 on all three hosts; the known residuals are
> filed as public issues (#34, #35).
>
> It also ships as an agent skill (`npx skills add bathyal-tech/workflow-port`)
> so your coding agent can run the conversion itself instead of
> reimplementing it.

## First comment (post immediately)

> Author here. The design bet: don't invent a fourth, "universal"
> workflow language — canonize the strictest existing dialect (Muse's
> request-object form) and derive the others, because anything
> expressible there lowers cleanly and everything else is exactly what
> the gap report should say. The README's "Design note" section argues
> this in full; happy to be told why it's wrong.
>
> Built with an agentic coding assistant under the same gates a human
> contributor hits (tests, lint, typecheck, conventional commits) —
> the repo's README discloses that. Known limitations are in the
> README's Limitations section, not buried.
>
> Feedback most wanted: (1) workflows of yours that convert badly —
> the nastier the better, file them as issues; (2) whether the gap
> report format is what you'd want in CI.

## Day-of checklist

- [ ] Post Tue–Thu, ~08:00–10:00 US Eastern (HN peak).
- [ ] Title + URL (GitHub repo) as the submission; post body above goes
      in the text field (Show HN allows text with URL).
- [ ] First comment within 10 minutes of posting.
- [ ] Pin a "feedback welcome" note: link issues #34/#35/#36 as known
      work; invite conversion horror stories.
- [ ] Watch the repo + HN thread for the first 4 hours; respond to
      every substantive comment the same day.
- [ ] Hotfix path: any converter bug found live gets a failing-first
      test, fix, patch release (0.3.12+) — don't batch.
- [ ] Do not ask friends to upvote; HN penalizes voting rings.
- [ ] Evening: triage new issues, label, thank reporters, post a short
      recap comment if the thread is still active.

## Pre-launch manual steps (owner only)

- [ ] Upload social-preview image (1280×640) in repo Settings.
- [ ] Run `bun run eval` on this machine (all three hosts) and record
      the report filename in issue #37.
- [ ] Confirm https://github.com/bathyal-tech/workflow-port/releases/latest
      resolves to v0.3.11 with `checksums.sha256` attached, and run the
      README install snippet verbatim once.
