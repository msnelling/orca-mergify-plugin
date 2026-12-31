# Pre-commit checks, Claude review and Renovate: design and implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every commit passes the project's checks, every pull request gets a review from Claude, and
dependencies stay current through Renovate.

**Architecture:** `pre-commit` runs the project's own Bun and Orca commands as local hooks, installed by
the `prepare` script on `bun install`. One GitHub workflow runs `claude-code-action` on each push to a
pull request, following a playbook in `.claude/agents/code-reviewer.md`. Renovate's GitHub App opens the
update pull requests from `renovate.json5`.

**Tech stack:** pre-commit 4, commitlint 21, `anthropics/claude-code-action` v1.

**Spec:** the Design section below.

## Design

Date: 2026-12-31. Status: approved.

Modelled on another repository of the owner's, cut down to what this one needs.

- **Local checks are the only automatic gate.** The type-check and the tests need the installed Orca app,
  so they do not run on GitHub. The review is advisory.
- **Reviews are one body, not inline comments.** `main` requires every review thread to be resolved, so
  inline comments would block merging.
- **The lockfile decides what is installed.** `package.json` holds exact versions, a checkout installs with
  `--frozen-lockfile`, and a hook fails a commit whose `bun.lock` does not match.
- **Renovate never merges.** Nothing on GitHub tests an update, so a person checks it out, runs the checks
  and merges.

| Approach | Trade-off | |
| --- | --- | --- |
| One workflow on `pull_request` | A pull request that edits the workflow is not reviewed, as the action only runs a file identical to the one on `main` | chosen |
| A dispatcher that starts the review on `main` | Reviews those too, and pull requests to release branches; two files, and failures do not show on the pull request | there are no release branches |
| Inline comments | Findings sit on their lines; each opens a thread that blocks merging | rejected |

Non-goals: running tests on GitHub, a workflow that answers `@claude`, making the review a required check,
a breaking-change guard, security scanners, Renovate updates of `src/vendor`.

## Global constraints

- Bun for everything, never npm, npx or Node.
- Actions are pinned to a commit: checkout `3d3c42e5aac5ba805825da76410c181273ba90b1` (v7.0.1),
  claude-code-action `bbf0250c9672175517039bce8e01e0ec1dfc7b23` (v1).
- The repository is public: no real token, person, email, repository name or home path in any file.
- Reviews are posted with `gh pr review --comment`, never `--request-changes` or `--approve`.

## Review focus

1. A commit from a linked worktree, where git sets `GIT_DIR` for hooks: the checks still pass (Task 1, step 5).
2. A branch or worktree without `.pre-commit-config.yaml`, sharing the same hooks folder: commits still work
   (Task 1, step 6).
3. A commit that only deletes a module still in use: the commit fails (Task 1, step 4).
4. Claude finishes without posting: the job fails (Task 2, step 2).
5. A pull request that edits the workflow: the action skips itself and the job stays green (Task 2, step 2).
6. A `package.json` edited without its lockfile: the commit fails (Task 1, step 4).

---

### Task 1: Pre-commit checks

**Files:**
- Create: `.pre-commit-config.yaml`
- Modify: `package.json`, `bun.lock`, `bunfig.toml`, `CLAUDE.md`, `README.md`

- [ ] **Step 1: Pin versions and add commitlint.** Set `exact = true` under `[install]` in `bunfig.toml` and
  `@types/node` to `26.6.12`. Then `bun add -d @commitlint/cli @commitlint/config-conventional`, then in
  `package.json`:

```json
"scripts": { "prepare": "orca plugin types . && pre-commit install --allow-missing-config" },
"commitlint": { "extends": ["@commitlint/config-conventional"] }
```

  A missing `orca` or `pre-commit` fails `bun install`, on purpose: without them there is no gate.

- [ ] **Step 2: Write `.pre-commit-config.yaml`.** `default_install_hook_types: [pre-commit, commit-msg]`, and
  one `local` repo whose hooks all have `language: system`:

| id | entry | stage | files | pass_filenames |
| --- | --- | --- | --- | --- |
| `lockfile` | `bun install --frozen-lockfile --ignore-scripts` | pre-commit | `^(package\.json\|bun\.lock)$` | false |
| `lint` | `bun lint` | pre-commit | always | false |
| `type-check` | `bun check` | pre-commit | always | false |
| `tests` | `bun test` | pre-commit | always | false |
| `manifest` | `orca plugin validate .` | pre-commit | always | false |
| `commit-msg` | `bunx commitlint --edit` | commit-msg | all | true |

  "Always" is `always_run: true`: pre-commit does not match deleted files against `files`, so a pattern would miss a
  commit that only deletes. Those four checks take about a second.
  The commit stages are set per hook with `stages`.

- [ ] **Step 3: Install and run everything.** `bun install --frozen-lockfile`, then `pre-commit run --all-files`.
  Expected: `lockfile`, `lint`, `type-check`, `tests` and `manifest` all `Passed`.

- [ ] **Step 4: See each check fail.** One at a time, stage a type error, a failing test, a lint error, an
  invalid manifest and a changed version in `package.json` alone; run `pre-commit run` and expect that hook to say `Failed`; then restore the file.
  `echo 'added stuff' | bunx commitlint` exits 1, and the messages in `git log --format=%s` pass.

- [ ] **Step 5: Update the documents and commit from this worktree.** In `CLAUDE.md`, the fresh checkout step is
  `bun install --frozen-lockfile` alone, and "Pre-commit hook" says what runs and when. In `README.md`, Develop does the same and
  names `pre-commit` (`brew install pre-commit`) as needed. Commit this plan first, alone, as
  `docs: plan pre-commit checks, Claude review and Renovate`, then the rest as
  `chore: check every commit with pre-commit`.

- [ ] **Step 6: Commit without the config.** In a temporary `git worktree` at `b61a084`, run
  `git commit --allow-empty -m "test: no config"`. Expected: it succeeds. Remove the worktree.

### Task 2: Claude review workflow

**Files:**
- Create: `.github/workflows/claude-code-review.yml`, `.claude/agents/code-reviewer.md`
- Modify: `CLAUDE.md`

- [ ] **Step 1: Write the playbook** `.claude/agents/code-reviewer.md`, with frontmatter `name: code-reviewer`, a
  description, `tools: Read, Grep, Glob, Bash` and `model: inherit`. It points at `CLAUDE.md` for the rules rather
  than repeating them, and decides:
  - **Order:** security (the Mergify token, personal data in a public repository, HTML escaping in the panel);
    architecture (dependencies point inwards); correctness and error handling; accessibility of the panel; tests;
    simplicity.
  - **Never report:** `src/vendor`; style that `CLAUDE.md` does not mention; a guess that lint, type-check or tests
    would fail, as the runner cannot run them.
  - **Confidence:** critical 100%, high from 90%, medium from 70%; lower ones go in a section of their own.
  - **Format:** Markdown with an assessment, Issues found (severity, confidence, `file:line`, fix) and
    Lower-confidence observations; a section with nothing in it is left out.

- [ ] **Step 2: Write the workflow.**
  - Trigger: `pull_request` with `types: [opened, synchronize]`. Drafts are reviewed too.
  - Concurrency: group `claude-review-<number>`, `cancel-in-progress: true`. Timeout: 30 minutes.
  - Job condition: `github.event.pull_request.head.repo.full_name == github.repository && github.event.pull_request.user.type != 'Bot' && github.event.sender.type != 'Bot'`.
  - Permissions: `contents: read`, `pull-requests: write`, `id-token: write`; `permissions: {}` at the top.
  - Steps: record the start time in UTC; check out the head commit with `persist-credentials: false`; run the
    action (`id: review`); verify.
  - Action: `claude_code_oauth_token` from the secret `CLAUDE_CODE_OAUTH_TOKEN`; no `github_token`, so that the
    review comes from `claude[bot]`; `--model opus`; `--permission-mode default`, as the action's own default, auto
    mode, does not hold Claude to the allow list;
    `--allowedTools "Bash(gh pr diff:*),Bash(gh pr view:*),Bash(gh pr review <number> --comment --body-file review.md),Read,Write,Grep,Glob"`;
    `--disallowedTools "Agent,Task,SendMessage,ScheduleWakeup,Monitor,Workflow"`, as a subagent left in the
    background is abandoned when the run ends.
  - Prompt: follow the playbook in this session; read the change with `gh pr diff`; write the review to `review.md`
    with `Write`; post it with `gh pr review <number> --comment --body-file review.md`; always post one.
  - Verify: `if: steps.review.outputs.conclusion != ''`, which is empty when the action skips itself. Fails unless
    the reviews API lists one by `claude[bot]` with `submitted_at` at or after the start time.

- [ ] **Step 3: Check the workflow.** `actionlint .github/workflows/claude-code-review.yml`. Expected: no findings. Run the verify step's `jq` filter on
  sample JSON: a newer `claude[bot]` review counts 1; an older one, or one by a person, counts 0.

- [ ] **Step 4: Update `CLAUDE.md` and commit.** "Draft CI" becomes: the Claude review is the only workflow, is
  advisory and runs on drafts too; nothing on GitHub runs the tests. Commit as
  `ci: review pull requests with Claude`.

### Task 3: Renovate

**Files:**
- Create: `renovate.json5`
- Modify: `CLAUDE.md`

- [ ] **Step 1: Write `renovate.json5`.** `extends`: `config:recommended`, `helpers:pinGitHubActionDigests`.
  `timezone: 'Europe/London'`, `schedule: ['before 9am on monday']`, `semanticCommits: 'enabled'`,
  `semanticCommitType: 'chore'`, `rangeStrategy: 'pin'`, `minimumReleaseAge: '3 days'`, `automerge: false`.
  `lockFileMaintenance` enabled on the same schedule. `vulnerabilityAlerts` at any time with no minimum age.
  Two groups: `GitHub Actions` (manager `github-actions`, minimum age `0 days`, as the `v1` tag of
  claude-code-action moves almost daily) and `dev dependencies (non-major)` (manager `bun`, minor and patch).

- [ ] **Step 2: Validate it.** `bunx --package renovate renovate-config-validator --strict renovate.json5`.
  Expected: `Config validated successfully`.

- [ ] **Step 3: Update `CLAUDE.md` and commit.** Under Workflow: Renovate opens updates on Mondays and never
  merges; check its branch out, install and run the checks before merging. Commit as
  `chore: keep dependencies current with Renovate`.

### After merging

- [ ] **Renovate:** the owner gives its GitHub App access to the repository; its Dependency Dashboard issue appears.
  Dependabot alerts are turned on in the repository's settings, as Renovate's security fixes start from them.
- [ ] **Review:** open the next pull request and confirm that `claude[bot]` posts one review and the
  job is green. This cannot be checked earlier.
