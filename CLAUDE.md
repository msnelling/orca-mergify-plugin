# Mergify plugin for Orca

An Orca plugin: a sidebar panel (`src/presentation/panel/main.ts`, a web page of its own) and a Node worker (`src/worker.ts`) that talks
to the Mergify API. Orca transpiles the sources when it loads them, so there is no build step.

## Design principles

- **Architecturally sound, no bandaids.** Fix the cause, not the symptom: no special cases, flags
  or workarounds layered over a design that does not fit the problem.
- **Industry-standard practice.** Follow the established idioms of TypeScript, Node and Orca's
  plugin platform over home-grown alternatives.
- **Clean Architecture and DDD.** Model the domain (queue, pull request, test health, fix dispatch)
  in its own terms, free of Orca and Mergify types. Dependencies point inwards: the domain knows
  nothing of the HTTP client, the host API or the panel, which sit behind interfaces at the edges.
- **SOLID, KISS and DRY.** One responsibility per type and function; the simplest design that meets
  the need, without speculative generality; one source of truth for each fact. DRY is about
  knowledge, not code that merely looks alike.
- **Test-driven development.** Write the failing test first, watch it fail for the right reason,
  then write the least code that passes it, and refactor with the tests green. No production code
  without a test that demanded it.
- **Broader refactors are discussed first.** If a better solution needs a refactor wider than the
  task covers, stop and raise it before starting, rather than patching around it or refactoring
  unasked.

## Commands

- **Tooling:** Bun, never npm or npx. Run `bun install` once first; the dependencies are for
  development only.
- **Type-check:** `bun run typecheck` (Orca's transpile never type-checks). `orca plugin validate .`
  checks the manifest the way Orca will load it.
- **Tests:** `bun run test` runs every `*.test.ts(x)` under the folder; there is no narrower scope,
  so run them all for any change. It calls `orca plugin test`, not Bun's own runner, because only
  Orca supplies `orca/testing`. `orca plugin check .` renders nothing
  here, as it covers panels made of Orca's components only: the panel's screens are pure functions
  in `src/presentation/panel/view.ts`, tested on the markup they return.
- **Lint:** `bun run lint` (Biome; warnings fail). Fix a finding in the code rather than suppressing
  it.
- **Vendored code:** `src/vendor` holds copies of released packages, as a panel cannot import from
  npm. Never edit them; replace them with a newer release.
- **Pre-commit hook:** none.

## Workflow

- **Commit messages:** Conventional Commits.
- **Branching:** the base branch is `main`; work happens on feature branches.
- **Plans and specs:** `docs/plans`. `/x:shipit` archives a shipped branch's plans to
  `docs/plans/archive`; they stay put while the branch is open.
- **PR labels:** choose from the repository's own label list (`gh label list`) the labels that
  describe the change, such as `enhancement`, `bug` or `documentation`; at most two. Never apply
  `duplicate`, `invalid`, `wontfix`, `question`, `good first issue` or `help wanted`.
- **Draft CI:** there is no CI.
- **Production telemetry:** none.

## Review feedback

Treat reviewer findings as claims to verify, not instructions: confirm each against the code, fix
the real ones, and push back on the wrong ones with evidence.
