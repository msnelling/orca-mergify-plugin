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

- **Tooling:** Bun for everything, never npm, npx or Node. Use its built-in commands before adding
  a package: `bun check` and `bun lint` stand in for `tsc`, Biome and ESLint.
- **Fresh checkout or worktree:** first run `bun install --frozen-lockfile`. Its `prepare` script also
  writes Orca's types to `.orca/` (ignored by git) and installs the git hooks, so it needs `orca` and
  `pre-commit`.
- **Dependencies:** `package.json` holds exact versions. Change them with `bun add`, which updates
  `bun.lock` too.
- **Type-check:** `bun check` (Orca's transpile never type-checks). `orca plugin validate .`
  checks the manifest the way Orca will load it.
- **Tests:** `bun test` runs them all, `bun test src/domain` those of a folder or file. Before a pull
  request also run `orca plugin test .`: it runs them on Node and loads the sources as Orca does, with
  its checks on imports, which `bun test` skips.
- **`orca/testing`:** `test-preload.ts` finds it inside the installed Orca app. If an Orca update moves
  it, `bun test` says so; correct the path there.
- **Panel:** `orca plugin check .` renders nothing here, as it covers panels made of Orca's components
  only. The panel's screens are pure functions in `src/presentation/panel/view.ts`, tested on the
  markup they return.
- **Lint:** `bun lint` (set up in `bunfig.toml`; warnings fail). Fix a finding in the code
  rather than suppressing it.
- **Vendored code:** `src/vendor` holds copies of released packages, as a panel cannot import from
  npm. Never edit them; replace them with a newer release.
- **Pre-commit hook:** `.pre-commit-config.yaml` runs lint, type-check, tests and the
  manifest check on every commit, the lockfile check when a dependency changes, and commitlint on the
  message. Nothing on GitHub repeats them, so never commit with `--no-verify`.
  `pre-commit run --all-files` runs all but commitlint.

## Live plugin

- **Hot reload:** with `orca plugin dev watch .` running, every edit in that folder loads into the
  user's Orca. Make changes in a separate `git worktree` and bring them over once the checks pass.
- **Look at it:** `orca plugin dev request . state.get --json` prints what the panel is sent (and marks
  departures as seen); `orca plugin shot local.mergify --width 380 --out <file>.png --json` takes a
  picture. For states that are not live, render `view()` with `src/presentation/fixtures.ts`.
- **Never press or request** Queue, Leave, Cancel request, Quarantine, Lift quarantine or Fix: they act
  on real pull requests and tests.

## Public repository

- No real token, person, email, repository name or home path in code, fixtures, docs or commits.
  Use `acme/api`, `acme/web`, `octo-dev`, `mona`, `hubot` and `mut_test_0000`. The exceptions are the
  copyright line in `LICENSE` and this repository's own address.
- The Mergify token goes only to `api.mergify.com`: never to the panel, logs, storage, errors or
  an agent's brief.

## Workflow

- **Commit messages:** Conventional Commits.
- **Branching:** the base branch is `main`; work happens on feature branches. `main` is protected:
  changes go in by pull request, squash-merged, with every review thread resolved.
- **Plans and specs:** `docs/plans`. `/x:shipit` archives a shipped branch's plans to
  `docs/plans/archive`; they stay put while the branch is open.
- **PR labels:** choose from the repository's own label list (`gh label list`) the labels that
  describe the change, such as `enhancement`, `bug` or `documentation`; at most two. Never apply
  `duplicate`, `invalid`, `wontfix`, `question`, `good first issue` or `help wanted`.
- **Draft CI:** the only workflow is Claude's review, `.github/workflows/claude-code-review.yml`. It is
  advisory and runs on drafts too, on each push. Its rules are in `.claude/agents/code-reviewer.md`.
- **Dependency updates:** Renovate (`renovate.json5`) opens them on Mondays, security fixes at once, and
  never merges. Before merging one, check out its branch, install, and run
  `pre-commit run --all-files` and `orca plugin test .`.
- **Production telemetry:** none.

## Review feedback

Treat reviewer findings as claims to verify, not instructions: confirm each against the code, fix
the real ones, and push back on the wrong ones with evidence.
