# Development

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
