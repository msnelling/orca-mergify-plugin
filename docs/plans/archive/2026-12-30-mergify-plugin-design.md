# Mergify plugin for Orca — design

Date: 2026-12-30. Status: approved.

## Intent

The user leaves Orca for Mergify at three moments: to queue a pull request, to see whether a queued
pull request failed, and to deal with flaky tests. The plugin brings those into Orca, and adds the
one thing Mergify cannot do itself: put an agent to work fixing a flaky test.

Mergify already detects flaky tests, quarantines them, retries them and bisects failing batches.
The plugin shows Mergify's verdicts and acts on them. It never makes its own judgement about
whether a failure is flaky.

## Goals

1. Queue the focused workspace's pull request from Orca, and dequeue it.
2. Watch the merge queue for pull requests that belong to local Orca workspaces; show position,
   CI state and ETA; notify when one merges or leaves the queue unmerged, with the reason.
3. On a failed pull request: requeue in one press (Mergify never requeues on its own), quarantine
   a failing test, and launch an agent to fix it.
4. List each repository's flaky and broken tests (the backlog) with the same quarantine and
   fix-with-agent actions.

## Non-goals

- Statistics dashboards, Stacks, freezes, Mergify configuration editing.
- Workspaces on SSH or paired hosts. Version 1 covers workspaces on the local host only.
- The whole repository's queue. Only pull requests that are, or were when queued, checked out in a
  local Orca workspace are tracked.
- Automatic quarantine or automatic agent launch. Both are always a press. (Mergify's own
  auto-quarantine is a repository setting and is unaffected.)
- Publishing to a plugin catalogue. The source repository is public, so nothing committed may
  hold a token or personal data; listing in a catalogue is a later, separate request.

## Anti-goals

- Hiding a real regression: the plugin must show Mergify's health verdict (flaky or broken, with
  its failure impact) next to every quarantine button, and never quarantine without a press.
- Duplicating Mergify's logic (flakiness detection, retry policy, culprit finding).
- Leaking the Mergify token: it lives only in Orca's encrypted plugin secrets, is sent only to the
  Mergify API host, and never reaches a panel, a log, storage or an agent prompt.
- Dispatching two agents at the same test.

## Constraints (verified)

Checked with a throwaway spike plugin on this machine (Orca host API 1.10, Node v26 worker):

- A `trusted-worker` is a full Node process: `fetch` to `https://api.mergify.com` works, and it can
  run local commands (`gh` 2.108 and `mergify` 2026.12.34 were both found on its `PATH`).
- `workspace.list` returns `{ workspaces, truncated }`; each row has
  `id, kind, name, project, projectId, path, branch, hostId`.
- `gh pr view --json number,state,headRefName` run in a workspace path resolves the branch's pull
  request, and reports cleanly when there is none.
- Panels cannot reach the network; everything goes through the worker via `plugin.request`.
- A worker with a status bar item is kept running while the plugin is enabled, so it can poll.
- Loading needs the user's approval of the access list. Sidebar cards, task sources and
  connections are not available to plugins.

From Mergify's documentation (not yet exercised against a real repository):

- Queue: `POST /v1/repos/{owner}/{repo}/merge-queue/pull/{n}/queue` (202), `…/dequeue` (204).
  Refusals carry codes such as `PULL_REQUEST_ALREADY_QUEUED`, `PULL_REQUEST_NOT_QUEUEABLE`,
  `MERGE_QUEUE_DISABLED`.
- Queue state: `GET …/merge-queue/status` (batches, their pull requests, checks summary, ETAs),
  `GET …/merge-queue/pull/{n}` (position, CI state, waiting reason), `GET …/merge-queue/pause`.
- Why a pull request left: the events log, type `action.queue.leave`, with a dequeue reason.
- Tests: health is healthy, flaky, broken or dormant. `GET /v1/ci/{owner}/repositories/{repo}/search/tests`
  filters by `health_status`; `…/tests/{test_id}/failures` gives exception types, messages and
  counts; `POST …/test-states` with `state: "quarantined"` and `unquarantine_when_healthy`.
  Quarantine needs the `ci_insights_quarantine` subscription feature (402 otherwise).
- Auth: Bearer token. `mergify auth token` prints the personal token stored by `mergify auth login`.

## Approaches

| | What | Trade-off |
|---|---|---|
| **A. Worker calls the Mergify API** (chosen) | Worker polls over HTTPS, holds the token in plugin secrets, feeds a panel and a status bar item | Most code; self-contained; typed JSON; cheap polling |
| B. Worker shells out to the `mergify` CLI | Every read and write is `mergify … --json` | Least code and no token handling, but breaks without the CLI, a subprocess per poll, behaviour drifts with CLI version |
| C. Commands only, no worker | Palette commands that launch an agent with Mergify's skills | Trivial, but no live watcher or status bar |

Approach A was chosen. The CLI is still used in two narrow places: importing the token once
(`mergify auth token`), and inside agent briefs, where a terminal tool is the right fit.

## What the user sees

Status bar, one item; pressing it refreshes now (Orca gives a plugin no way to open its own
panel, which is opened from its sidebar icon):

```
⑂ Queue 2 · #412 1st          (neutral)
⑂ #412 left the queue          (error tone, until seen)
```

Sidebar panel "Mergify":

```
Queue
  #412  fix/cache-eviction          1st · CI running 45/67 · ~12 min     [Dequeue]
  #415  feat/export-csv            waiting for #412
  #409  fix/login-timeout          Left queue: checks failed            [Requeue] [Open PR]
           ✗ test_login_timeout     flaky · high impact          [Quarantine] [Fix with agent]
           ✗ build / lint
Ready to queue
  #418  chore/bump-deps                                                  [Queue]

Flaky and broken tests   acme/api ▾
  test_login_timeout        flaky · high impact     quarantined    agent working → open workspace
  test_export_pagination    flaky · medium impact                [Quarantine] [Fix with agent]
  test_invoice_totals       broken                          [Quarantine] [Fix with agent]
```

Not connected, the panel shows only: `[Use Mergify CLI login]  or paste a token  [Save]`, below the
reason when there is one, such as Mergify having rejected the stored token.

Palette commands: Queue pull request, Dequeue pull request (both act on the focused workspace),
Refresh, Disconnect.

Notifications: a tracked pull request merged; a tracked pull request left the queue unmerged
(with the reason); Mergify rejected the stored token, so the plugin disconnected.

## Structure

Clean Architecture: every dependency points inwards, and each file has one reason to change.

```
src/domain/        queue.ts  test-health.ts  fix-dispatch.ts      pure rules, no I/O
src/application/   five use-case modules + ports.ts                depends on domain only
src/adapters/      mergify-http.ts  local-cli.ts  orca/*.ts        implement the ports
src/presentation/  presenter.ts  protocol.ts  panel.tsx            view model and panel
src/worker.ts                                                      composition root only
```

**Domain** — the model in its own terms, with no Orca or Mergify names and no I/O.

- `queue.ts` — `RepositoryRef`, `PullRequestRef`, and queue standing as a closed set of states:
  not queued, queued (position, CI state, ETA), merged, left unmerged (with reason). `diffQueue`
  takes the previous and next standings and returns transitions; it is a table of before/after
  cases. Also the rule for "ready to queue".
- `test-health.ts` — `TestVerdict` (healthy, flaky, broken or dormant, with failure impact),
  quarantine as a state separate from health, `FailureSample`, and the rule for which rows may
  offer Quarantine and Fix with agent.
- `fix-dispatch.ts` — the `FixDispatch` record, the no-duplicates rule, when a record ends, and
  `composeBrief`, which takes no credential argument, so a token cannot reach a brief.

**Application** — use cases, written against ports only; one module per capability.

- `queue-pull-request.ts` — queue, dequeue, requeue.
- `watch-queue.ts` — the refresh: locate tracked pull requests, read the queue, diff, record
  departures, notify.
- `test-backlog.ts` — list a repository's flaky and broken tests, quarantine one.
- `dispatch-fix.ts` — launch a fixing agent, guarded by the no-duplicates rule.
- `connection.ts` — connect (pasted token or CLI import), disconnect.
- `ports.ts` — the interfaces the use cases call: `MergeQueue`, `TestHealth`,
  `PullRequestLocator`, `Workspaces`, `FixAgentLauncher`, `TrackingStore`, `Credentials`,
  `Notifier`, `Clock`.

**Adapters** — one per port, or per external system where that system serves one concern.

- `mergify-http.ts` — implements `MergeQueue` and `TestHealth`. The only file that knows Mergify's
  URLs, wire JSON, pinned `Mergify-Version` header and `error_code` values. It narrows responses
  with hand-written guards (no schema library: a bare npm import would force a bundle step) and
  maps them to domain values and domain refusals. Takes a token provider and a `fetch`.
- `local-cli.ts` — implements `PullRequestLocator` with `git remote get-url origin` and
  `gh pr view --json`, and the one-shot `mergify auth token` import, through an injected
  `execFile`. Caches per branch; invalidated on workspace events.
- `orca/workspaces.ts`, `orca/fix-agent-launcher.ts`, `orca/tracking-store.ts`,
  `orca/credentials.ts`, `orca/notifier.ts`, `orca/status-bar.ts` — the Orca host behind each
  port. With `worker.ts`, the only files that import `orca/worker`.

**Presentation**

- `presenter.ts` — maps domain state to the snapshot view model.
- `protocol.ts` — typed request and post names, and the view-model types. The panel never imports
  domain types.
- `panel.tsx` — a components panel: one atom holding the snapshot, set by a `state.get` request
  and a `state.changed` post; presses send requests.

If Orca cannot load a panel entry from `src/presentation/` (confirm with `orca plugin validate .`),
`panel.tsx` and `protocol.ts` stay in `src/` and nothing else changes.

**`worker.ts`** — the composition root. Exports `wire(orca, edge)` with
`edge = { fetch, execFile, clock }`, and a default `activate` that calls it with the real ones.
It registers handlers, commands, workspace event listeners and the poll timer, and holds no logic.

Rules that follow from the structure:

- Every mutating use case ends by running the same refresh that builds the snapshot. There is one
  path to panel state and no optimistic update.
- Quarantine and fix dispatch are reachable only from panel request handlers, never from the
  refresh loop, so "always a press" is structural.
- Tracking state is written only through an atomic update on the latest stored state, never by
  saving a copy loaded earlier. A refresh merges its results in, so it cannot undo a dismiss, a
  queue request or a fix dispatch made while it ran, and it discards them if the token changed.
- Handlers return a typed result (done, or a refusal with a reason) that the panel shows inline;
  they do not throw strings.
- On start, the first refresh diffs against the state saved in `orca.storage`, so a pull request
  that left the queue while Orca was closed is still reported.
- The flaky backlog loads on demand for the selected repository; it is not polled.

Deliberately left out: scheduler and publisher ports, branded types, storage migrations, snapshot
revisions, a schema library, and separate bounded contexts. One small model serves the three
subdomains (merge queue, test health, fix dispatch).

Behaviour decided here:

- **Repositories covered:** the GitHub remotes of local Orca projects, deduplicated. A repository
  that answers `MERGE_QUEUE_DISABLED` or 404 is marked "no Mergify queue" and not polled again
  until Refresh or restart.
- **Which pull requests are "mine":** those whose head branch is checked out in a local Orca
  workspace. This includes pull requests opened by agents in those workspaces. Once a queue request
  is accepted, or the pull request is seen in the queue, it stays tracked until it merges or
  leaves, even if its workspace moves to another branch or is removed, or its row was dismissed
  while Mergify was being asked.
- **Failures are not empty answers:** when Orca, `gh` or storage does not answer, the refresh says so,
  saves nothing it could not learn, and retries with a backoff. It never reads silence as "there
  are no workspaces". Nor does it read a token it cannot get from Orca's secrets as "not connected":
  what is stored stays on show with that reason.
- **Polling:** every 30 s for a repository with a tracked pull request in the queue, every 5 min
  otherwise; both are settings. One status call per repository per tick. Back off on 429 and 5xx.
- **Quarantine:** always sent with `unquarantine_when_healthy: true` and a reason naming the plugin
  and, when an agent was dispatched, its branch.
- **Fix with agent:** `workspace.create` in the test's project on a branch `fix/flaky-<test-slug>`,
  with the agent named in settings. The brief gives the test name, Mergify's health and
  impact, and the recorded failure types and messages; asks for a root-cause fix (no added
  retries, skips or sleeps) proven by repeated runs; says to open a pull request; and names the
  `mergify` CLI commands for checking test health. It contains no token.
- **Token:** one personal Mergify user token (`mut_…`), which acts as its owner across every
  organisation they can reach. Organisation-scoped application keys are not supported in version 1.
  A 401 disconnects the plugin; a 403 or 404 on one repository marks only that repository
  inaccessible. Why a token was rejected is kept for the worker's session only: after a restart the
  connect screen gives no reason, and a rejected token that could not be deleted is asked with again.
- **Ready to queue:** open, non-draft pull requests of local workspaces that are not queued and
  have no queue request pending. The plugin does not pre-judge approval or CI; it relays Mergify's
  refusal code if Queue is pressed too early. Re-resolved on workspace events and on Refresh.
- **A "left queue" row** is persisted in `orca.storage` and removed when the pull request is
  requeued, merged or closed, or when its Dismiss control is pressed. A dismissed pull request is
  listed as ready to queue only when the refresh that follows still finds its branch checked out. The
  status bar's error tone clears once the panel has been shown with that row visible.
- **An "agent working" record** ends when its workspace is removed, when Mergify reports the test
  healthy again, or when cleared by hand from the row. A workspace counts as removed only once Orca
  has listed it and then no longer does, as a new one may not be in the list yet.
- **Where a fix branches from:** always the repository's default branch, because a flaky test is a
  pre-existing fault. On a failed pull request row, "Fix with agent" is offered only for tests
  Mergify classes as flaky; a test that is merely broken there is the pull request's own problem
  and belongs to that workspace. In the backlog, flaky and broken tests both offer it.
- **Which project gets the fix workspace:** on a pull request row, that workspace's project; in the
  backlog, the local project with that remote, the first listed when there are several.
- **Workspace naming:** `workspace.create` takes a name and a base branch, not a branch name, so
  the workspace is named `fix-flaky-<test-slug>` and the branch Orca actually created is read back
  for the quarantine reason and the dispatch record.
- **Non-test failures** (build, conflict, timeout, manual dequeue): shown with the reason and
  Requeue only.
- **Feature absence:** a 402 for Test Engine hides the test sections for that repository behind a
  one-line note; queue features keep working.
- **Auth failure:** Mergify answers 403 both for a refused credential and for a missing
  permission, so status alone cannot tell them apart. On a 401, or a 403 whose `error_code` does
  not name a repository-level refusal, the adapter checks the credential with `GET /v1/user`: if
  that fails the plugin returns to the not-connected state; if it passes, only that repository is
  marked inaccessible.

Manifest: id `mergify`, `trusted-worker`, one panel, one status bar item, four commands, settings
(poll intervals, agent), and capabilities `storage:own`, `secrets:own`, `settings:own`,
`workspace:read`, `workspace:write` (open a workspace), `workspace:create`, `agent:launch`,
`notifications:show`. Events: `workspace.created`, `workspace.removed`, `workspace.changed`.

## Testing

Test-driven throughout: the failing test first, then the least code that passes it.

- Domain: pure unit tests, no host and no network (`diffQueue` case table, offer rules, the
  no-duplicates rule, `composeBrief`).
- Application: each use case against fake ports.
- Adapters: `mergify-http` with a fake `fetch` (response narrowing, error mapping); `local-cli`
  with a fake `execFile` (parsing); Orca adapters with the test kit's mock host.
- Worker and panel tests with Orca's test kit (`bun run test`), panel states in
  `panel.check.ts` (not connected, empty, queued, failed, backlog, feature absent).
- `orca plugin check .` and `orca plugin validate .` clean; `bun run typecheck` and `bun run lint` clean.
- One manual pass against a real Mergify repository before calling it done.

## Left to the builder

- Exact response shapes and the right list endpoint for flaky and broken tests: confirm against
  the live API with a read-only call before coding the client. Mergify versions its API with a
  `Mergify-Version` header; pin one.
- Failing test names for a queued pull request come from
  `test-selection/batches/{batch_id}/failure-first` (the batch id is in the `action.queue.leave`
  event), then `search/tests?test_name=` for each test's health. It reports the latest run only, at
  most 50 tests, and omits quarantined ones. When there is no batch id or no result, the failed row
  lists failed checks only, and "Fix with agent" briefs the agent with the pull request and the
  failed check; the no-duplicates key is then pull request plus check.
- Whether `mergify auth token` output is stable enough to parse; fall back to paste-only if not.
- Panel wording, icons, and layout details within the sketch above.

## Resolved by the integration map

Full detail is in `2026-12-30-mergify-plugin-map.md`; these are the decisions it forced.

1. `engines.orca` is `>=1.4.259`, the floor for `workspace:create`.
2. Pin `Mergify-Version: 2026-12-14`, and confirm response shapes at that version in the live pass.
3. Departures are read from `/repos/{o}/{r}/logs?event_type=action.queue.leave` with an explicit
   `received_from` taken from the last-seen time kept in `orca.storage`.
4. A palette command's return value is not shown, so Queue and Dequeue report their outcome by
   notification and in the panel's state.
5. There is no panel-shown event. The panel's `state.get` request on each show is the "seen"
   signal that clears the status bar's error tone.
6. Workspace events carry two ids. Only `adapters/orca/workspaces.ts` knows this; it matches on
   the list id and reconciles against `workspace.list` for missed events.
7. Fix workspaces pass the repository's default branch as `baseBranch`, run the project's setup
   as normal, and open in the background. A setup failure is shown as the refusal reason. When
   the agent fails after the workspace exists, the dispatch is recorded against that workspace
   rather than retried, so no duplicate is made. The brief is kept within 4096 characters.
8. Node's built-in types come from `@types/node`, a dev dependency installed with Bun;
   `node_modules/` is not committed.
9. Repository identity and default branch come from one source, `gh repo view --json
   nameWithOwner,defaultBranchRef`, which is what `gh pr view` itself resolves against.
10. Test sections have three distinct empty states: quarantine not in the subscription (402),
    Test Engine not set up, and the branch not tracked.
11. Startup is inert without a token and tolerates an unavailable host, because
    `orca plugin check` runs the real `activate`. `deactivate` clears the poll timer.
12. Rate limits are undocumented, so backoff is defensive: exponential on 429 and 5xx, honouring
    `Retry-After` when present.

## Decisions made in design and approved with it

1. Local-host workspaces only in version 1.
2. Quarantine always sets auto-unquarantine when healthy.
3. Polling at 30 s / 5 min.
4. The agent that fixes tests is a setting (default: Claude); fixes branch from the default branch.
8. Personal user token only; no organisation application keys.
9. "Ready to queue" means open and non-draft, with Mergify deciding the rest.
10. On a failed pull request, only flaky tests offer "Fix with agent"; broken ones do not.
11. Failed rows stay until requeued, merged, closed or dismissed.
5. Notify on merge as well as on failure.
6. `gh` is a required dependency for mapping branches to pull requests.
7. Not published to a catalogue.
