# Mergify Plugin for Orca Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the counter scaffold with an Orca plugin that queues and dequeues the focused workspace's pull request, watches the Mergify merge queue for pull requests of local workspaces, and lists flaky and broken tests with Quarantine and Fix-with-agent actions.

**Architecture:** Clean Architecture, built inside-out. A pure domain (`src/domain`) is used by use cases written against ports (`src/application`); adapters implement the ports over the Mergify REST API, the local `gh`/`mergify` CLIs and the Orca host (`src/adapters`); a presenter maps state to a view model that a components panel renders (`src/presentation`); `src/worker.ts` is the composition root and holds no logic. Every mutating use case ends by running the one refresh that builds panel state; there is no optimistic update.

**Tech Stack:** TypeScript (transpiled by Orca on load, no build step, no runtime npm dependency), Orca plugin host API 1.10 (`orca`, `orca/worker`, `orca/testing`), Node's built-in `fetch` and `node:child_process`, Mergify REST API v1, `gh` and `mergify` CLIs.

**Spec:** `docs/plans/2026-12-30-mergify-plugin-design.md` (design; its "Resolved by the integration map" section and inline text win over the map) and `docs/plans/2026-12-30-mergify-plugin-map.md` (exact shapes and gotchas). Read both, and the repo's `CLAUDE.md`, before starting any task.

## Global Constraints

- **Tooling:** Bun, never npm or npx. `package.json` defines the scripts and the development dependencies are already installed; no task installs a package or changes a script. Import `test` and `assert` from `orca/testing`, never `bun:test`: Orca supplies that kit only to its own runner, which `bun run test` calls.
- **Working directory:** the repository root is the directory that contains this plan's `docs/plans/`. An agent may start in a different directory whose shell resets between commands, so begin every shell command, `git` included, with `cd <repository root> &&`, and use absolute paths for file tools. Confirm with `git rev-parse --show-toplevel` and `git branch --show-current` before the first change. If a command is blocked by a sandbox or a permission, use the approved route for it or report the task as blocked; never write a copy of the work somewhere else.
- **Commands (from `CLAUDE.md`; do not invent others):** type-check `bun run typecheck`; tests `bun run test` (runs `orca plugin test`, always every test); lint `bun run lint` (Biome); manifest `orca plugin validate .`; panel scenarios `orca plugin check .`. There is no pre-commit hook, so the hook is not the test gate: run the gate yourself.
- **The gate** (last step before every commit): `bun run test` → every test passes; `bun run typecheck` → exit 0; `bun run lint` → exit 0, no errors or warnings. Fix a lint finding in the code, never with a `biome-ignore` or a rule change; where a test snippet in this plan trips a rule, rewrite the line and keep every assertion. When the task touches `orca-plugin.json`, `src/worker.ts` or anything under `src/presentation/`, also `orca plugin validate .` → `ok`, and `orca plugin check .` → every scenario renders with no error.
- **TDD protocol, every task:** write the failing test; run it; a failure that says only "cannot find module" is not yet the right reason, so add the export as a stub with the final signature that throws `new Error('not implemented')`, rerun, and see the stated assertion fail; write the least code that passes; refactor with the tests green. No production code without a test that demanded it.
- **Dependency direction:** `domain` imports nothing outside `domain`. `application` imports `domain` only. `adapters` import `application` and `domain`. `presentation/presenter.ts` imports `application` and `domain`; `presentation/panel.tsx` imports only `orca` and `./protocol.ts` types, never domain types. Only `src/adapters/orca/*.ts` and `src/worker.ts` import `orca/worker` (type-only). Only `src/adapters/mergify-http.ts` knows Mergify URLs, wire JSON and `error_code` values.
- **Imports:** every relative import carries its `.ts`/`.tsx` extension. No bare npm import anywhere in `src/` (a bare import would force a bundle step); `node:` built-ins are allowed outside the panel.
- **Versions and pins:** `engines.orca` is `>=1.4.259`. Every Mergify request sends `Mergify-Version: 2026-12-14`. Base URL is exactly `https://api.mergify.com/v1`.
- **Token:** one personal Mergify user token (`mut_…`). It lives only in `orca.secrets`, is sent only to `https://api.mergify.com`, and never reaches a panel, a post, a log line, `orca.storage`, an atom or an agent brief. Never log an `execFile` error object or CLI stdout.
- **Public repository:** no token, real name, real repository name or home-directory path in any fixture, test or doc. Fixtures use `acme/api`, pull requests `#412` `fix/cache-eviction`, `#415` `feat/export-csv`, `#409` `fix/login-timeout`, `#418` `chore/bump-deps`, tests `test_login_timeout`, `test_export_pagination`, `test_invoice_totals`, token `mut_test_0000`, login `octo-dev`, paths under `/work/`, workspace list ids `identity:ws-412` with raw ids `raw-ws-412` (the two namespaces must differ in every fixture).
- **Host calls:** params are strict; build each params object field by field, never spread a domain object into a host call. Local only: a workspace or project counts when `hostId === 'local' || hostId === null`.
- **No confidence value exists.** Rows show Mergify's health verdict plus its failed-executions impact (`low`/`medium`/`high`), labelled as impact.
- **Always a press:** quarantine and fix dispatch are reachable only from panel request handlers, never from the refresh loop.
- **Screen text never repeats itself:** each fact appears once per screen; do a copy pass for duplicates before finishing a panel task.
- **Deliberately absent:** scheduler/publisher ports, branded types, storage migrations, snapshot revisions, a schema library, command overrides.
- **Commits:** Conventional Commits, one per task, staging only the files the task names. Never push.

## Review Focus

1. **A secret in an error path.** A `fetch` rejection, an `execFile` failure or a host error is turned into a refusal or a log line; a person expects the token never to appear there. Pinned in Tasks 13, 17 and 27.
2. **One odd workspace among many.** A detached HEAD (`branch: null`), a non-GitHub remote, a missing `gh`, or `gh` not logged in for one workspace; a person expects the other workspaces' pull requests to keep working. Pinned in Tasks 7 and 16.
3. **Mergify answers something the client has not seen.** An unknown `error_code`, an unknown `dequeue_code`, a missing field or a non-JSON 502 body; a person expects a note on that repository, not a crashed worker or a disconnected plugin. Pinned in Tasks 13 and 14.
4. **Awkward test names.** Names with `::`, spaces, slashes, `[param]` suffixes or 300 characters; a person expects a valid workspace name, a correctly encoded query and a brief within 4096 characters. Pinned in Tasks 5 and 15.
5. **Two presses at once.** A second "Fix with agent" press before the first returns, or a press while a refresh is in flight; a person expects exactly one workspace and a consistent panel. Pinned in Tasks 9 and 12.

## File Structure

```
package.json, bun.lock, biome.json      dev-only tooling: scripts, TypeScript, Node typings, Biome
tsconfig.json                           adds node to the generated Orca types
orca-plugin.json                        manifest
src/manifest.test.ts                    pins the manifest facts the code relies on
src/domain/queue.ts                     refs, queue standings, nextStanding, diffQueue, ready rule
src/domain/test-health.ts               verdicts, offer rules, quarantine reason, verdict merge
src/domain/fix-dispatch.ts              targets, no-duplicates rule, ending rule, slug, composeBrief
src/application/ports.ts                Result/Refusal, port interfaces, TrackingState, Notice
src/application/fakes.ts                in-memory fakes of every port (test support only)
src/application/connection.ts           connect (pasted token or CLI import), disconnect
src/application/watch-queue.ts          the refresh
src/application/queue-pull-request.ts   queue, dequeue (requeue is queue on a left row)
src/application/test-backlog.ts         backlog on demand, quarantine
src/application/dispatch-fix.ts         launch a fixing agent
src/adapters/node-exec.ts               real execFile behind the ExecFile type
src/adapters/mergify-http.ts            MergeQueue, TestHealth, TokenVerifier over fetch
src/adapters/local-cli.ts               PullRequestLocator and TokenImporter over execFile
src/adapters/orca/{credentials,tracking-store,workspaces,fix-agent-launcher,notifier,status-bar,settings}.ts
src/presentation/protocol.ts            request/post names and view-model types
src/presentation/presenter.ts           state → snapshot, status bar, notices, refusal wording
src/presentation/fixtures.ts            snapshots shared by panel tests and check scenarios
src/presentation/panel.tsx, panel.check.ts
src/worker.ts                           wire(orca, edge) + default activate + deactivate
```

Each source file has its test beside it (`*.test.ts`, `panel.test.tsx`). `src/adapters/orca/settings.ts` is one file more than the design lists: reading settings with defaults is logic, and `worker.ts` may hold none.

## Shared Contracts

Every task's Interfaces block refers here. A task creates the parts it names; signatures are final.

### Domain

```ts
// src/domain/queue.ts
export type RepositoryRef = { owner: string; name: string }
export type PullRequestRef = { repository: RepositoryRef; number: number }
export type PullRequestState = 'open' | 'draft' | 'merged' | 'closed'
export type ChecksProgress = { passed: number; total: number }
export type QueueEntry = { number: number; position: number; ahead: number | null; checks: ChecksProgress | null; estimatedMergeAt: number | null }
export type DepartureEvent = { number: number; at: number; merged: boolean; code: string; reason: string; batchId: string | null; failedChecks: string[] }
export type QueueStanding =
  | { kind: 'not-queued' }
  | { kind: 'requested'; at: number }
  | { kind: 'queued'; entry: QueueEntry }
  | { kind: 'merged' }
  | { kind: 'left'; at: number; code: string | null; reason: string | null; batchId: string | null; failedChecks: string[]; seen: boolean }
export type QueueObservation = { entry: QueueEntry | null; departure: DepartureEvent | null; state: PullRequestState; now: number }
export type QueueTransition = { key: string; kind: 'merged' } | { key: string; kind: 'left'; reason: string | null }
export const QUEUE_REQUEST_GRACE_MS = 300_000
export function repositoryKey(r: RepositoryRef): string                 // 'acme/api'
export function parseRepositoryKey(key: string): RepositoryRef | null
export function pullRequestKey(p: PullRequestRef): string               // 'acme/api#412'
export function nextStanding(previous: QueueStanding, seen: QueueObservation): QueueStanding
export function diffQueue(previous: Record<string, QueueStanding>, next: Record<string, QueueStanding>): QueueTransition[]
export function isReadyToQueue(state: PullRequestState, standing: QueueStanding): boolean

// src/domain/test-health.ts
export type Health = 'healthy' | 'flaky' | 'broken' | 'dormant'
export type Impact = 'low' | 'medium' | 'high'
export type TestVerdict = { testId: string; name: string; health: Health; impact: Impact | null; quarantined: boolean }
export type FailureSample = { exceptionType: string; message: string; count: number }
export type TestAvailability = 'available' | 'quarantine-not-in-plan' | 'not-set-up' | 'branch-not-tracked'
export type RowContext = 'failed-pull-request' | 'backlog'
export function offersQuarantine(v: TestVerdict): boolean
export function offersFix(v: TestVerdict, context: RowContext): boolean
export function mergeVerdicts(rows: readonly TestVerdict[]): TestVerdict[]
export function quarantineReason(fixBranch: string | null): string

// src/domain/fix-dispatch.ts
export type FixTarget =
  | { kind: 'test'; repository: RepositoryRef; testName: string; testId: string | null }
  | { kind: 'check'; pullRequest: PullRequestRef; checkName: string }
export type FixDispatch = { key: string; target: FixTarget; workspaceId: string; branch: string | null; startedAt: number; agentStarted: boolean }
export type BriefInput = { target: FixTarget; defaultBranch: string; verdict: { health: Health; impact: Impact | null } | null; failures: readonly FailureSample[] }
export const BRIEF_LIMIT = 4096
export function fixTargetKey(t: FixTarget): string
export function canDispatch(active: readonly FixDispatch[], target: FixTarget): boolean
export function hasEnded(d: FixDispatch, facts: { workspaceExists: boolean; health: Health | null }): boolean
export function testSlug(name: string): string
export function fixWorkspaceName(t: FixTarget): string
export function composeBrief(input: BriefInput): string
```

### Application

```ts
// src/application/ports.ts
export type RefusalCode =
  | 'not-connected' | 'credential-rejected' | 'secrets-unavailable' | 'invalid-token' | 'cli-missing' | 'cli-not-logged-in'
  | 'repository-inaccessible' | 'no-merge-queue' | 'already-queued' | 'queue-requested' | 'leaving-queue' | 'not-queueable'
  | 'not-queued' | 'pull-request-not-found' | 'command-restricted' | 'write-role-required' | 'configuration-invalid'
  | 'quarantine-not-in-plan' | 'test-engine-not-set-up' | 'branch-not-tracked' | 'already-quarantined' | 'ambiguous-test-name'
  | 'rate-limited' | 'unavailable' | 'unexpected-response' | 'no-pull-request' | 'no-workspace' | 'no-project'
  | 'no-default-branch' | 'duplicate-dispatch' | 'setup-failed' | 'brief-too-long' | 'host-unavailable' | 'unknown'
export type Refusal = { code: RefusalCode; detail: string | null; retryAfterMs?: number }
export type Result<T> = { ok: true; value: T } | { ok: false; refusal: Refusal }
export function ok<T>(value: T): Result<T>
export function refuse(code: RefusalCode, detail?: string | null, retryAfterMs?: number): Result<never>

export type QueueReading = { entries: QueueEntry[]; paused: boolean }
export type LocatedRepository = { repository: RepositoryRef; defaultBranch: string }      // '' when gh reports none
export type LocatedPullRequest = { number: number; state: PullRequestState; headBranch: string; baseBranch: string; url: string }
export type LocalWorkspace = { id: string; projectId: string | null; name: string; path: string; branch: string | null }  // id is the list id
export type LocalProject = { id: string; name: string; path: string }
export type LaunchedFix = { workspaceId: string; branch: string | null; agentStarted: boolean }
export type TrackedPullRequest = { ref: PullRequestRef; workspaceId: string; projectId: string | null; branch: string; url: string; state: PullRequestState; standing: QueueStanding; failedTests: TestVerdict[] }
export type TrackingState = { pullRequests: Record<string, TrackedPullRequest>; lastSeenAt: Record<string, number>; dispatches: FixDispatch[] }
export const EMPTY_TRACKING: TrackingState
export type Notice =
  | { kind: 'merged'; pullRequest: PullRequestRef; branch: string }
  | { kind: 'left'; pullRequest: PullRequestRef; branch: string; reason: string | null }
  | { kind: 'command'; command: 'queue' | 'dequeue'; result: Result<PullRequestRef> }
  | { kind: 'disconnect-refused'; refusal: Refusal }
export type PollIntervals = { activeMs: number; idleMs: number }

export interface MergeQueue {
  read(repository: RepositoryRef): Promise<Result<QueueReading>>
  departuresSince(repository: RepositoryRef, since: number): Promise<Result<DepartureEvent[]>>
  queue(pullRequest: PullRequestRef): Promise<Result<void>>
  dequeue(pullRequest: PullRequestRef): Promise<Result<void>>
}
export interface TestHealth {
  backlog(repository: RepositoryRef): Promise<Result<{ tests: TestVerdict[]; truncated: boolean }>>
  verdicts(repository: RepositoryRef, testNames: readonly string[]): Promise<Result<TestVerdict[]>>
  failedTests(repository: RepositoryRef, batchId: string): Promise<Result<string[]>>
  failures(repository: RepositoryRef, testId: string): Promise<Result<FailureSample[]>>
  quarantine(repository: RepositoryRef, testName: string, reason: string): Promise<Result<void>>
}
export interface TokenVerifier { verify(token: string): Promise<Result<{ login: string }>> }
export interface TokenImporter { importToken(): Promise<Result<string>> }
export interface PullRequestLocator {
  repository(path: string): Promise<Result<LocatedRepository | null>>          // null: not a GitHub repository
  pullRequest(path: string, branch: string, options?: { fresh?: boolean }): Promise<Result<LocatedPullRequest | null>>
  forget(): void
}
export interface Workspaces {
  // Refused with 'host-unavailable' when Orca does not answer: never an empty list, which means there are none.
  local(): Promise<Result<LocalWorkspace[]>>
  projects(): Promise<Result<LocalProject[]>>
  focused(): Promise<Result<LocalWorkspace | null>>
  open(workspaceId: string): Promise<Result<void>>
  subscribe(listener: () => void): () => void
}
export interface FixAgentLauncher { launch(request: { projectId: string; name: string; baseBranch: string; agent: string; brief: string }): Promise<Result<LaunchedFix>> }
export interface TrackingStore {
  load(): Promise<TrackingState>
  /** The only way to write. Changes run one at a time, each on the state the previous one left; returns what is now stored. A change that returns the state it was given writes nothing. Like load, rejects when the stored state cannot be read. */
  update(change: (latest: TrackingState) => TrackingState): Promise<TrackingState>
}
export interface Credentials { token(): Promise<string | null>; store(token: string): Promise<Result<void>>; clear(): Promise<Result<void>> }
export interface Notifier { notify(notice: Notice): Promise<void> }
export interface Clock { now(): number }
export type StatusBarModel = { text: string; tone: 'neutral' | 'danger'; tooltip: string }
export interface StatusBar { show(model: StatusBarModel): Promise<void> }

// src/application/connection.ts
export type Connection = { isConnected(): Promise<boolean>; connectWithToken(token: string): Promise<Result<void>>; connectWithCli(): Promise<Result<void>>; disconnect(): Promise<Result<void>> }
export function createConnection(deps: { credentials: Credentials; verifier: TokenVerifier; importer: TokenImporter; store: TrackingStore; refresh: () => Promise<void> }): Connection

// src/application/watch-queue.ts
export type RepositoryStatus = 'ok' | 'no-queue' | 'inaccessible' | 'failing'
export type WatchedRepository = { ref: RepositoryRef; defaultBranch: string; projectIds: string[]; status: RepositoryStatus; dueAt: number; failures: number }
export type WatchState = { connected: boolean; repositories: WatchedRepository[]; tracking: TrackingState; refreshedAt: number | null; problems: Refusal[] }
export type QueueWatch = {
  restore(): Promise<void>                       // credentials + stored tracking, no network, no CLI
  refresh(options?: { full?: boolean; repository?: RepositoryRef }): Promise<void>   // repository: read its queue now unless it is backing off
  state(): WatchState
  markSeen(): Promise<void>
  dismiss(key: string): Promise<void>
  nextDelayMs(): number
  subscribe(listener: (state: WatchState) => void): () => void
}
export function pollDelayMs(input: { baseMs: number; failures: number; retryAfterMs?: number }): number
export function createQueueWatch(deps: { credentials: Credentials; mergeQueue: MergeQueue; testHealth: TestHealth; locator: PullRequestLocator; workspaces: Workspaces; store: TrackingStore; notifier: Notifier; clock: Clock; intervals: () => Promise<PollIntervals>; credentialRejected: () => Promise<void> }): QueueWatch

// src/application/queue-pull-request.ts
export type QueueActions = { queue(key: string): Promise<Result<void>>; dequeue(key: string): Promise<Result<void>>; queueFocused(): Promise<void>; dequeueFocused(): Promise<void> }
export function createQueueActions(deps: { mergeQueue: MergeQueue; workspaces: Workspaces; store: TrackingStore; notifier: Notifier; clock: Clock; refresh: (repository: RepositoryRef) => Promise<void> }): QueueActions

// src/application/test-backlog.ts
export type BacklogView = { repository: RepositoryRef; availability: TestAvailability; tests: TestVerdict[]; truncated: boolean; problem: Refusal | null }
export type TestBacklog = { select(repository: RepositoryRef): Promise<void>; current(): BacklogView | null; quarantine(repository: RepositoryRef, testName: string): Promise<Result<void>>; reset(): void }
export function createTestBacklog(deps: { testHealth: TestHealth; store: TrackingStore; refresh: (repository: RepositoryRef) => Promise<void> }): TestBacklog

// src/application/dispatch-fix.ts
export type FixDispatcher = { dispatch(target: FixTarget, projectId: string | null): Promise<Result<FixDispatch>>; clear(key: string): Promise<void> }
export function createFixDispatcher(deps: { testHealth: TestHealth; launcher: FixAgentLauncher; workspaces: Workspaces; locator: PullRequestLocator; store: TrackingStore; clock: Clock; agent: () => Promise<string>; refresh: () => Promise<void> }): FixDispatcher
```

`src/application/fakes.ts` (test support): one factory per port (`fakeMergeQueue()`, `fakeTestHealth()`, `fakeVerifier()`, `fakeImporter()`, `fakeLocator()`, `fakeWorkspaces()`, `fakeLauncher()`, `fakeStore(initial?)`, `fakeCredentials(token?)`, `fakeNotifier()`, `fakeClock(start = 1_700_000_000_000)`). Each returns the port with every method a replaceable property defaulting to an empty success, plus `calls: { method: string; args: unknown[] }[]`. `fakeClock` adds `advance(ms)`, `fakeNotifier` adds `notices`, `fakeStore` adds `current()`, `fakeWorkspaces` adds `fire()` (calls subscribers). A task adds the factories it first needs.

### Adapters and edge

```ts
// src/adapters/node-exec.ts
export type ExecResult = { exitCode: number; stdout: string; stderr: string }
export type ExecFile = (file: string, args: readonly string[], options: { cwd?: string; timeoutMs: number }) => Promise<ExecResult>
export class ProgramMissingError extends Error {}
export class ExecTimeoutError extends Error {}
export const nodeExecFile: ExecFile

// src/adapters/mergify-http.ts
export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; redirect: 'error'; signal?: AbortSignal }) => Promise<{ status: number; headers: { get(name: string): string | null }; text(): Promise<string> }>
export function createMergifyClient(deps: { fetch: FetchLike; token: () => Promise<string | null> }): MergeQueue & TestHealth & TokenVerifier

// src/adapters/local-cli.ts
export function createLocalCli(deps: { execFile: ExecFile }): PullRequestLocator & TokenImporter

// src/adapters/orca/*.ts — each takes the worker API and returns its port
export function createCredentials(orca: OrcaWorkerApi): Credentials
export function createTrackingStore(orca: OrcaWorkerApi): TrackingStore
export function createWorkspaces(orca: OrcaWorkerApi): Workspaces
export function createFixAgentLauncher(orca: OrcaWorkerApi): FixAgentLauncher
export function createNotifier(orca: OrcaWorkerApi, format: (notice: Notice) => { title: string; body?: string }): Notifier
export function createStatusBar(orca: OrcaWorkerApi): StatusBar
export type PluginSettings = { intervals: PollIntervals; agent: string }
export function createSettings(orca: OrcaWorkerApi): { read(): Promise<PluginSettings> }

// src/worker.ts
export type Edge = { fetch: FetchLike; execFile: ExecFile; clock: Clock & { schedule(run: () => void, delayMs: number): () => void } }
export function wire(orca: OrcaWorkerApi, edge: Edge): void
export default function activate(orca: OrcaWorkerApi): void
export function deactivate(): void
```

### Presentation

```ts
// src/presentation/protocol.ts
export type ActionResult = { ok: true } | { ok: false; message: string }
export type FixState = { key: string; workspaceId: string } | null
export type TestRow = { key: string; repository: string; testName: string; testId: string | null; verdict: string; quarantined: boolean; canQuarantine: boolean; canFix: boolean; fix: FixState }
export type CheckRow = { key: string; name: string; canFix: boolean; fix: FixState }
export type QueueRow = { key: string; number: number; branch: string; url: string; projectId: string | null; kind: 'requested' | 'queued' | 'left'; summary: string; canDequeue: boolean; canRequeue: boolean; tests: TestRow[]; checks: CheckRow[] }
export type ReadyRow = { key: string; number: number; branch: string }
export type TestsSection = { repositories: string[]; selected: string | null; note: string | null; rows: TestRow[] }
export type Snapshot =
  | { status: 'disconnected' }
  | { status: 'connected'; queue: QueueRow[]; ready: ReadyRow[]; notes: string[]; unseenDepartures: number; tests: TestsSection }
export type FixRequest =
  | { kind: 'test'; repository: string; testName: string; testId: string | null; projectId: string | null }
  | { kind: 'check'; pullRequest: string; checkName: string; projectId: string | null }
declare module 'orca' {
  interface PluginRequests {
    'state.get': { output: Snapshot }
    'connection.useCli': { output: ActionResult }
    'connection.saveToken': { input: { token: string }; output: ActionResult }
    'queue.add': { input: { pullRequest: string }; output: ActionResult }       // Queue and Requeue
    'queue.remove': { input: { pullRequest: string }; output: ActionResult }
    'departure.dismiss': { input: { pullRequest: string }; output: ActionResult }
    'backlog.select': { input: { repository: string }; output: ActionResult }
    'test.quarantine': { input: { repository: string; testName: string }; output: ActionResult }
    'fix.dispatch': { input: FixRequest; output: ActionResult }
    'fix.clear': { input: { key: string }; output: ActionResult }
    'fix.open': { input: { workspaceId: string }; output: ActionResult }
    'refresh': { output: ActionResult }
  }
  interface PluginPanelEvents { 'state.changed': Snapshot }
}

// src/presentation/presenter.ts
export type PresenterInput = { watch: WatchState; backlog: BacklogView | null; now: number }
export function present(input: PresenterInput): Snapshot
export function presentStatusBar(input: PresenterInput): StatusBarModel
export function presentNotice(notice: Notice): { title: string; body?: string }
export function describeRefusal(refusal: Refusal): string
export function toActionResult(result: Result<unknown>): ActionResult
```

---

### Task 1: The real execFile edge
**Risk:** normal

**Files:**
- Create: `src/adapters/node-exec.ts`
- Test: `src/adapters/node-exec.test.ts`

**Interfaces:**
- Consumes: the installed tooling. `package.json`, `bun.lock`, `tsconfig.json` and `biome.json` already provide TypeScript, the Node typings and the linter; do not change them or install anything.
- Produces: `ExecResult`, `ExecFile`, `ProgramMissingError`, `ExecTimeoutError`, `nodeExecFile` (Shared Contracts, Adapters and edge). Node built-in types resolve under `bun run typecheck` for every later task.

- [ ] **Step 1: Write the failing test** in `src/adapters/node-exec.test.ts` (imports `assert`, `test` from `orca/testing`, `process` from `node:process`):

```ts
test('resolves with the exit code and both streams, without a shell', async () => {
  const r = await nodeExecFile(process.execPath, ['-e', 'process.stdout.write("out");process.stderr.write("err");process.exit(3)'], { timeoutMs: 5000 })
  assert.deepEqual(r, { exitCode: 3, stdout: 'out', stderr: 'err' })
})
test('runs in the given directory', async () => {
  const r = await nodeExecFile(process.execPath, ['-e', 'process.stdout.write(process.cwd())'], { cwd: '/', timeoutMs: 5000 })
  assert.equal(r.stdout, '/')
})
test('rejects with ProgramMissingError when the program does not exist', async () => {
  await assert.rejects(nodeExecFile('no-such-program-for-orca-mergify', [], { timeoutMs: 5000 }), (e) => e instanceof ProgramMissingError)
})
test('rejects with ExecTimeoutError, carrying no output, when the program outlives the timeout', async () => {
  await assert.rejects(nodeExecFile(process.execPath, ['-e', 'process.stdout.write("mut_test_0000");setTimeout(()=>{},10000)'], { timeoutMs: 200 }),
    (e) => e instanceof ExecTimeoutError && !JSON.stringify({ ...e, m: (e as Error).message }).includes('mut_test_0000'))
})
```

- [ ] **Step 2: Run the tests; see them fail for the right reason**

Run: `bun run test` — Expected: the four new tests FAIL (after stubbing, with `not implemented`); the scaffold tests pass.

- [ ] **Step 3: Implement `nodeExecFile`** with `execFile` from `node:child_process`: no shell, `maxBuffer` 1 MiB, `timeout` from `timeoutMs`, `windowsHide: true`. A non-zero exit resolves; `ENOENT` rejects with `ProgramMissingError`; a timeout kill rejects with `ExecTimeoutError`. Both error classes are constructed with a fixed message and nothing from the child (no stdout, stderr or argv).

- [ ] **Step 4: Run the gate.** `bun run test` → all pass. `bun run typecheck` and `bun run lint` → exit 0.

- [ ] **Step 5: Commit**

```bash
git add src/adapters/node-exec.ts src/adapters/node-exec.test.ts
git commit -m "feat: add the execFile edge"
```

### Task 2: Manifest groundwork
**Risk:** normal

**Files:**
- Modify: `orca-plugin.json`
- Test: `src/manifest.test.ts`

**Interfaces:**
- Consumes: Node typings (Task 1).
- Produces: capabilities, settings and events that later mock-host tests get by default. Setting keys: `activePollSeconds`, `idlePollSeconds`, `fixAgent`.

- [ ] **Step 1: Write the failing test** `src/manifest.test.ts`, reading `orca-plugin.json` with `readFileSync(join(process.cwd(), 'orca-plugin.json'), 'utf8')`:

```ts
test('floors Orca at the first version with workspace:create', () => assert.equal(m.engines.orca, '>=1.4.259'))
test('asks for exactly the capabilities the design lists', () => assert.deepEqual(m.capabilities.map((c) => c.kind).sort(),
  ['agent:launch', 'notifications:show', 'secrets:own', 'settings:own', 'storage:own', 'workspace:create', 'workspace:read', 'workspace:write']))
test('subscribes to the three workspace events', () => assert.deepEqual(m.contributes.events, [{ on: 'workspace.created' }, { on: 'workspace.removed' }, { on: 'workspace.changed' }]))
test('declares poll intervals and the fixing agent as settings', () => assert.deepEqual(
  m.contributes.settings.map((s) => [s.key, s.type, s.default, s.minimum, s.maximum]),
  [['activePollSeconds', 'integer', 30, 10, 600], ['idlePollSeconds', 'integer', 300, 60, 3600], ['fixAgent', 'string', 'claude', undefined, undefined]]))
```

- [ ] **Step 2: Run `bun run test`** — Expected: the four manifest tests FAIL on their assertions (`'>=1.4.246'` is not `'>=1.4.259'`, and so on).

- [ ] **Step 3: Edit `orca-plugin.json`:** set `engines.orca` to `>=1.4.259`; set `description` to `Queue pull requests, watch the merge queue and fix flaky tests with Mergify.`; replace `capabilities` with the eight kinds above as `{ "kind": … }` objects; add to `contributes`:

```json
"settings": [
  { "key": "activePollSeconds", "title": "Poll interval while a pull request is queued (seconds)", "type": "integer", "default": 30, "minimum": 10, "maximum": 600 },
  { "key": "idlePollSeconds", "title": "Poll interval otherwise (seconds)", "type": "integer", "default": 300, "minimum": 60, "maximum": 3600 },
  { "key": "fixAgent", "title": "Agent that fixes tests", "type": "string", "default": "claude", "enum": ["claude", "codex", "gemini", "opencode", "cursor", "copilot"] }
],
"events": [{ "on": "workspace.created" }, { "on": "workspace.removed" }, { "on": "workspace.changed" }]
```

Leave `panels` untouched (the entry moves in Task 26); commands and the status bar item arrive in Task 27. Unknown keys are refused, so add nothing else.

- [ ] **Step 4: Run the gate**, including `orca plugin validate .` → `ok` and `orca plugin check .` → the two scaffold scenarios render.

- [ ] **Step 5: Commit**

```bash
git add orca-plugin.json src/manifest.test.ts
git commit -m "chore: declare capabilities, settings and events in the manifest"
```

### Task 3: Domain — queue standings and transitions
**Risk:** normal

**Files:**
- Create: `src/domain/queue.ts`
- Test: `src/domain/queue.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces: everything under `src/domain/queue.ts` in Shared Contracts.

- [ ] **Step 1: Write the failing tests for keys and `nextStanding`.** Helpers in the test file: `entry = { number: 412, position: 1, ahead: null, checks: { passed: 45, total: 67 }, estimatedMergeAt: 2000 }`, `left = (at, seen = false) => ({ kind: 'left', at, code: 'CHECKS_FAILED', reason: 'checks failed', batchId: 'b-1', failedChecks: ['ci / test'], seen })`, `dep = (at, merged) => ({ number: 412, at, merged, code: merged ? 'PR_MERGED' : 'CHECKS_FAILED', reason: 'checks failed', batchId: 'b-1', failedChecks: ['ci / test'] })`, `see = (o) => ({ entry: null, departure: null, state: 'open', now: 10_000, ...o })`.

```ts
test('keys', () => {
  assert.equal(repositoryKey({ owner: 'acme', name: 'api' }), 'acme/api')
  assert.equal(pullRequestKey({ repository: { owner: 'acme', name: 'api' }, number: 412 }), 'acme/api#412')
  assert.deepEqual(parseRepositoryKey('acme/api'), { owner: 'acme', name: 'api' })
  for (const bad of ['acme', 'acme/', '/api', 'a/b/c', '']) assert.equal(parseRepositoryKey(bad), null)
})
// nextStanding is a table: [name, previous, observation, expected]
const cases = [
  ['an entry always wins', left(5), see({ entry, departure: dep(9, false) }), { kind: 'queued', entry }],
  ['a merged departure', { kind: 'queued', entry }, see({ departure: dep(9, true) }), { kind: 'merged' }],
  ['an unmerged departure', { kind: 'queued', entry }, see({ departure: dep(9, false) }), left(9)],
  ['the same departure again keeps seen', left(9, true), see({ departure: dep(9, false) }), left(9, true)],
  ['a newer departure resets seen', left(9, true), see({ departure: dep(12, false) }), left(12)],
  ['a departure older than the request is ignored', { kind: 'requested', at: 9_900 }, see({ departure: dep(9_000, false) }), { kind: 'requested', at: 9_900 }],
  ['merged on GitHub with no event', { kind: 'queued', entry }, see({ state: 'merged' }), { kind: 'merged' }],
  ['a left row stays until closed', left(9, true), see({}), left(9, true)],
  ['a left row goes when closed', left(9), see({ state: 'closed' }), { kind: 'not-queued' }],
  ['a request waits within the grace period', { kind: 'requested', at: 10_000 - 299_999 }, see({}), { kind: 'requested', at: 10_000 - 299_999 }],
  ['a request lapses after the grace period', { kind: 'requested', at: 10_000 - 300_000 }, see({}), { kind: 'not-queued' }],
  ['gone from the queue with no record', { kind: 'queued', entry }, see({}), { kind: 'left', at: 10_000, code: null, reason: null, batchId: null, failedChecks: [], seen: false }],
  ['gone from the queue and closed', { kind: 'queued', entry }, see({ state: 'closed' }), { kind: 'not-queued' }],
  ['merged stays merged', { kind: 'merged' }, see({}), { kind: 'merged' }],
  ['nothing happening', { kind: 'not-queued' }, see({}), { kind: 'not-queued' }]
]
for (const [name, previous, observed, expected] of cases) test(`nextStanding: ${name}`, () => assert.deepEqual(nextStanding(previous, observed), expected))
```

- [ ] **Step 2: Run `bun run test`** — Expected: FAIL, each case on its `deepEqual`.

- [ ] **Step 3: Implement the types, keys and `nextStanding`.** The rule order is the order of the table: entry; departure (ignored when older than a `requested.at`; merged → `merged`; same `at` as a current `left` → unchanged; otherwise a new unseen `left` copied from the event); GitHub state `merged`; then by previous kind as the last seven rows say.

- [ ] **Step 4: Run `bun run test`** — Expected: PASS.

- [ ] **Step 5: Write the failing tests for `diffQueue` and `isReadyToQueue`.**

```ts
const k = 'acme/api#412'
const diffs = [
  ['queued → merged notifies', { [k]: { kind: 'queued', entry } }, { [k]: { kind: 'merged' } }, [{ key: k, kind: 'merged' }]],
  ['requested → merged notifies', { [k]: { kind: 'requested', at: 1 } }, { [k]: { kind: 'merged' } }, [{ key: k, kind: 'merged' }]],
  ['merged → merged is silent', { [k]: { kind: 'merged' } }, { [k]: { kind: 'merged' } }, []],
  ['first sight of a merged pull request is silent', {}, { [k]: { kind: 'merged' } }, []],
  ['queued → left notifies with the reason', { [k]: { kind: 'queued', entry } }, { [k]: left(9) }, [{ key: k, kind: 'left', reason: 'checks failed' }]],
  ['first sight of a left pull request notifies', {}, { [k]: left(9) }, [{ key: k, kind: 'left', reason: 'checks failed' }]],
  ['the same departure is silent, seen or not', { [k]: left(9) }, { [k]: left(9, true) }, []],
  ['a later departure notifies again', { [k]: left(9, true) }, { [k]: left(12) }, [{ key: k, kind: 'left', reason: 'checks failed' }]],
  ['entering the queue is silent', { [k]: { kind: 'not-queued' } }, { [k]: { kind: 'queued', entry } }, []],
  ['a pull request that vanished is silent', { [k]: { kind: 'queued', entry } }, {}, []]
]
for (const [name, previous, next, expected] of diffs) test(`diffQueue: ${name}`, () => assert.deepEqual(diffQueue(previous, next), expected))
test('ready to queue: open and not queued only', () => {
  assert.equal(isReadyToQueue('open', { kind: 'not-queued' }), true)
  for (const state of ['draft', 'merged', 'closed']) assert.equal(isReadyToQueue(state, { kind: 'not-queued' }), false)
  for (const standing of [{ kind: 'requested', at: 1 }, { kind: 'queued', entry }, { kind: 'merged' }, left(9)]) assert.equal(isReadyToQueue('open', standing), false)
})
```

- [ ] **Step 6: Run `bun run test`** — Expected: FAIL on the new assertions.
- [ ] **Step 7: Implement `diffQueue`** (iterate `next` in key order; the table is the specification) **and `isReadyToQueue`.**
- [ ] **Step 8: Run the gate.**
- [ ] **Step 9: Commit**

```bash
git add src/domain/queue.ts src/domain/queue.test.ts
git commit -m "feat(domain): model queue standings and their transitions"
```

### Task 4: Domain — test health
**Risk:** normal

**Files:**
- Create: `src/domain/test-health.ts`
- Test: `src/domain/test-health.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces: everything under `src/domain/test-health.ts` in Shared Contracts.

- [ ] **Step 1: Write the failing tests.** `v = (o) => ({ testId: 't-1', name: 'test_login_timeout', health: 'flaky', impact: 'high', quarantined: false, ...o })`.

```ts
test('Quarantine is offered for flaky and broken tests that are not quarantined', () => {
  assert.equal(offersQuarantine(v({})), true)
  assert.equal(offersQuarantine(v({ health: 'broken', impact: null })), true)
  assert.equal(offersQuarantine(v({ quarantined: true })), false)
  for (const health of ['healthy', 'dormant']) assert.equal(offersQuarantine(v({ health })), false)
})
test('Fix is offered for flaky tests on a failed pull request, and for flaky and broken ones in the backlog', () => {
  assert.equal(offersFix(v({}), 'failed-pull-request'), true)
  assert.equal(offersFix(v({ health: 'broken' }), 'failed-pull-request'), false)
  assert.equal(offersFix(v({ health: 'broken' }), 'backlog'), true)
  assert.equal(offersFix(v({ quarantined: true }), 'backlog'), true)        // quarantine does not fix the fault
  for (const health of ['healthy', 'dormant']) assert.equal(offersFix(v({ health }), 'backlog'), false)
})
test('rows of one test merge to its worst health, highest impact and any quarantine, in first-seen order', () => {
  assert.deepEqual(mergeVerdicts([
    v({ health: 'flaky', impact: 'low' }), v({ testId: 't-2', name: 'test_invoice_totals', health: 'broken', impact: null }),
    v({ health: 'broken', impact: 'high', quarantined: true }), v({ health: 'healthy', impact: 'medium' })
  ]), [v({ health: 'broken', impact: 'high', quarantined: true }), v({ testId: 't-2', name: 'test_invoice_totals', health: 'broken', impact: null })])
})
test('the quarantine reason names the plugin and the fix branch when there is one', () => {
  assert.equal(quarantineReason(null), 'Quarantined from the Mergify plugin for Orca.')
  assert.equal(quarantineReason('fix/flaky-test-login-timeout'), 'Quarantined from the Mergify plugin for Orca; a fix is in progress on fix/flaky-test-login-timeout.')
})
```

- [ ] **Step 2: Run `bun run test`** — Expected: FAIL on these assertions.
- [ ] **Step 3: Implement.** `mergeVerdicts` groups by `testId`; health precedence `broken > flaky > dormant > healthy`; impact precedence `high > medium > low > null`. It aggregates Mergify's verdicts and decides nothing about flakiness.
- [ ] **Step 4: Run the gate.**
- [ ] **Step 5: Commit**

```bash
git add src/domain/test-health.ts src/domain/test-health.test.ts
git commit -m "feat(domain): model test verdicts and the offer rules"
```

### Task 5: Domain — fix dispatch and the brief
**Risk:** normal

**Files:**
- Create: `src/domain/fix-dispatch.ts`
- Test: `src/domain/fix-dispatch.test.ts`

**Interfaces:**
- Consumes: `RepositoryRef`, `PullRequestRef`, `repositoryKey`, `pullRequestKey` (Task 3); `Health`, `Impact`, `FailureSample` (Task 4).
- Produces: everything under `src/domain/fix-dispatch.ts` in Shared Contracts.

- [ ] **Step 1: Write the failing tests.** `repo = { owner: 'acme', name: 'api' }`, `t = { kind: 'test', repository: repo, testName: 'test_login_timeout', testId: 't-1' }`, `c = { kind: 'check', pullRequest: { repository: repo, number: 409 }, checkName: 'build / lint' }`, `d = (target) => ({ key: fixTargetKey(target), target, workspaceId: 'identity:ws-fix', branch: 'fix/flaky-test-login-timeout', startedAt: 1, agentStarted: true })`.

```ts
test('keys: a test by repository and name, a check by pull request and name', () => {
  assert.equal(fixTargetKey(t), 'test:acme/api:test_login_timeout')
  assert.equal(fixTargetKey({ ...t, testId: null }), 'test:acme/api:test_login_timeout')
  assert.equal(fixTargetKey(c), 'check:acme/api#409:build / lint')
})
test('no two agents at the same target', () => {
  assert.equal(canDispatch([], t), true)
  assert.equal(canDispatch([d(t)], t), false)
  assert.equal(canDispatch([d(t)], c), true)
  assert.equal(canDispatch([d(t)], { ...t, repository: { owner: 'acme', name: 'web' } }), true)
})
test('a record ends when its workspace is gone or Mergify calls the test healthy', () => {
  assert.equal(hasEnded(d(t), { workspaceExists: true, health: 'flaky' }), false)
  assert.equal(hasEnded(d(t), { workspaceExists: true, health: null }), false)
  assert.equal(hasEnded(d(t), { workspaceExists: false, health: 'flaky' }), true)
  assert.equal(hasEnded(d(t), { workspaceExists: true, health: 'healthy' }), true)
})
test('slugs are lower-case, hyphenated, at most 40 characters, never empty', () => {
  assert.equal(testSlug('test_login_timeout'), 'test-login-timeout')
  assert.equal(testSlug('tests/auth/test_login.py::TestLogin::test_timeout[chrome 120]'), 'tests-auth-test-login-py-testlogin-test')
  assert.equal(testSlug('  ___  '), 'test')
  assert.equal(testSlug('x'.repeat(300)).length, 40)
  assert.equal(fixWorkspaceName(t), 'fix-flaky-test-login-timeout')
  assert.equal(fixWorkspaceName(c), 'fix-flaky-build-lint')
})
test('the brief for a test names it, relays the verdict and samples, and sets the rules', () => {
  const brief = composeBrief({ target: t, defaultBranch: 'main', verdict: { health: 'flaky', impact: 'high' },
    failures: [{ exceptionType: 'TimeoutError', message: 'login took 31s', count: 14 }] })
  for (const part of ['test_login_timeout', 'acme/api', 'flaky', 'high impact', 'TimeoutError', 'login took 31s', '14', 'root cause',
    'retries', 'skip', 'sleep', 'repeated runs', 'pull request', 'main', 'mergify']) assert.ok(brief.includes(part), part)
})
test('the brief for a check names the pull request and the check', () => {
  const brief = composeBrief({ target: c, defaultBranch: 'main', verdict: null, failures: [] })
  assert.ok(brief.includes('#409') && brief.includes('build / lint'))
})
test('the brief never exceeds the limit, however long the name or the samples', () => {
  const failures = Array.from({ length: 50 }, (_, i) => ({ exceptionType: `E${i}`, message: 'm'.repeat(2000), count: i }))
  const brief = composeBrief({ target: { ...t, testName: 'n'.repeat(3000) }, defaultBranch: 'main', verdict: { health: 'broken', impact: null }, failures })
  assert.ok(brief.length <= BRIEF_LIMIT)
  assert.ok(brief.includes('root cause') && brief.includes('pull request'))     // the rules survive truncation
})
test('composeBrief takes no credential', () => assert.equal(composeBrief.length, 1))
```

- [ ] **Step 2: Run `bun run test`** — Expected: FAIL on these assertions.

- [ ] **Step 3: Implement.** `testSlug`: lower-case, runs of non `[a-z0-9]` become one `-`, trim `-`, cut to 40, trim `-` again, `'test'` when empty. `composeBrief` builds four parts in this order and budget: (a) the task line, with the test or check name cut to 300 characters; (b) the verdict line `Mergify classes it as <health>[, <impact> impact]`, omitted when `verdict` is null; (c) the fixed rules, never truncated; (d) failure samples, most frequent first, each message cut to 300 characters, dropped from the end until the whole fits `BRIEF_LIMIT`. Fixed rules text:

```
Find and fix the root cause. Do not add retries, skips or sleeps, and do not quarantine or delete the test.
Prove the fix with repeated runs of the test (at least 20 consecutive passes), and say how you ran them.
Work on this branch, which starts from <defaultBranch>, and open a pull request when the fix is proven.
To check the test's health from the terminal, use the `mergify` CLI: `mergify ci --help` lists its test commands.
```

- [ ] **Step 4: Run the gate.**
- [ ] **Step 5: Commit**

```bash
git add src/domain/fix-dispatch.ts src/domain/fix-dispatch.test.ts
git commit -m "feat(domain): model fix dispatch and compose the agent brief"
```

### Task 6: Application — connection and token import
**Risk:** high

**Files:**
- Create: `src/application/ports.ts`, `src/application/fakes.ts`, `src/application/connection.ts`
- Test: `src/application/connection.test.ts`

**Interfaces:**
- Consumes: domain types (Tasks 3–5).
- Produces: the whole of `src/application/ports.ts` as written in Shared Contracts (types only, written once here so every later task shares one file), `ok`, `refuse`, `EMPTY_TRACKING`; `fakeCredentials`, `fakeVerifier`, `fakeImporter`, `fakeStore`; `Connection`, `createConnection`.

- [ ] **Step 1: Write the failing tests.** `make(over)` builds `createConnection` from fakes plus `refreshes = 0` counted by `refresh`. `verifier.verify` defaults to `ok({ login: 'octo-dev' })`.

```ts
test('a pasted token is verified with Mergify before it is stored, then a refresh runs', async () => {
  const { connection, credentials, verifier, refreshes } = make()
  assert.deepEqual(await connection.connectWithToken('  mut_test_0000\n'), ok(undefined))
  assert.deepEqual(verifier.calls.map((c) => c.args), [['mut_test_0000']])
  assert.equal(await credentials.token(), 'mut_test_0000')
  assert.equal(refreshes(), 1)
})
test('a token Mergify refuses is never stored', async () => {
  const { connection, credentials, refreshes } = make({ verify: async () => refuse('credential-rejected') })
  assert.equal((await connection.connectWithToken('mut_test_0000')).ok, false)
  assert.equal(await credentials.token(), null); assert.equal(refreshes(), 0)
})
test('an unverifiable token (Mergify unreachable) is not stored either', async () => {
  const { connection, credentials } = make({ verify: async () => refuse('unavailable') })
  assert.deepEqual(await connection.connectWithToken('mut_test_0000'), refuse('unavailable'))
  assert.equal(await credentials.token(), null)
})
for (const bad of ['', '   ', 'ghp_notmergify', 'mut_', 'mut_has space', 'mut_a\nmut_b'])
  test(`refuses ${JSON.stringify(bad)} as invalid without calling Mergify`, async () => {
    const { connection, verifier } = make()
    assert.deepEqual(await connection.connectWithToken(bad), refuse('invalid-token'))
    assert.equal(verifier.calls.length, 0)
  })
test('a refusal never echoes the token', async () => {
  const { connection } = make({ verify: async () => refuse('credential-rejected', 'Forbidden') })
  assert.ok(!JSON.stringify(await connection.connectWithToken('mut_test_0000')).includes('mut_test_0000'))
})
test('the CLI import goes through the same verification', async () => {
  const { connection, credentials, verifier } = make({ importToken: async () => ok('mut_test_0000') })
  assert.deepEqual(await connection.connectWithCli(), ok(undefined))
  assert.equal(verifier.calls.length, 1); assert.equal(await credentials.token(), 'mut_test_0000')
})
test('a failed CLI import is relayed and stores nothing', async () => {
  const { connection, credentials } = make({ importToken: async () => refuse('cli-not-logged-in') })
  assert.deepEqual(await connection.connectWithCli(), refuse('cli-not-logged-in')); assert.equal(await credentials.token(), null)
})
test('a secrets store that cannot protect the token refuses the connection', async () => {
  const { connection } = make({ store: async () => refuse('secrets-unavailable') })
  assert.deepEqual(await connection.connectWithToken('mut_test_0000'), refuse('secrets-unavailable'))
})
test('disconnect clears the token and every tracked fact of that account, then refreshes', async () => {
  const { connection, credentials, store, refreshes } = make({ token: 'mut_test_0000', tracking: { ...EMPTY_TRACKING, lastSeenAt: { 'acme/api': 5 } } })
  await connection.disconnect()
  assert.equal(await credentials.token(), null); assert.deepEqual(store.current(), EMPTY_TRACKING); assert.equal(refreshes(), 1)
})
test('connecting replaces a previous account and drops what was tracked for it', async () => {
  const { connection, store } = make({ token: 'mut_old_0000', tracking: { ...EMPTY_TRACKING, lastSeenAt: { 'acme/api': 5 } } })
  await connection.connectWithToken('mut_test_0000'); assert.deepEqual(store.current(), EMPTY_TRACKING)
})
test('isConnected reflects the stored token', async () => {
  assert.equal(await make().connection.isConnected(), false); assert.equal(await make({ token: 'mut_test_0000' }).connection.isConnected(), true)
})
```

- [ ] **Step 2: Run `bun run test`** — Expected: FAIL on these assertions.
- [ ] **Step 3: Write `ports.ts`** (Shared Contracts, verbatim) **and the four fakes.**
- [ ] **Step 4: Implement `createConnection`.** A valid token is one line, has no whitespace, starts with `mut_` and has at least one character after it. Order on connect: validate → verify → `credentials.store` → `store.update(() => EMPTY_TRACKING)` → `refresh`; any refusal stops and is returned unchanged. `disconnect`: `credentials.clear` → `store.update(() => EMPTY_TRACKING)` → `refresh`.
- [ ] **Step 5: Run the gate.**
- [ ] **Step 6: Commit**

```bash
git add src/application/ports.ts src/application/fakes.ts src/application/connection.ts src/application/connection.test.ts
git commit -m "feat(application): connect with a verified token and disconnect cleanly"
```

### Task 7: Application — locate tracked pull requests
**Risk:** normal

**Files:**
- Create: `src/application/watch-queue.ts`
- Modify: `src/application/fakes.ts`
- Test: `src/application/watch-queue.test.ts`

**Interfaces:**
- Consumes: ports and fakes (Task 6); `repositoryKey`, `pullRequestKey` (Task 3).
- Produces: `WatchState`, `WatchedRepository`, `RepositoryStatus`, `QueueWatch`, `createQueueWatch` with `restore`, `state`, `subscribe` and the discovery half of `refresh`. Adds `fakeWorkspaces`, `fakeLocator`, `fakeMergeQueue`, `fakeTestHealth`, `fakeNotifier`, `fakeClock`. A shared `harness(over)` exported from the test file's sibling `src/application/watch-harness.ts` (test support) builds a watch over fakes with: one project `p-api` at `/work/api`; workspaces `identity:ws-412` (`/work/api-cache`, `fix/cache-eviction`) and `identity:ws-418` (`/work/api-deps`, `chore/bump-deps`); `locator.repository` → `acme/api`, default branch `main`; `locator.pullRequest` → open `#412`/`#418` by branch; `mergeQueue.read` → `ok({ entries: [], paused: false })`; token `mut_test_0000`; intervals `{ activeMs: 30_000, idleMs: 300_000 }`. Tasks 8–12 reuse it.

- [ ] **Step 1: Write the failing tests.**

```ts
test('without a token a refresh is inert: no host, CLI or network call', async () => {
  const h = harness({ token: null }); await h.watch.refresh()
  assert.equal(h.watch.state().connected, false)
  assert.deepEqual([h.workspaces.calls, h.locator.calls, h.mergeQueue.calls].map((c) => c.length), [0, 0, 0])
})
test('restore reads the token and the stored tracking without touching anything else', async () => {
  const h = harness({ tracking: stored412Left }); await h.watch.restore()
  assert.equal(h.watch.state().connected, true); assert.deepEqual(h.watch.state().tracking, stored412Left)
  assert.deepEqual([h.workspaces.calls, h.locator.calls, h.mergeQueue.calls].map((c) => c.length), [0, 0, 0])
})
test('tracks the pull request of each local workspace branch', async () => {
  const h = harness(); await h.watch.refresh()
  const tracked = h.watch.state().tracking.pullRequests
  assert.deepEqual(Object.keys(tracked).sort(), ['acme/api#412', 'acme/api#418'])
  assert.deepEqual({ ...tracked['acme/api#412'], standing: undefined, failedTests: undefined },
    { ref: { repository: { owner: 'acme', name: 'api' }, number: 412 }, workspaceId: 'identity:ws-412', projectId: 'p-api', branch: 'fix/cache-eviction',
      url: 'https://github.com/acme/api/pull/412', state: 'open', standing: undefined, failedTests: undefined })
})
test('covers each repository once, with its default branch and projects', async () => {
  const h = harness(); await h.watch.refresh()
  assert.deepEqual(h.watch.state().repositories.map((r) => [repositoryKey(r.ref), r.defaultBranch, r.projectIds, r.status]), [['acme/api', 'main', ['p-api'], 'ok']])
  assert.equal(h.mergeQueue.calls.filter((c) => c.method === 'read').length, 1)
})
test('one odd workspace does not stop the others', async () => {
  const h = harness({ workspaces: [ws412, { ...ws418, branch: null }, wsNotGitHub, wsGhFails] })
  // locator: wsNotGitHub → ok(null) repository; wsGhFails → refuse('cli-not-logged-in') on pullRequest
  await h.watch.refresh()
  assert.deepEqual(Object.keys(h.watch.state().tracking.pullRequests), ['acme/api#412'])
  assert.deepEqual(h.watch.state().problems.map((p) => p.code), ['cli-not-logged-in'])
})
test('a missing gh is reported once, not once per workspace', async () => {
  const h = harness({ locatorRefusal: 'cli-missing' }); await h.watch.refresh()
  assert.deepEqual(h.watch.state().problems.map((p) => p.code), ['cli-missing'])
})
test('a workspace without a pull request is simply not tracked', async () => {
  const h = harness({ pullRequests: { 'fix/cache-eviction': null } }); await h.watch.refresh()
  assert.deepEqual(Object.keys(h.watch.state().tracking.pullRequests), ['acme/api#418'])
})
test('a pull request whose workspace is gone is dropped unless its row is a left row', async () => {
  const h = harness({ tracking: stored412LeftAnd415Queued, workspaces: [] }); await h.watch.refresh()
  assert.deepEqual(Object.keys(h.watch.state().tracking.pullRequests), ['acme/api#412'])
})
test('a full refresh forgets the locator cache; a plain one does not', async () => {
  const h = harness(); await h.watch.refresh(); assert.equal(h.locator.calls.filter((c) => c.method === 'forget').length, 0)
  await h.watch.refresh({ full: true }); assert.equal(h.locator.calls.filter((c) => c.method === 'forget').length, 1)
})
test('subscribers hear each completed refresh and the tracking is saved', async () => {
  const h = harness(); const heard: number[] = []; h.watch.subscribe((s) => heard.push(Object.keys(s.tracking.pullRequests).length))
  await h.watch.refresh(); assert.deepEqual(heard, [2]); assert.deepEqual(h.store.current(), h.watch.state().tracking)
})
```

- [ ] **Step 2: Run `bun run test`** — Expected: FAIL on these assertions.

- [ ] **Step 3: Implement discovery in `createQueueWatch`.** `refresh` in this task: read the token (absent → `connected: false`, stop); load the store; on `full`, `locator.forget()`; `workspaces.local()` and `workspaces.projects()`; `locator.repository(path)` once per distinct project path and workspace path; for each workspace with a branch and a located repository, `locator.pullRequest(path, branch)`; build `TrackedPullRequest` rows (new rows start `{ kind: 'not-queued' }`, `failedTests: []`; existing rows keep their standing); read each repository's queue with `mergeQueue.read` (the result is used from Task 8); drop rows whose workspace is no longer listed unless their standing is `left`; collect distinct refusals by code into `problems`; save; notify subscribers. No knowledge of Orca, `gh` or HTTP appears here.

- [ ] **Step 4: Run the gate.**
- [ ] **Step 5: Commit**

```bash
git add src/application/watch-queue.ts src/application/watch-queue.test.ts src/application/watch-harness.ts src/application/fakes.ts
git commit -m "feat(application): locate the pull requests of local workspaces"
```

### Task 7a: Application — atomic tracking updates
**Risk:** high

Approved change to a shared contract. `TrackingStore` had `load` and `save`, so two writers could overwrite each other: a refresh loads, spends seconds on `gh` and Mergify, then saves over a dismiss, a seen mark, a queue request, a fix dispatch or a disconnect made meanwhile. **Task 8's code is already on the branch** (commits `8ade213` and `ee50d05`): this task changes the code as it stands, `markSeen` and `dismiss` included.

**Files:**
- Modify: `src/application/ports.ts`, `src/application/fakes.ts`, `src/application/connection.ts`, `src/application/watch-queue.ts`
- Test: `src/application/connection.test.ts`, `src/application/watch-queue.test.ts`

**Interfaces:**
- Consumes: Tasks 6–8 as committed.
- Produces: `TrackingStore.update` (Shared Contracts) in place of `save`; `fakeStore` implements it; a refresh that never undoes a change made while it ran.

**The merge rule.** When a refresh has its results it applies them inside one `store.update`, to the latest state, not to the state it loaded:
- A row's standing and failed tests come from the refresh, unless the stored standing is no longer the one the refresh loaded; then the stored standing and failed tests win, and only the located facts (`url`, `state`, workspace, project, branch) come from the refresh.
- `lastSeenAt` for a repository advances only when none of its rows kept a stored standing, so a departure that was not applied is read again.
- `dispatches` are the latest ones, less those the refresh found ended.
- A notice is sent only for a transition that was saved.
- When the token is no longer the one the refresh started with (`credentials.token()` read again just before the update), the results are discarded: nothing is saved, published or notified. A reset queued after that check runs after the update, so the old account's data cannot survive it.

- [ ] **Step 1: Write the failing tests.** `held(h)` replaces `h.mergeQueue.read` with one that waits for `release(result)` and resolves `started` when it is called.

```ts
test('a dismiss made while a refresh runs survives it', async () => {
  const h = harness({ tracking: stored409Left }); await h.watch.restore(); const read = held(h)
  const refresh = h.watch.refresh(); await read.started; await h.watch.dismiss('acme/api#409')
  read.release(ok({ entries: [], paused: false })); await refresh
  assert.equal(h.store.current().pullRequests['acme/api#409']?.standing.kind, 'not-queued')
  assert.deepEqual(h.watch.state().tracking, h.store.current())
})
test('a seen mark made while a refresh runs survives it', async () => { /* as above with markSeen: standing.kind 'left', standing.seen true */ })
test('a row the user did not touch still takes the refresh\'s standing', async () => {
  /* stored409LeftAnd412Queued, reading with entry412 at position 2; dismiss #409 during the read → #409 'not-queued' and #412 queued at position 2 */
})
test('a dispatch recorded while a refresh runs survives it, and one the refresh found ended is still removed', async () => {
  /* stored dispatch A whose workspace is gone; during the read store.update adds dispatch B, whose workspace is listed → dispatches are [B] */
})
test('a departure whose row changed meanwhile is not notified and is read again', async () => {
  /* stored412Queued with lastSeenAt 123 and a leave event for #412; during the read store.update sets #412 to { kind: 'requested', at } → standing stays 'requested', no notice, lastSeenAt still 123 */
})
for (const change of ['disconnect', 'connect another token'] as const)
  test(`${change} while a refresh runs: the old account's results are discarded`, async () => {
    /* during the read: credentials.clear() or credentials.store('mut_b'), then store.update(() => EMPTY_TRACKING); release with entry412 →
       store is EMPTY_TRACKING, no notice, and no state published after the change carries a pull request */
  })
test('a change that returns the state it was given writes nothing and tells nobody', async () => { /* markSeen with no left row → subscribers not called */ })
```

Write the sketched bodies out in full; each must fail on its assertion against the code as it stands, not on a missing method, so add `update` to the port and the fake before running them.

- [ ] **Step 2: Run `bun run test`** — Expected: FAIL on these assertions.
- [ ] **Step 3: Implement.** Replace `save` with `update` everywhere; no `save` remains on the port. Put the merge in one pure function over (loaded state, latest state, refresh results), tested through the cases above; compare standings by value. `changeRows` runs inside `store.update`.
- [ ] **Step 4: Run the gate.**
- [ ] **Step 5: Commit**

```bash
git add src/application/ports.ts src/application/fakes.ts src/application/connection.ts src/application/connection.test.ts src/application/watch-queue.ts src/application/watch-queue.test.ts
git commit -m "fix(application): make tracking updates atomic so a refresh undoes nothing"
```

### Task 7b: The execFile edge — sanitise launch failures
**Risk:** normal

**Files:**
- Modify: `src/adapters/node-exec.ts`
- Test: `src/adapters/node-exec.test.ts`

**Interfaces:**
- Consumes: Task 1.
- Produces: every rejection of `nodeExecFile` is `ProgramMissingError`, `ExecTimeoutError` or the fixed `Error('the program could not be run')`.

`execFile` throws some failures instead of reporting them to its callback, so the raw Node error escapes; for a null byte in an argument its message repeats the argument.

- [ ] **Step 1: Write the failing tests:** an argument holding a null byte (`'mut_test_0000\0'`), and a `cwd` that is a file (`process.execPath`), each reject with exactly the fixed message and nothing of the argument, `code` or path on the error.
- [ ] **Step 2: Run `bun run test`** — Expected: FAIL, at least on the null byte case, with Node's own message.
- [ ] **Step 3: Implement** by catching the synchronous throw and rejecting with the same fixed error, built in one place.
- [ ] **Step 4: Run the gate.**
- [ ] **Step 5: Commit**

```bash
git add src/adapters/node-exec.ts src/adapters/node-exec.test.ts
git commit -m "fix: keep Node's own launch errors out of the execFile edge"
```

### Task 8: Application — standings, departures and notifications
**Risk:** normal

**Already on the branch** as commits `8ade213` and `ee50d05`, with its store writes made atomic by Task 7a. Verify that the tests below exist and the gate passes; change nothing that already meets them.

**Files:**
- Modify: `src/application/watch-queue.ts`
- Test: `src/application/watch-queue.test.ts`

**Interfaces:**
- Consumes: Task 7's harness; `nextStanding`, `diffQueue`, `QUEUE_REQUEST_GRACE_MS` (Task 3); `MergeQueue`, `TestHealth`, `Notifier`.
- Produces: `refresh` now resolves standings, reads departures, attaches failed tests, notifies and persists; `markSeen`, `dismiss`.

- [ ] **Step 1: Write the failing tests.** `entry412` is the `entry` of Task 3. `leave409 = { number: 409, at: 1_699_999_990_000, merged: false, code: 'CHECKS_FAILED', reason: 'checks failed', batchId: 'b-1', failedChecks: ['ci / test'] }`.

```ts
test('a pull request in the reading is queued', async () => {
  const h = harness({ reading: { entries: [entry412], paused: false } }); await h.watch.refresh()
  assert.deepEqual(h.watch.state().tracking.pullRequests['acme/api#412'].standing, { kind: 'queued', entry: entry412 })
})
test('departures are read only when a queued or requested pull request is missing from the reading', async () => {
  const quiet = harness(); await quiet.watch.refresh()
  assert.equal(quiet.mergeQueue.calls.filter((c) => c.method === 'departuresSince').length, 0)
  const gone = harness({ tracking: stored412Queued }); await gone.watch.refresh()
  assert.equal(gone.mergeQueue.calls.filter((c) => c.method === 'departuresSince').length, 1)
})
test('departures are asked for from the last-seen time, or one day back the first time', async () => {
  const first = harness({ tracking: stored412Queued }); await first.watch.refresh()
  assert.deepEqual(first.mergeQueue.calls.find((c) => c.method === 'departuresSince')!.args[1], first.clock.now() - 86_400_000)
  const later = harness({ tracking: { ...stored412Queued, lastSeenAt: { 'acme/api': 123 } } }); await later.watch.refresh()
  assert.deepEqual(later.mergeQueue.calls.find((c) => c.method === 'departuresSince')!.args[1], 123)
})
test('the last-seen time advances only when the read succeeds', async () => {
  const good = harness({ tracking: stored412Queued }); await good.watch.refresh()
  assert.equal(good.store.current().lastSeenAt['acme/api'], good.clock.now())
  const bad = harness({ tracking: { ...stored412Queued, lastSeenAt: { 'acme/api': 123 } }, departures: refuse('unavailable') }); await bad.watch.refresh()
  assert.equal(bad.store.current().lastSeenAt['acme/api'], 123)
})
test('a merged departure notifies once and the standing becomes merged', async () => {
  const h = harness({ tracking: stored412Queued, departures: ok([{ ...leave409, number: 412, merged: true, code: 'PR_MERGED' }]) })
  await h.watch.refresh(); await h.watch.refresh()
  assert.deepEqual(h.notifier.notices, [{ kind: 'merged', pullRequest: ref412, branch: 'fix/cache-eviction' }])
})
test('an unmerged departure notifies with the reason and lists the failed tests with Mergify verdicts', async () => {
  const h = harness({ tracking: stored409Queued, departures: ok([leave409]), failedTests: ok(['test_login_timeout']), verdicts: ok([flakyLogin]) })
  await h.watch.refresh()
  const row = h.watch.state().tracking.pullRequests['acme/api#409']
  assert.deepEqual(row.standing, { kind: 'left', at: leave409.at, code: 'CHECKS_FAILED', reason: 'checks failed', batchId: 'b-1', failedChecks: ['ci / test'], seen: false })
  assert.deepEqual(row.failedTests, [flakyLogin])
  assert.deepEqual(h.notifier.notices, [{ kind: 'left', pullRequest: ref409, branch: 'fix/login-timeout', reason: 'checks failed' }])
  assert.deepEqual(h.testHealth.calls.find((c) => c.method === 'failedTests')!.args, [repo, 'b-1'])
})
test('of several departures for one pull request the latest wins', async () => {
  const h = harness({ tracking: stored409Queued, departures: ok([leave409, { ...leave409, at: leave409.at + 5, reason: 'conflict', code: 'CONFLICT_WITH_BASE_BRANCH' }]) })
  await h.watch.refresh(); assert.equal(h.watch.state().tracking.pullRequests['acme/api#409'].standing.reason, 'conflict')
})
test('with no batch id, or when Test Engine refuses, the row lists failed checks only', async () => {
  for (const over of [{ departures: ok([{ ...leave409, batchId: null }]) }, { departures: ok([leave409]), failedTests: refuse('test-engine-not-set-up') }]) {
    const h = harness({ tracking: stored409Queued, ...over }); await h.watch.refresh()
    assert.deepEqual(h.watch.state().tracking.pullRequests['acme/api#409'].failedTests, [])
    assert.equal(h.testHealth.calls.filter((c) => c.method === 'verdicts').length, 0)
  }
})
test('a left pull request found on start-up is still reported', async () => {
  const h = harness({ tracking: stored409Queued, departures: ok([leave409]) })   // the stored state says queued; Orca was closed
  await h.watch.restore(); await h.watch.refresh(); assert.equal(h.notifier.notices.length, 1)
})
test('a queued pull request gone with no event is checked afresh on GitHub', async () => {
  const h = harness({ tracking: stored412Queued, freshState: { 'fix/cache-eviction': 'merged' } }); await h.watch.refresh()
  assert.deepEqual(h.locator.calls.filter((c) => c.method === 'pullRequest' && c.args[2]?.fresh).length, 1)
  assert.deepEqual(h.watch.state().tracking.pullRequests['acme/api#412'].standing, { kind: 'merged' })
})
test('verdicts of a left row are re-read on each refresh, keeping the last known ones on failure', async () => {
  const h = harness({ tracking: stored409LeftWithFlakyLogin, verdicts: ok([{ ...flakyLogin, quarantined: true }]) }); await h.watch.refresh()
  assert.equal(h.watch.state().tracking.pullRequests['acme/api#409'].failedTests[0].quarantined, true)
  h.testHealth.verdicts = async () => refuse('unavailable'); await h.watch.refresh()
  assert.equal(h.watch.state().tracking.pullRequests['acme/api#409'].failedTests[0].quarantined, true)
})
test('a dispatch ends when its workspace is no longer listed', async () => {
  const h = harness({ tracking: { ...EMPTY_TRACKING, dispatches: [dispatchLogin] } }); await h.watch.refresh()   // identity:ws-fix is not in the list
  assert.deepEqual(h.store.current().dispatches, [])
})
test('markSeen marks every left row seen, saves, and tells subscribers; it reads nothing remote', async () => {
  const h = harness({ tracking: stored409Left }); await h.watch.restore(); let heard = 0; h.watch.subscribe(() => heard++)
  await h.watch.markSeen()
  assert.equal(h.store.current().pullRequests['acme/api#409'].standing.seen, true); assert.equal(heard, 1); assert.equal(h.mergeQueue.calls.length, 0)
  await h.watch.markSeen(); assert.equal(heard, 1)                               // nothing changed, nothing told
})
test('dismiss removes a left row and nothing else', async () => {
  const h = harness({ tracking: stored409LeftAnd412Queued }); await h.watch.restore()
  await h.watch.dismiss('acme/api#409'); await h.watch.dismiss('acme/api#412')
  assert.deepEqual(h.store.current().pullRequests['acme/api#409'].standing, { kind: 'not-queued' })
  assert.equal(h.store.current().pullRequests['acme/api#412'].standing.kind, 'queued')
})
```

- [ ] **Step 2: Run `bun run test`** — Expected: FAIL on these assertions.

- [ ] **Step 3: Extend `refresh`.** Per repository with status `ok`, after the reading: (1) when a row whose previous standing is `queued` or `requested` is not in the reading, call `departuresSince(repo, lastSeenAt[key] ?? now − 86_400_000)` and on success set `lastSeenAt[key]` to the time that repository's queue was read (a pull request it still listed may have left since); keep the latest event per pull request number; (2) for a previously `queued` row with neither entry nor event, call `locator.pullRequest(path, branch, { fresh: true })` for its state; (3) compute `nextStanding` per row; (4) for a row that has just become `left` with a `batchId`, call `failedTests`, then `verdicts` for those names; for rows already `left` with failed tests, re-read `verdicts`; (5) `diffQueue` over the standings before and after, one `Notice` per transition; (6) end dispatches with `hasEnded(d, { workspaceExists, health: null })`. `markSeen` and `dismiss` change the rows inside `store.update` and notify only when something changed. The results are applied by Task 7a's merge rule.

- [ ] **Step 4: Run the gate.**
- [ ] **Step 5: Commit**

```bash
git add src/application/watch-queue.ts src/application/watch-queue.test.ts src/application/watch-harness.ts
git commit -m "feat(application): resolve standings, report departures and failed tests"
```

### Task 9: Application — repository status, backoff and single flight
**Risk:** normal

**Files:**
- Modify: `src/application/watch-queue.ts`
- Test: `src/application/watch-queue.test.ts`

**Interfaces:**
- Consumes: Tasks 7–8.
- Produces: `pollDelayMs`, `nextDelayMs`, per-repository `status`/`dueAt`/`failures`, the `credentialRejected` callback, single-flight `refresh`.

- [ ] **Step 1: Write the failing tests.**

```ts
test('pollDelayMs doubles per failure, is capped at 30 minutes, and never undercuts Retry-After', () => {
  assert.equal(pollDelayMs({ baseMs: 30_000, failures: 0 }), 30_000)
  assert.equal(pollDelayMs({ baseMs: 30_000, failures: 3 }), 240_000)
  assert.equal(pollDelayMs({ baseMs: 30_000, failures: 20 }), 1_800_000)
  assert.equal(pollDelayMs({ baseMs: 30_000, failures: 0, retryAfterMs: 90_000 }), 90_000)
  assert.equal(pollDelayMs({ baseMs: 300_000, failures: 1, retryAfterMs: 1_000 }), 600_000)
})
test('a repository with a queued or requested pull request is due at the active interval, otherwise the idle one', async () => {
  const idle = harness(); await idle.watch.refresh(); assert.equal(idle.watch.nextDelayMs(), 300_000)
  const active = harness({ reading: { entries: [entry412], paused: false } }); await active.watch.refresh(); assert.equal(active.watch.nextDelayMs(), 30_000)
})
test('a repository that is not due is not read; a full refresh reads it anyway', async () => {
  const h = harness(); await h.watch.refresh(); h.clock.advance(10_000); await h.watch.refresh()
  assert.equal(h.mergeQueue.calls.filter((c) => c.method === 'read').length, 1)
  await h.watch.refresh({ full: true }); assert.equal(h.mergeQueue.calls.filter((c) => c.method === 'read').length, 2)
})
for (const [code, status] of [['no-merge-queue', 'no-queue'], ['repository-inaccessible', 'inaccessible']] as const)
  test(`${code} marks the repository ${status} and stops polling it until a full refresh`, async () => {
    const h = harness({ read: refuse(code) }); await h.watch.refresh(); h.clock.advance(3_600_000); await h.watch.refresh()
    assert.equal(h.watch.state().repositories[0].status, status); assert.equal(h.mergeQueue.calls.filter((c) => c.method === 'read').length, 1)
    await h.watch.refresh({ full: true }); assert.equal(h.mergeQueue.calls.filter((c) => c.method === 'read').length, 2)
  })
for (const code of ['rate-limited', 'unavailable', 'unexpected-response', 'configuration-invalid'] as const)
  test(`${code} backs the repository off, keeps its standings, and recovers`, async () => {
    const h = harness({ tracking: stored412Queued, read: refuse(code, null, code === 'rate-limited' ? 120_000 : undefined) }); await h.watch.refresh()
    const r = h.watch.state().repositories[0]
    assert.deepEqual([r.status, r.failures], ['failing', 1]); assert.equal(r.dueAt - h.clock.now(), code === 'rate-limited' ? 120_000 : 60_000)
    assert.equal(h.watch.state().tracking.pullRequests['acme/api#412'].standing.kind, 'queued'); assert.equal(h.notifier.notices.length, 0)
    h.mergeQueue.read = async () => ok({ entries: [entry412], paused: false }); h.clock.advance(120_000); await h.watch.refresh()
    assert.deepEqual([h.watch.state().repositories[0].status, h.watch.state().repositories[0].failures], ['ok', 0])
  })
test('a rejected credential disconnects through the callback and stops the refresh', async () => {
  let rejected = 0; const h = harness({ read: refuse('credential-rejected'), credentialRejected: async () => { rejected++ } }); await h.watch.refresh()
  assert.equal(rejected, 1); assert.equal(h.watch.state().connected, false); assert.equal(h.notifier.notices.length, 0)
})
test('the callback may itself refresh: a rejected credential does not wait on its own refresh', async () => {
  const h = harness({ read: refuse('credential-rejected'), credentialRejected: async () => { await h.credentials.clear(); await h.watch.refresh({ full: true }) } })
  await h.watch.refresh(); assert.equal(h.watch.state().connected, false)          // would never resolve if the callback ran inside the flight
})
test('a rejection of a token that has since been replaced does not disconnect the new one', async () => {
  /* hold the read; credentials.store('mut_b') during it; release refuse('credential-rejected') → the callback is not called */
})
test('nextDelayMs is the idle interval when disconnected or without repositories, and never under one second', async () => {
  const h = harness({ token: null }); await h.watch.refresh(); assert.equal(h.watch.nextDelayMs(), 300_000)
  const due = harness(); await due.watch.refresh(); due.clock.advance(400_000); assert.equal(due.watch.nextDelayMs(), 1_000)
})
test('refreshes never overlap: a call made during one waits for it, and a full call then runs once more', async () => {
  const h = harness({ slowRead: true })                       // read resolves when h.release() is called
  const first = h.watch.refresh(), second = h.watch.refresh(), third = h.watch.refresh({ full: true })
  h.release(); await Promise.all([first, second, third])
  assert.equal(h.mergeQueue.calls.filter((c) => c.method === 'read').length, 2)   // the first, then one full run for the waiters
})
```

- [ ] **Step 2: Run `bun run test`** — Expected: FAIL on these assertions.

- [ ] **Step 3: Implement.** `pollDelayMs = max(min(baseMs · 2^failures, 1_800_000), retryAfterMs ?? 0)`. After each repository read set `dueAt = now + pollDelayMs({ baseMs, failures, retryAfterMs })` with `baseMs` active when any of its rows is `queued` or `requested`. `full` clears `no-queue`/`inaccessible`/`failing` marks and ignores `dueAt`. A failing repository keeps every standing untouched for that run. A rejected credential ends the run without saving; the flight is over before `credentialRejected` is called, because the worker wires it to `connection.disconnect`, which asks for a refresh; it is called only when the token is still the one the run started with. Saving follows Task 7a's merge rule. Single flight: one in-flight promise; callers during it await it; if any waiting caller asked for `full`, or any plain caller waited, exactly one more run follows (full if any asked).

- [ ] **Step 4: Run the gate.**
- [ ] **Step 5: Commit**

```bash
git add src/application/watch-queue.ts src/application/watch-queue.test.ts src/application/watch-harness.ts
git commit -m "feat(application): back off per repository and keep refreshes serial"
```

### Task 10: Application — queue and dequeue
**Risk:** normal

**Files:**
- Create: `src/application/queue-pull-request.ts`
- Test: `src/application/queue-pull-request.test.ts`

**Interfaces:**
- Consumes: ports and fakes; `pullRequestKey`.
- Produces: `QueueActions`, `createQueueActions`.

- [ ] **Step 1: Write the failing tests.** `make(tracking, over)` builds the actions over fakes and counts `refresh` calls.

```ts
test('queue asks Mergify, records the pending request, and refreshes', async () => {
  const m = make(stored418Ready); assert.deepEqual(await m.actions.queue('acme/api#418'), ok(undefined))
  assert.deepEqual(m.mergeQueue.calls, [{ method: 'queue', args: [ref418] }])
  assert.deepEqual(m.store.current().pullRequests['acme/api#418'].standing, { kind: 'requested', at: m.clock.now() }); assert.equal(m.refreshes(), 1)
})
test('requeue is queue on a left row: the left standing gives way to the request', async () => {
  const m = make(stored409Left); await m.actions.queue('acme/api#409')
  assert.equal(m.store.current().pullRequests['acme/api#409'].standing.kind, 'requested')
})
test('a refusal is relayed with Mergify\'s code, changes nothing, and still refreshes', async () => {
  const m = make(stored418Ready, { queue: async () => refuse('not-queueable', 'The pull request is closed.') })
  assert.deepEqual(await m.actions.queue('acme/api#418'), refuse('not-queueable', 'The pull request is closed.'))
  assert.deepEqual(m.store.current(), stored418Ready); assert.equal(m.refreshes(), 1)
})
test('an unknown key is refused without calling Mergify', async () => {
  const m = make(EMPTY_TRACKING); assert.deepEqual(await m.actions.queue('acme/api#1'), refuse('no-pull-request')); assert.equal(m.mergeQueue.calls.length, 0)
})
test('dequeue asks Mergify and refreshes; it does not invent a standing', async () => {
  const m = make(stored412Queued); assert.deepEqual(await m.actions.dequeue('acme/api#412'), ok(undefined))
  assert.deepEqual(m.mergeQueue.calls, [{ method: 'dequeue', args: [ref412] }]); assert.deepEqual(m.store.current(), stored412Queued); assert.equal(m.refreshes(), 1)
})
test('the focused commands act on the focused workspace and report by notice', async () => {
  const m = make(stored418Ready, { focused: ws418 }); await m.actions.queueFocused()
  assert.deepEqual(m.notifier.notices, [{ kind: 'command', command: 'queue', result: ok(ref418) }])
})
test('the focused commands report why they could not act', async () => {
  const none = make(stored418Ready, { focused: null }); await none.actions.dequeueFocused()
  assert.deepEqual(none.notifier.notices, [{ kind: 'command', command: 'dequeue', result: refuse('no-workspace') }])
  const noPr = make(EMPTY_TRACKING, { focused: ws418 }); await noPr.actions.queueFocused()
  assert.deepEqual(noPr.notifier.notices, [{ kind: 'command', command: 'queue', result: refuse('no-pull-request') }])
  const refused = make(stored418Ready, { focused: ws418, queue: async () => refuse('already-queued') }); await refused.actions.queueFocused()
  assert.deepEqual(refused.notifier.notices, [{ kind: 'command', command: 'queue', result: refuse('already-queued') }])
})
```

- [ ] **Step 2: Run `bun run test`** — Expected: FAIL on these assertions.
- [ ] **Step 3: Implement.** The request is recorded with `store.update` on the latest row, and nothing is written when that row is gone. The focused pull request is the tracked row whose `workspaceId` equals `workspaces.focused()?.id`. The focused commands resolve normally whatever the outcome (a palette command's return value is not shown).
- [ ] **Step 4: Run the gate.**
- [ ] **Step 5: Commit**

```bash
git add src/application/queue-pull-request.ts src/application/queue-pull-request.test.ts
git commit -m "feat(application): queue and dequeue pull requests"
```

### Task 11: Application — test backlog and quarantine
**Risk:** normal

**Files:**
- Create: `src/application/test-backlog.ts`
- Test: `src/application/test-backlog.test.ts`

**Interfaces:**
- Consumes: ports and fakes; `quarantineReason` (Task 4); `hasEnded`, `fixTargetKey` (Task 5).
- Produces: `BacklogView`, `TestBacklog`, `createTestBacklog`.

- [ ] **Step 1: Write the failing tests.**

```ts
test('nothing is loaded until a repository is selected', () => { const m = make(); assert.equal(m.backlog.current(), null); assert.equal(m.testHealth.calls.length, 0) })
test('selecting a repository loads its flaky and broken tests', async () => {
  const m = make({ backlog: ok({ tests: [flakyLogin, brokenInvoice], truncated: false }) }); await m.backlog.select(repo)
  assert.deepEqual(m.backlog.current(), { repository: repo, availability: 'available', tests: [flakyLogin, brokenInvoice], truncated: false, problem: null })
})
for (const [code, availability] of [['quarantine-not-in-plan', 'quarantine-not-in-plan'], ['test-engine-not-set-up', 'not-set-up'], ['branch-not-tracked', 'branch-not-tracked']] as const)
  test(`${code} is its own empty state`, async () => {
    const m = make({ backlog: refuse(code) }); await m.backlog.select(repo)
    assert.deepEqual(m.backlog.current(), { repository: repo, availability, tests: [], truncated: false, problem: null })
  })
test('any other refusal is shown as a problem, not as an empty state', async () => {
  const m = make({ backlog: refuse('unavailable') }); await m.backlog.select(repo)
  assert.deepEqual([m.backlog.current()!.availability, m.backlog.current()!.problem], ['available', { code: 'unavailable', detail: null }])
})
test('quarantine sends the plugin reason, reloads the backlog and refreshes', async () => {
  const m = make({ backlog: ok({ tests: [flakyLogin], truncated: false }) }); await m.backlog.select(repo)
  assert.deepEqual(await m.backlog.quarantine(repo, 'test_login_timeout'), ok(undefined))
  assert.deepEqual(m.testHealth.calls.find((c) => c.method === 'quarantine')!.args, [repo, 'test_login_timeout', 'Quarantined from the Mergify plugin for Orca.'])
  assert.equal(m.testHealth.calls.filter((c) => c.method === 'backlog').length, 2); assert.equal(m.refreshes(), 1)
})
test('the reason names the branch of an agent already dispatched at that test', async () => {
  const m = make({ tracking: { ...EMPTY_TRACKING, dispatches: [dispatchLogin] } }); await m.backlog.quarantine(repo, 'test_login_timeout')
  assert.equal(m.testHealth.calls.find((c) => c.method === 'quarantine')!.args[2], 'Quarantined from the Mergify plugin for Orca; a fix is in progress on fix/flaky-test-login-timeout.')
})
test('a 402 on quarantine turns the repository\'s test section into the plan note', async () => {
  const m = make({ backlog: ok({ tests: [flakyLogin], truncated: false }), quarantine: refuse('quarantine-not-in-plan') }); await m.backlog.select(repo)
  assert.deepEqual(await m.backlog.quarantine(repo, 'test_login_timeout'), refuse('quarantine-not-in-plan'))
  assert.equal(m.backlog.current()!.availability, 'quarantine-not-in-plan')
})
test('loading a backlog ends the dispatches whose test Mergify now calls healthy', async () => {
  const m = make({ tracking: { ...EMPTY_TRACKING, dispatches: [dispatchLogin] }, backlog: ok({ tests: [], truncated: false }), verdicts: ok([{ ...flakyLogin, health: 'healthy' }]) })
  await m.backlog.select(repo); assert.deepEqual(m.store.current().dispatches, [])
  assert.deepEqual(m.testHealth.calls.find((c) => c.method === 'verdicts')!.args, [repo, ['test_login_timeout']])
})
test('no verdict call is made when the repository has no dispatch', async () => { const m = make(); await m.backlog.select(repo); assert.equal(m.testHealth.calls.filter((c) => c.method === 'verdicts').length, 0) })
test('reset forgets the selection', async () => { const m = make(); await m.backlog.select(repo); m.backlog.reset(); assert.equal(m.backlog.current(), null) })
```

- [ ] **Step 2: Run `bun run test`** — Expected: FAIL on these assertions.
- [ ] **Step 3: Implement.** Ended dispatches are removed with `store.update`, filtering the latest ones by key. The backlog is held in memory for the selected repository only and is never polled. A repository once marked `quarantine-not-in-plan` stays so until `reset()`.
- [ ] **Step 4: Run the gate.**
- [ ] **Step 5: Commit**

```bash
git add src/application/test-backlog.ts src/application/test-backlog.test.ts
git commit -m "feat(application): load the test backlog on demand and quarantine a test"
```

### Task 12: Application — dispatch a fixing agent
**Risk:** normal

**Files:**
- Create: `src/application/dispatch-fix.ts`
- Modify: `src/application/fakes.ts` (`fakeLauncher`)
- Test: `src/application/dispatch-fix.test.ts`

**Interfaces:**
- Consumes: ports and fakes; `canDispatch`, `fixTargetKey`, `fixWorkspaceName`, `composeBrief` (Task 5).
- Produces: `FixDispatcher`, `createFixDispatcher`.

- [ ] **Step 1: Write the failing tests.** Defaults: project `p-api` at `/work/api` → `acme/api`, default branch `main`; `agent` → `'claude'`; `launcher.launch` → `ok(launched)` with `launched = { workspaceId: 'identity:ws-fix', branch: 'fix/flaky-test-login-timeout', agentStarted: true }`; `testHealth.failures` → `ok([{ exceptionType: 'TimeoutError', message: 'login took 31s', count: 14 }])`; `testHealth.verdicts` → `ok([flakyLogin])`.

```ts
test('a backlog test is fixed in the first local project of its repository, from the default branch', async () => {
  const m = make(); const r = await m.fix.dispatch(testLogin, null)
  const sent = m.launcher.calls[0].args[0]
  assert.deepEqual({ ...sent, brief: undefined }, { projectId: 'p-api', name: 'fix-flaky-test-login-timeout', baseBranch: 'main', agent: 'claude', brief: undefined })
  for (const part of ['test_login_timeout', 'flaky', 'high impact', 'TimeoutError']) assert.ok(sent.brief.includes(part), part)
  assert.deepEqual(r, ok({ key: 'test:acme/api:test_login_timeout', target: testLogin, workspaceId: 'identity:ws-fix', branch: 'fix/flaky-test-login-timeout', startedAt: m.clock.now(), agentStarted: true }))
  assert.deepEqual(m.store.current().dispatches, [r.value]); assert.equal(m.refreshes(), 1)
})
test('a failed pull request row is fixed in that row\'s project', async () => { const m = make({ projects: [pOther, pApi] }); await m.fix.dispatch(testLogin, 'p-api'); assert.equal(m.launcher.calls[0].args[0].projectId, 'p-api') })
test('a failed check is briefed with the pull request and the check', async () => {
  const m = make(); await m.fix.dispatch(checkLint, 'p-api'); const brief = m.launcher.calls[0].args[0].brief
  assert.ok(brief.includes('#409') && brief.includes('build / lint')); assert.equal(m.testHealth.calls.length, 0)
})
test('a second dispatch at the same target is refused without launching', async () => {
  const m = make({ tracking: { ...EMPTY_TRACKING, dispatches: [dispatchLogin] } })
  assert.deepEqual(await m.fix.dispatch(testLogin, null), refuse('duplicate-dispatch')); assert.equal(m.launcher.calls.length, 0)
})
test('two presses at once launch one workspace', async () => {
  const m = make({ slowLaunch: true }); const a = m.fix.dispatch(testLogin, null), b = m.fix.dispatch(testLogin, null); m.release()
  assert.deepEqual([(await a).ok, await b], [true, refuse('duplicate-dispatch')]); assert.equal(m.launcher.calls.length, 1)
})
test('when the agent fails after the workspace exists, the dispatch is recorded against it, not retried', async () => {
  const m = make({ launch: ok({ workspaceId: 'identity:ws-fix', branch: null, agentStarted: false }) }); const r = await m.fix.dispatch(testLogin, null)
  assert.equal(r.ok && r.value.agentStarted, false); assert.equal(m.store.current().dispatches.length, 1)
  assert.deepEqual(await m.fix.dispatch(testLogin, null), refuse('duplicate-dispatch'))
})
test('a setup failure is the refusal reason and records nothing, so the press can be repeated', async () => {
  const m = make({ launch: refuse('setup-failed', 'setup script exited with 1') })
  assert.deepEqual(await m.fix.dispatch(testLogin, null), refuse('setup-failed', 'setup script exited with 1'))
  assert.deepEqual(m.store.current().dispatches, []); m.launcher.launch = async () => ok(launched); assert.equal((await m.fix.dispatch(testLogin, null)).ok, true)
})
test('no local project for the repository, or no default branch, is refused before launching', async () => {
  assert.deepEqual(await make({ projects: [] }).fix.dispatch(testLogin, null), refuse('no-project'))
  assert.deepEqual(await make({ defaultBranch: '' }).fix.dispatch(testLogin, null), refuse('no-default-branch'))
})
test('missing failure samples or verdicts do not stop the dispatch', async () => {
  const m = make({ failures: refuse('unavailable'), verdicts: refuse('unavailable') }); assert.equal((await m.fix.dispatch(testLogin, null)).ok, true)
})
test('clear removes the record by key', async () => { const m = make({ tracking: { ...EMPTY_TRACKING, dispatches: [dispatchLogin] } }); await m.fix.clear(dispatchLogin.key); assert.deepEqual(m.store.current().dispatches, []) })
```

- [ ] **Step 2: Run `bun run test`** — Expected: FAIL on these assertions.
- [ ] **Step 3: Implement.** Order: in-flight key set and `canDispatch` → project (the given id, else the first of `workspaces.projects()` whose `locator.repository(path)` is the target's repository) → default branch from `locator.repository(project.path)` → for a test target, `verdicts(repo, [name])` and, when `testId` is set, `failures(repo, testId)`, each tolerated on refusal → `composeBrief` → `launcher.launch` → `store.update` adding the record to the latest dispatches → `refresh`. `clear` removes by key inside `store.update`. The in-flight key is released in a `finally`, after the record is stored.
- [ ] **Step 4: Run the gate.**
- [ ] **Step 5: Commit**

```bash
git add src/application/dispatch-fix.ts src/application/dispatch-fix.test.ts src/application/fakes.ts
git commit -m "feat(application): dispatch one fixing agent per target"
```

### Task 13: Mergify HTTP adapter — transport, auth header, auth-failure mapping, queue and dequeue
**Risk:** high

**Files:**
- Create: `src/adapters/mergify-http.ts`, `src/adapters/fake-fetch.ts` (test support)
- Test: `src/adapters/mergify-http.test.ts`

**Interfaces:**
- Consumes: `Result`, `Refusal`, `refuse`, `ok`, `TokenVerifier` (Task 6).
- Produces: `FetchLike`, `createMergifyClient` with `verify`, `queue` and `dequeue` (the first users of the transport: `POST /repos/{o}/{r}/merge-queue/pull/{n}/queue` → 202 and `…/dequeue` → 204, both with no request body and an empty response), and the private `request` every later Mergify method uses. `fakeFetch(routes)` in `fake-fetch.ts`: `routes` is a list of `[method, pathPrefix, { status, body?, headers? } | (() => never)]`; it records `calls: { url, method, headers, body, redirect }[]` and rejects any URL that does not start with `https://api.mergify.com/v1/` with `new Error('off-host request')`.

- [ ] **Step 1: Write the failing tests.** `client(routes, token = 'mut_test_0000')` builds the client over `fakeFetch`; `ref418 = { repository: { owner: 'acme', name: 'api' }, number: 418 }`.

```ts
test('every request carries the bearer token, the pinned version, and goes only to the Mergify API', async () => {
  const c = client([['GET', '/user', { status: 200, body: { id: 1, login: 'octo-dev' } }]])
  assert.deepEqual(await c.api.verify('mut_test_0000'), ok({ login: 'octo-dev' }))
  const call = c.fetch.calls[0]
  assert.equal(call.url, 'https://api.mergify.com/v1/user')
  assert.deepEqual(call.headers, { Authorization: 'Bearer mut_test_0000', 'Mergify-Version': '2026-12-14', Accept: 'application/json' })
  assert.equal(call.redirect, 'error')
})
test('verify uses the token it is given, not the stored one', async () => {
  const c = client([['GET', '/user', { status: 200, body: { id: 1, login: 'octo-dev' } }]], 'mut_old_0000'); await c.api.verify('mut_test_0000')
  assert.equal(c.fetch.calls[0].headers.Authorization, 'Bearer mut_test_0000')
})
test('with no stored token nothing is sent', async () => {
  const c = client([], null); assert.deepEqual(await c.api.dequeue(ref418), refuse('not-connected')); assert.equal(c.fetch.calls.length, 0)
})
test('a 401 means the credential is rejected', async () => {
  const c = client([['POST', '/repos/acme/api/merge-queue/pull/418/dequeue', { status: 401, body: { detail: 'Unauthorized' } }], ['GET', '/user', { status: 401, body: { detail: 'Unauthorized' } }]])
  assert.deepEqual(await c.api.dequeue(ref418), refuse('credential-rejected'))
})
test('a 403 without a repository-level code is checked against /user: failing there rejects the credential', async () => {
  const c = client([['POST', '/repos/acme/api/merge-queue/pull/418/dequeue', { status: 403, body: { detail: 'Forbidden' } }], ['GET', '/user', { status: 403, body: { detail: 'Forbidden' } }]])
  assert.deepEqual(await c.api.dequeue(ref418), refuse('credential-rejected')); assert.deepEqual(c.fetch.calls.map((x) => x.url.slice(27)), ['/repos/acme/api/merge-queue/pull/418/dequeue', '/user'])
})
test('…passing there marks only that repository inaccessible', async () => {
  const c = client([['POST', '/repos/acme/api/merge-queue/pull/418/dequeue', { status: 403, body: { detail: 'Forbidden' } }], ['GET', '/user', { status: 200, body: { id: 1, login: 'octo-dev' } }]])
  assert.deepEqual(await c.api.dequeue(ref418), refuse('repository-inaccessible', 'Forbidden'))
})
for (const code of ['REPOSITORY_WRITE_ROLE_REQUIRED', 'REPOSITORY_READ_ROLE_REQUIRED', 'COMMAND_RESTRICTED'])
  test(`a 403 ${code} is a repository-level refusal and never questions the credential`, async () => {
    const c = client([['POST', '/repos/acme/api/merge-queue/pull/418/dequeue', { status: 403, body: { detail: 'No.', error_code: code } }]]); const r = await c.api.dequeue(ref418)
    assert.equal(r.ok, false); assert.notEqual(!r.ok && r.refusal.code, 'credential-rejected'); assert.equal(c.fetch.calls.length, 1)
  })
for (const status of [429, 500, 503])
  test(`when the /user check itself answers ${status} the credential is kept`, async () => {
    const c = client([['POST', '/repos/acme/api/merge-queue/pull/418/dequeue', { status: 403, body: { detail: 'Forbidden' } }], ['GET', '/user', { status, body: {} }]])
    assert.equal((await c.api.dequeue(ref418) as { refusal: Refusal }).refusal.code, status === 429 ? 'rate-limited' : 'unavailable')
  })
test('429 and 5xx carry Retry-After, in seconds or as a date', async () => {
  const secs = client([['POST', '/repos/acme/api/merge-queue/pull/418/dequeue', { status: 429, body: {}, headers: { 'Retry-After': '120' } }]])
  assert.deepEqual(await secs.api.dequeue(ref418), refuse('rate-limited', null, 120_000))
  const none = client([['POST', '/repos/acme/api/merge-queue/pull/418/dequeue', { status: 502, body: '<html>Bad Gateway</html>' }]])
  assert.deepEqual(await none.api.dequeue(ref418), refuse('unavailable'))
})
test('a network failure is unavailable, and its message never reaches the refusal', async () => {
  const c = client([['POST', '/repos/acme/api/merge-queue/pull/418/dequeue', () => { throw new Error('connect failed for Bearer mut_test_0000') }]])
  const r = await c.api.dequeue(ref418); assert.deepEqual(r, refuse('unavailable')); assert.ok(!JSON.stringify(r).includes('mut_test_0000'))
})
test('an unknown error_code falls back to the status; an unknown status is unknown with Mergify\'s detail, cut to 200 characters', async () => {
  const c = client([['POST', '/repos/acme/api/merge-queue/pull/418/dequeue', { status: 418, body: { detail: 'd'.repeat(500), error_code: 'SOMETHING_NEW' } }]])
  assert.deepEqual(await c.api.dequeue(ref418), refuse('unknown', 'd'.repeat(200)))
})
test('a 2xx whose body is not the expected shape is unexpected-response, not a crash', async () => {
  for (const body of ['not json', {}, { login: 7 }, null]) assert.deepEqual(await client([['GET', '/user', { status: 200, body }]]).api.verify('mut_test_0000'), refuse('unexpected-response'))
})
test('queue and dequeue post to the pull request and accept an empty body', async () => {
  const c = client([['POST', '/repos/acme/api/merge-queue/pull/418/queue', { status: 202 }], ['POST', '/repos/acme/api/merge-queue/pull/418/dequeue', { status: 204 }]])
  assert.deepEqual(await c.api.queue(ref418), ok(undefined)); assert.deepEqual(await c.api.dequeue(ref418), ok(undefined))
  assert.deepEqual(c.fetch.calls.map((x) => [x.method, x.body]), [['POST', undefined], ['POST', undefined]])
})
for (const [code, refusal] of [['PULL_REQUEST_ALREADY_QUEUED', 'already-queued'], ['PULL_REQUEST_QUEUE_REQUESTED', 'queue-requested'], ['PULL_REQUEST_LEAVING_QUEUE', 'leaving-queue'], ['PULL_REQUEST_NOT_QUEUEABLE', 'not-queueable'], ['MERGE_QUEUE_DISABLED', 'no-merge-queue']] as const)
  test(`queue relays ${code}`, async () => {
    const c = client([['POST', '/repos/acme/api/merge-queue/pull/418/queue', { status: 409, body: { detail: 'Refused.', error_code: code } }]])
    assert.deepEqual(await c.api.queue(ref418), refuse(refusal, 'Refused.'))
  })
test('a detail that echoes the token is dropped', async () => {
  const c = client([['GET', '/user', { status: 400, body: { detail: 'bad token mut_test_0000' } }]]); assert.ok(!JSON.stringify(await c.api.verify('mut_test_0000')).includes('mut_test_0000'))
})
```

- [ ] **Step 2: Run `bun run test`** — Expected: FAIL on these assertions.

- [ ] **Step 3: Implement the transport.** One private `request(method, path, { query?, body?, token? })` returning `Result<{ status; json: unknown; link: string | null }>`: base `https://api.mergify.com/v1`, the three headers above (plus `Content-Type: application/json` only with a body), `redirect: 'error'`, `signal: AbortSignal.timeout(20_000)`, query values percent-encoded with `encodeURIComponent` and array values as repeated parameters. Error mapping, `error_code` first then status:

| `error_code` | refusal |
|---|---|
| `PULL_REQUEST_ALREADY_QUEUED` / `PULL_REQUEST_QUEUE_REQUESTED` / `PULL_REQUEST_LEAVING_QUEUE` | `already-queued` / `queue-requested` / `leaving-queue` |
| `PULL_REQUEST_NOT_QUEUEABLE` / `PULL_REQUEST_NOT_QUEUED` / `PULL_REQUEST_NOT_FOUND` | `not-queueable` / `not-queued` / `pull-request-not-found` |
| `MERGE_QUEUE_DISABLED` | `no-merge-queue` |
| `COMMAND_RESTRICTED` / `REPOSITORY_WRITE_ROLE_REQUIRED` | `command-restricted` / `write-role-required` |
| `REPOSITORY_READ_ROLE_REQUIRED` | `repository-inaccessible` |
| `CONFIGURATION_INVALID` | `configuration-invalid` |
| `SUBSCRIPTION_FEATURE_REQUIRED` | `quarantine-not-in-plan` |
| `TEST_BRANCH_NOT_TRACKED` | `branch-not-tracked` |
| `TEST_RESULTS_INGESTION_NOT_ENABLED` / `FLAKY_DETECTION_NOT_CONFIGURED` | `test-engine-not-set-up` |
| `TEST_STATE_OVERLAP` / `TEST_ALREADY_QUARANTINED` | `already-quarantined` |
| `TEST_NAME_GOES_BY_TOO_MANY_TESTS` | `ambiguous-test-name` |

| status with no known code | refusal |
|---|---|
| 401, or 403 | run the credential check `GET /user` with the same token: 401/403 → `credential-rejected`; 2xx → `repository-inaccessible`; 429 → `rate-limited`; anything else or a throw → `unavailable` |
| 402 | `quarantine-not-in-plan` |
| 404 | `repository-inaccessible` (the reads in Tasks 14–15 narrow it) |
| 429 | `rate-limited` with `retryAfterMs` |
| 5xx, or `fetch` throws | `unavailable` with `retryAfterMs` when present |
| other | `unknown` |

`detail` is Mergify's `detail` string cut to 200 characters, or `null` when absent, not a string, or containing the token. `verify(token)` narrows `{ login: string }` with a hand-written guard.

- [ ] **Step 4: Run the gate.**
- [ ] **Step 5: Commit**

```bash
git add src/adapters/mergify-http.ts src/adapters/mergify-http.test.ts src/adapters/fake-fetch.ts
git commit -m "feat(adapters): Mergify transport, auth-failure mapping, queue and dequeue"
```

### Task 14: Mergify HTTP adapter — queue reading and departures
**Risk:** normal

**Files:**
- Modify: `src/adapters/mergify-http.ts`
- Test: `src/adapters/mergify-http.test.ts`

**Interfaces:**
- Consumes: Task 13's `request`; `QueueReading`, `QueueEntry`, `DepartureEvent`.
- Produces: `read`, `departuresSince` on the client.

Wire shapes at `Mergify-Version: 2026-12-14` (only the fields the adapter reads):
- `GET /repos/{o}/{r}/merge-queue/status` → `{ batches: [{ estimated_merge_at: string|null, checks_summary: { passed: number, total: number }, pull_requests: [{ number: number, estimated_merge_at?: string|null }] }], waiting_pull_requests: [{ number, estimated_merge_at?: string|null }], pause?: { paused: boolean } | null }`.
- `GET /repos/{o}/{r}/logs?event_type=action.queue.leave&received_from=<ISO 8601 with Z>&per_page=100` → `{ events: [{ received_at: string, pull_request: number|null, type: 'action.queue.leave', metadata: { reason: string, merged: boolean, dequeue_code: string, batch_id: string|null, unsuccessful_checks: [{ name: string }] } }] }`; the next page is the `Link` header's `rel="next"` URL.

- [ ] **Step 1: Write the failing tests.**

```ts
test('the reading lists batched then waiting pull requests in order, with position, the one ahead, checks and ETA', async () => {
  const c = client([['GET', '/repos/acme/api/merge-queue/status', { status: 200, body: {
    batches: [{ estimated_merge_at: '2026-12-30T10:12:00Z', checks_summary: { passed: 45, total: 67, failed: 0 }, pull_requests: [{ number: 412 }, { number: 420, estimated_merge_at: '2026-12-30T10:20:00Z' }] }],
    waiting_pull_requests: [{ number: 415 }], pause: { paused: true } } }]])
  assert.deepEqual(await c.api.read(repo), ok({ paused: true, entries: [
    { number: 412, position: 1, ahead: null, checks: { passed: 45, total: 67 }, estimatedMergeAt: Date.parse('2026-12-30T10:12:00Z') },
    { number: 420, position: 2, ahead: 412, checks: { passed: 45, total: 67 }, estimatedMergeAt: Date.parse('2026-12-30T10:20:00Z') },
    { number: 415, position: 3, ahead: 420, checks: null, estimatedMergeAt: null }] }))
})
test('an empty queue and an absent pause read cleanly', async () => {
  assert.deepEqual(await client([['GET', '/repos/acme/api/merge-queue/status', { status: 200, body: { batches: [], waiting_pull_requests: [] } }]]).api.read(repo), ok({ entries: [], paused: false }))
})
test('a 404 on the status means no Mergify queue', async () => {
  assert.deepEqual(await client([['GET', '/repos/acme/api/merge-queue/status', { status: 404, body: { detail: 'Not found' } }]]).api.read(repo), refuse('no-merge-queue', 'Not found'))
})
test('a status body missing a required field is unexpected-response', async () => {
  for (const body of [{ batches: [] }, { batches: [{ pull_requests: [{ number: '412' }] }], waiting_pull_requests: [] }])
    assert.deepEqual(await client([['GET', '/repos/acme/api/merge-queue/status', { status: 200, body }]]).api.read(repo), refuse('unexpected-response'))
})
test('departures are asked for by event type with an explicit received_from', async () => {
  const c = client([['GET', '/repos/acme/api/logs', { status: 200, body: { events: [] } }]]); await c.api.departuresSince(repo, Date.parse('2026-12-29T09:00:00Z'))
  assert.equal(c.fetch.calls[0].url, 'https://api.mergify.com/v1/repos/acme/api/logs?event_type=action.queue.leave&received_from=2026-12-29T09%3A00%3A00.000Z&per_page=100')
})
test('a leave event maps to a departure; events without a pull request are skipped; an unknown dequeue code is kept as is', async () => {
  const c = client([['GET', '/repos/acme/api/logs', { status: 200, body: { events: [
    { received_at: '2026-12-30T09:59:50Z', pull_request: 409, type: 'action.queue.leave', metadata: { reason: 'The check `ci / test` failed', merged: false, dequeue_code: 'SOMETHING_NEW', batch_id: 'b-1', unsuccessful_checks: [{ name: 'ci / test' }] } },
    { received_at: '2026-12-30T09:59:51Z', pull_request: null, type: 'action.queue.leave', metadata: { reason: '', merged: false, dequeue_code: 'PR_DEQUEUED', batch_id: null, unsuccessful_checks: [] } }] } }]])
  assert.deepEqual(await c.api.departuresSince(repo, 0), ok([{ number: 409, at: Date.parse('2026-12-30T09:59:50Z'), merged: false, code: 'SOMETHING_NEW', reason: 'The check `ci / test` failed', batchId: 'b-1', failedChecks: ['ci / test'] }]))
})
test('pages are followed through the Link header, on the Mergify host only, for at most five pages', async () => {
  // page 1 links to https://api.mergify.com/v1/repos/acme/api/logs?cursor=2 ; page 2 links to https://example.invalid/steal
  const c = pagedLogs(); const r = await c.api.departuresSince(repo, 0)
  assert.equal(r.ok && r.value.length, 2); assert.deepEqual(c.fetch.calls.map((x) => new URL(x.url).host), ['api.mergify.com', 'api.mergify.com'])
  const endless = endlessLogs(); await endless.api.departuresSince(repo, 0); assert.equal(endless.fetch.calls.length, 5)
})
test('owner and repository names are path-encoded', async () => {
  const c = client([['GET', '/repos/', { status: 200, body: { batches: [], waiting_pull_requests: [] } }]]); await c.api.read({ owner: 'ac me', name: 'a/pi' })
  assert.equal(c.fetch.calls[0].url, 'https://api.mergify.com/v1/repos/ac%20me/a%2Fpi/merge-queue/status')
})
```

- [ ] **Step 2: Run `bun run test`** — Expected: FAIL on these assertions.
- [ ] **Step 3: Implement** with one hand-written guard per response. The entry ETA is the pull request's own `estimated_merge_at`, else its batch's. A `Link` next URL is followed only when its origin is `https://api.mergify.com`.
- [ ] **Step 4: Run the gate.**
- [ ] **Step 5: Commit**

```bash
git add src/adapters/mergify-http.ts src/adapters/mergify-http.test.ts
git commit -m "feat(adapters): read the merge queue and its departures"
```

### Task 15: Mergify HTTP adapter — Test Engine
**Risk:** normal

**Files:**
- Modify: `src/adapters/mergify-http.ts`
- Test: `src/adapters/mergify-http.test.ts`

**Interfaces:**
- Consumes: Task 13's `request`; `mergeVerdicts` (Task 4).
- Produces: `backlog`, `verdicts`, `failedTests`, `failures`, `quarantine` on the client.

Wire shapes under `/ci/{o}/repositories/{r}`:
- `GET search/tests?health_status=flaky&health_status=broken&per_page=100` (backlog) and `GET search/tests?test_name=<n>&test_name=<n>…&per_page=100` (verdicts) → `{ tests: [{ test_id: string, test_name: string, state: 'quarantined'|'skipped'|null, health_status: 'healthy'|'dormant'|'flaky'|'broken', failed_executions_impact: 'low'|'medium'|'high'|null }] }`, one row per test, pipeline and job; `Link` pagination.
- `GET test-selection/batches/{batch_id}/failure-first` → `{ failed_jobs: [{ failing_tests: string[] }] }`.
- `GET tests/{test_id}/failures` → `{ failures: [{ exception_type: string, exception_message: string, failure_count: number }] }`.
- `POST test-states` body `{ state: 'quarantined', test_name, reason, unquarantine_when_healthy: true }` → 201.

- [ ] **Step 1: Write the failing tests.**

```ts
test('the backlog asks for flaky and broken tests and merges the rows of one test', async () => {
  const c = client([['GET', '/ci/acme/repositories/api/search/tests', { status: 200, body: { tests: [
    { test_id: 't-1', test_name: 'test_login_timeout', state: null, health_status: 'flaky', failed_executions_impact: 'low' },
    { test_id: 't-1', test_name: 'test_login_timeout', state: 'quarantined', health_status: 'flaky', failed_executions_impact: 'high' },
    { test_id: 't-3', test_name: 'test_invoice_totals', state: 'skipped', health_status: 'broken', failed_executions_impact: null }] } }]])
  assert.deepEqual(await c.api.backlog(repo), ok({ truncated: false, tests: [
    { testId: 't-1', name: 'test_login_timeout', health: 'flaky', impact: 'high', quarantined: true },
    { testId: 't-3', name: 'test_invoice_totals', health: 'broken', impact: null, quarantined: false }] }))
  assert.equal(c.fetch.calls[0].url, 'https://api.mergify.com/v1/ci/acme/repositories/api/search/tests?health_status=flaky&health_status=broken&per_page=100')
})
test('the backlog stops after two pages and says it is truncated', async () => { const c = endlessTests(); const r = await c.api.backlog(repo); assert.equal(r.ok && r.value.truncated, true); assert.equal(c.fetch.calls.length, 2) })
test('verdicts ask by name, encoding awkward names', async () => {
  const c = client([['GET', '/ci/acme/repositories/api/search/tests', { status: 200, body: { tests: [] } }]])
  await c.api.verdicts(repo, ['tests/auth/test_login.py::TestLogin::test_timeout[chrome 120]', 'a&b=c'])
  assert.equal(c.fetch.calls[0].url, 'https://api.mergify.com/v1/ci/acme/repositories/api/search/tests?test_name=tests%2Fauth%2Ftest_login.py%3A%3ATestLogin%3A%3Atest_timeout%5Bchrome%20120%5D&test_name=a%26b%3Dc&per_page=100')
})
test('verdicts for no names make no request', async () => { const c = client([]); assert.deepEqual(await c.api.verdicts(repo, []), ok([])); assert.equal(c.fetch.calls.length, 0) })
test('failed tests of a batch are flattened, de-duplicated and capped at 50', async () => {
  const c = client([['GET', '/ci/acme/repositories/api/test-selection/batches/b-1/failure-first', { status: 200, body: { failed_jobs: [{ failing_tests: ['test_login_timeout', 'test_a'] }, { failing_tests: ['test_login_timeout', ...Array.from({ length: 60 }, (_, i) => `t${i}`)] }] } }]])
  const r = await c.api.failedTests(repo, 'b-1'); assert.equal(r.ok && r.value.length, 50); assert.deepEqual(r.ok && r.value.slice(0, 3), ['test_login_timeout', 'test_a', 't0'])
})
test('failure samples map type, message and count', async () => {
  const c = client([['GET', '/ci/acme/repositories/api/tests/t-1/failures', { status: 200, body: { failures: [{ id: 'f-1', exception_type: 'TimeoutError', exception_message: 'login took 31s', failure_count: 14 }] } }]])
  assert.deepEqual(await c.api.failures(repo, 't-1'), ok([{ exceptionType: 'TimeoutError', message: 'login took 31s', count: 14 }]))
})
test('quarantine always sets auto-unquarantine and sends the reason', async () => {
  const c = client([['POST', '/ci/acme/repositories/api/test-states', { status: 201, body: { id: 's-1' } }]])
  assert.deepEqual(await c.api.quarantine(repo, 'test_login_timeout', 'Quarantined from the Mergify plugin for Orca.'), ok(undefined))
  assert.deepEqual(JSON.parse(c.fetch.calls[0].body!), { state: 'quarantined', test_name: 'test_login_timeout', reason: 'Quarantined from the Mergify plugin for Orca.', unquarantine_when_healthy: true })
  assert.equal(c.fetch.calls[0].headers['Content-Type'], 'application/json')
})
for (const [status, code, refusal] of [[402, 'SUBSCRIPTION_FEATURE_REQUIRED', 'quarantine-not-in-plan'], [403, 'REPOSITORY_WRITE_ROLE_REQUIRED', 'write-role-required'], [409, 'TEST_STATE_OVERLAP', 'already-quarantined'], [422, 'TEST_NAME_GOES_BY_TOO_MANY_TESTS', 'ambiguous-test-name']] as const)
  test(`quarantine relays ${code}`, async () => {
    const c = client([['POST', '/ci/acme/repositories/api/test-states', { status, body: { detail: 'No.', error_code: code } }]])
    assert.deepEqual(await c.api.quarantine(repo, 'test_login_timeout', 'r'), refuse(refusal, 'No.'))
  })
test('the three empty states are told apart on a Test Engine read', async () => {
  const one = (status: number, body: unknown) => client([['GET', '/ci/acme/repositories/api/search/tests', { status, body }]]).api.backlog(repo)
  assert.deepEqual(await one(402, { detail: 'Plan.', error_code: 'SUBSCRIPTION_FEATURE_REQUIRED' }), refuse('quarantine-not-in-plan', 'Plan.'))
  assert.deepEqual(await one(404, { detail: 'Not found' }), refuse('test-engine-not-set-up', 'Not found'))
  assert.deepEqual(await one(422, { detail: 'Branch.', error_code: 'TEST_BRANCH_NOT_TRACKED' }), refuse('branch-not-tracked', 'Branch.'))
})
```

- [ ] **Step 2: Run `bun run test`** — Expected: FAIL on these assertions.
- [ ] **Step 3: Implement** with guards per response. A health or impact value outside the known sets makes the whole response `unexpected-response`. On `/ci/…` paths a 404 with no `error_code` is `test-engine-not-set-up`.
- [ ] **Step 4: Run the gate.**
- [ ] **Step 5: Commit**

```bash
git add src/adapters/mergify-http.ts src/adapters/mergify-http.test.ts
git commit -m "feat(adapters): read Test Engine verdicts and quarantine a test"
```

### Task 16: Local CLI adapter — repository and pull request locator
**Risk:** normal

**Files:**
- Create: `src/adapters/local-cli.ts`, `src/adapters/fake-exec.ts` (test support)
- Test: `src/adapters/local-cli.test.ts`

**Interfaces:**
- Consumes: `ExecFile`, `ProgramMissingError`, `ExecTimeoutError` (Task 1); `PullRequestLocator`.
- Produces: `createLocalCli` with `repository`, `pullRequest`, `forget`. `fakeExec(script)` in `fake-exec.ts`: `script(file, args, options)` returns an `ExecResult` or throws; it records `calls`.

- [ ] **Step 1: Write the failing tests.**

```ts
test('repository identity and default branch come from one gh call in the workspace path', async () => {
  const x = cli(() => ({ exitCode: 0, stdout: '{"nameWithOwner":"acme/api","defaultBranchRef":{"name":"main"}}', stderr: '' }))
  assert.deepEqual(await x.cli.repository('/work/api'), ok({ repository: { owner: 'acme', name: 'api' }, defaultBranch: 'main' }))
  assert.deepEqual(x.exec.calls, [{ file: 'gh', args: ['repo', 'view', '--json', 'nameWithOwner,defaultBranchRef'], options: { cwd: '/work/api', timeoutMs: 15_000 } }])
})
test('an empty or absent default branch is an empty string', async () => {
  for (const out of ['{"nameWithOwner":"acme/api","defaultBranchRef":{"name":""}}', '{"nameWithOwner":"acme/api","defaultBranchRef":null}'])
    assert.equal(((await cli(() => ({ exitCode: 0, stdout: out, stderr: '' })).cli.repository('/work/api')) as any).value.defaultBranch, '')
})
test('a folder gh cannot resolve to a GitHub repository is null, not a refusal', async () => {
  assert.deepEqual(await cli(() => ({ exitCode: 1, stdout: '', stderr: 'no git remotes found' })).cli.repository('/work/notes'), ok(null))
})
test('a pull request is resolved by branch with its state', async () => {
  const x = cli(() => ({ exitCode: 0, stdout: '{"number":412,"state":"OPEN","isDraft":false,"headRefName":"fix/cache-eviction","baseRefName":"main","url":"https://github.com/acme/api/pull/412"}', stderr: '' }))
  assert.deepEqual(await x.cli.pullRequest('/work/api-cache', 'fix/cache-eviction'), ok({ number: 412, state: 'open', headBranch: 'fix/cache-eviction', baseBranch: 'main', url: 'https://github.com/acme/api/pull/412' }))
  assert.deepEqual(x.exec.calls[0].args, ['pr', 'view', '--json', 'number,state,isDraft,headRefName,baseRefName,url', '--', 'fix/cache-eviction'])
})
for (const [state, isDraft, expected] of [['OPEN', true, 'draft'], ['MERGED', false, 'merged'], ['CLOSED', false, 'closed']] as const)
  test(`gh state ${state}${isDraft ? ' draft' : ''} is ${expected}`, async () => { /* same call, assert value.state === expected */ })
test('no pull request for the branch is null', async () => {
  assert.deepEqual(await cli(() => ({ exitCode: 1, stdout: '', stderr: 'no pull requests found for branch "fix/cache-eviction"' })).cli.pullRequest('/work/api-cache', 'fix/cache-eviction'), ok(null))
})
test('exit 4 is gh not logged in; a missing gh is cli-missing; a timeout is unavailable; other failures are unknown', async () => {
  assert.deepEqual(await cli(() => ({ exitCode: 4, stdout: '', stderr: 'gh auth login' })).cli.pullRequest('/w', 'b'), refuse('cli-not-logged-in', 'gh'))
  assert.deepEqual(await cli(() => { throw new ProgramMissingError() }).cli.pullRequest('/w', 'b'), refuse('cli-missing', 'gh'))
  assert.deepEqual(await cli(() => { throw new ExecTimeoutError() }).cli.pullRequest('/w', 'b'), refuse('unavailable', 'gh'))
  assert.deepEqual(await cli(() => ({ exitCode: 1, stdout: '', stderr: 'HTTP 502' })).cli.pullRequest('/w', 'b'), refuse('unknown', 'gh'))
})
test('output that is not the expected JSON is unexpected-response', async () => {
  for (const stdout of ['', 'not json', '{"number":"412"}']) assert.deepEqual(await cli(() => ({ exitCode: 0, stdout, stderr: '' })).cli.pullRequest('/w', 'b'), refuse('unexpected-response', 'gh'))
})
test('the branch always follows --, so one that looks like a flag cannot be read as an option', async () => {
  const x = cli(() => ({ exitCode: 1, stdout: '', stderr: 'no pull requests found' })); await x.cli.pullRequest('/w', '--web')
  assert.deepEqual(x.exec.calls[0].args, ['pr', 'view', '--json', 'number,state,isDraft,headRefName,baseRefName,url', '--', '--web'])
})
test('answers are cached per path and branch, nulls included; refusals are not; fresh and forget bypass the cache', async () => {
  const x = cli(prOk); await x.cli.pullRequest('/w', 'b'); await x.cli.pullRequest('/w', 'b'); assert.equal(x.exec.calls.length, 1)
  await x.cli.pullRequest('/w', 'b', { fresh: true }); assert.equal(x.exec.calls.length, 2)
  x.cli.forget(); await x.cli.pullRequest('/w', 'b'); await x.cli.repository('/w'); await x.cli.repository('/w'); assert.equal(x.exec.calls.length, 4)
  const bad = cli(() => ({ exitCode: 4, stdout: '', stderr: '' })); await bad.cli.pullRequest('/w', 'b'); await bad.cli.pullRequest('/w', 'b'); assert.equal(bad.exec.calls.length, 2)
})
```

- [ ] **Step 2: Run `bun run test`** — Expected: FAIL on these assertions.
- [ ] **Step 3: Implement.** "No pull request" is exit 1 with stderr matching `/no pull requests? found/i`; "not a GitHub repository" is exit 1 of `gh repo view` with stderr matching `/not a git repository|no git remotes found|none of the git remotes/i`; every other failure is a refusal, so it is neither cached nor mistaken for an answer. A pull request whose `headRefName` is not the branch asked for is null, as gh reads `123` or `#123` as a pull request number. Refusal `detail` is the program name only; stderr is never copied into a refusal or a log.
- [ ] **Step 4: Run the gate.**
- [ ] **Step 5: Commit**

```bash
git add src/adapters/local-cli.ts src/adapters/local-cli.test.ts src/adapters/fake-exec.ts
git commit -m "feat(adapters): locate repositories and pull requests through gh"
```

### Task 17: Local CLI adapter — token import
**Risk:** high

**Files:**
- Modify: `src/adapters/local-cli.ts`
- Test: `src/adapters/local-cli.test.ts`

**Interfaces:**
- Consumes: Task 16's `createLocalCli` and `fakeExec`.
- Produces: `importToken` on the same object (`TokenImporter`).

- [ ] **Step 1: Write the failing tests.**

```ts
test('the token is read once from the mergify CLI, pinned to the Mergify API URL', async () => {
  const x = cli(() => ({ exitCode: 0, stdout: 'mut_test_0000\n', stderr: '' })); assert.deepEqual(await x.cli.importToken(), ok('mut_test_0000'))
  assert.deepEqual(x.exec.calls, [{ file: 'mergify', args: ['auth', 'token', '--api-url', 'https://api.mergify.com'], options: { timeoutMs: 15_000 } }])
})
test('the import is never cached', async () => { const x = cli(() => ({ exitCode: 0, stdout: 'mut_test_0000', stderr: '' })); await x.cli.importToken(); await x.cli.importToken(); assert.equal(x.exec.calls.length, 2) })
for (const stdout of ['', 'Not logged in', 'mut_test_0000 extra', 'mut_a\nmut_b', 'token: mut_test_0000', 'ghp_other'])
  test(`output ${JSON.stringify(stdout)} is not taken for a token`, async () => assert.deepEqual(await cli(() => ({ exitCode: 0, stdout, stderr: '' })).cli.importToken(), refuse('cli-not-logged-in', 'mergify')))
test('a failing or missing mergify CLI is told apart', async () => {
  assert.deepEqual(await cli(() => ({ exitCode: 1, stdout: '', stderr: 'run mergify auth login' })).cli.importToken(), refuse('cli-not-logged-in', 'mergify'))
  assert.deepEqual(await cli(() => { throw new ProgramMissingError() }).cli.importToken(), refuse('cli-missing', 'mergify'))
})
test('nothing the CLI printed appears in a refusal', async () => {
  const r = await cli(() => ({ exitCode: 1, stdout: 'mut_test_0000', stderr: 'mut_test_0000' })).cli.importToken(); assert.ok(!JSON.stringify(r).includes('mut_test_0000'))
})
test('an exec failure of any kind yields a refusal without the error object', async () => {
  const r = await cli(() => { throw Object.assign(new Error('boom mut_test_0000'), { stdout: 'mut_test_0000' }) }).cli.importToken()
  assert.deepEqual(r, refuse('unknown', 'mergify'))
})
```

- [ ] **Step 2: Run `bun run test`** — Expected: FAIL on these assertions.
- [ ] **Step 3: Implement.** A token is the trimmed stdout when it is one line with no whitespace starting with `mut_`. The function takes no logger and returns nothing but the `Result`. (`MERGIFY_TOKEN` in the environment overrides the CLI's stored login; that is the CLI's behaviour and is left alone.)
- [ ] **Step 4: Run the gate.**
- [ ] **Step 5: Commit**

```bash
git add src/adapters/local-cli.ts src/adapters/local-cli.test.ts
git commit -m "feat(adapters): import the Mergify token from the CLI login"
```

### Task 18: Orca adapter — credentials
**Risk:** high

**Files:**
- Create: `src/adapters/orca/credentials.ts`, `src/adapters/orca/mount.ts` (test support)
- Test: `src/adapters/orca/credentials.test.ts`

**Interfaces:**
- Consumes: `Credentials`, `Result`; `OrcaWorkerApi` (type-only).
- Produces: `createCredentials`. `mountOrca(hostOptions)` in `mount.ts`: `mountWorker({ default: (orca) => { captured = orca } }, { host: mockHost(hostOptions) })` and returns `{ orca, host, worker }`; every Orca adapter test uses it.

- [ ] **Step 1: Write the failing tests.**

```ts
test('the token is stored only in secrets, under one key', async () => {
  const m = await mountOrca({}); const c = createCredentials(m.orca)
  assert.deepEqual(await c.store('mut_test_0000'), ok(undefined)); assert.equal(await c.token(), 'mut_test_0000')
  assert.deepEqual(m.host.data().secrets, { 'mergify.token': 'mut_test_0000' }); assert.deepEqual(m.host.data().storage, {}); assert.deepEqual(m.host.data().settings, {})
  assert.deepEqual(m.worker.logs, []); assert.deepEqual(m.worker.refusals, [])
})
test('absent is null; clear removes it; clearing twice is fine', async () => {
  const m = await mountOrca({ secrets: { 'mergify.token': 'mut_test_0000' } }); const c = createCredentials(m.orca)
  await c.clear(); await c.clear(); assert.equal(await c.token(), null); assert.deepEqual(m.host.data().secrets, {})
})
test('when secrets cannot be protected at rest the token is refused, not stored', async () => {
  const m = await mountOrca({ results: { 'secrets.protection': { status: 'unavailable' } } })
  assert.deepEqual(await createCredentials(m.orca).store('mut_test_0000'), refuse('secrets-unavailable')); assert.deepEqual(m.host.data().secrets, {})
})
test('a failing secrets store is a refusal that carries no token', async () => {
  const m = await mountOrca({ results: { 'secrets.set': () => { throw hostError('action_failed', 'could not write mut_test_0000') } } })
  const r = await createCredentials(m.orca).store('mut_test_0000'); assert.deepEqual(r, refuse('secrets-unavailable')); assert.deepEqual(m.worker.logs, [])
})
test('an unreadable secrets store reads as not connected rather than throwing', async () => {
  const m = await mountOrca({ results: { 'secrets.get': () => { throw hostError('unavailable') } } }); assert.equal(await createCredentials(m.orca).token(), null)
})
```

- [ ] **Step 2: Run `bun run test`** — Expected: FAIL on these assertions.
- [ ] **Step 3: Implement** over `orca.secrets` and `orca.host.call('secrets.protection')`. The module never calls `orca.log`.
- [ ] **Step 4: Run the gate.**
- [ ] **Step 5: Commit**

```bash
git add src/adapters/orca/credentials.ts src/adapters/orca/credentials.test.ts src/adapters/orca/mount.ts
git commit -m "feat(adapters): keep the Mergify token in Orca's encrypted secrets"
```

### Task 19: Orca adapter — tracking store
**Risk:** normal

**Files:**
- Create: `src/adapters/orca/tracking-store.ts`
- Test: `src/adapters/orca/tracking-store.test.ts`

**Interfaces:**
- Consumes: `TrackingStore`, `TrackingState`, `EMPTY_TRACKING`; `mountOrca`.
- Produces: `createTrackingStore`. Storage key: `tracking`.

- [ ] **Step 1: Write the failing tests.**

```ts
test('an updated state loads back equal, from a second store on the same host', async () => {
  const m = await mountOrca({}); assert.deepEqual(await createTrackingStore(m.orca).update(() => stored409Left), stored409Left)
  assert.deepEqual(await createTrackingStore(m.orca).load(), stored409Left); assert.deepEqual(Object.keys(m.host.data().storage), ['tracking'])
})
test('nothing stored is the empty state', async () => assert.deepEqual(await createTrackingStore((await mountOrca({})).orca).load(), EMPTY_TRACKING))
for (const bad of [42, 'x', [], { pullRequests: [] }, { pullRequests: {}, lastSeenAt: {}, dispatches: 'no' },
  { pullRequests: { 'acme/api#409': { standing: { kind: 'exploded' } } }, lastSeenAt: {}, dispatches: [] }, { pullRequests: {}, lastSeenAt: { 'acme/api': 'yesterday' }, dispatches: [] }])
  test(`stored ${JSON.stringify(bad).slice(0, 40)} is discarded for the empty state`, async () => assert.deepEqual(await createTrackingStore((await mountOrca({ storage: { tracking: bad as never } })).orca).load(), EMPTY_TRACKING))
test('load reads storage once; later loads return what was last stored', async () => {
  const m = await mountOrca({ storage: { tracking: stored409Left as never } }); const s = createTrackingStore(m.orca)
  await s.load(); await s.load(); assert.equal(m.host.callsOf('storage.get').length, 1)
  await s.update(() => EMPTY_TRACKING); assert.deepEqual(await s.load(), EMPTY_TRACKING)
})
test('an unavailable host loads the empty state and a failed write does not throw', async () => {
  const m = await mountOrca({ results: { 'storage.get': () => { throw hostError('unavailable') }, 'storage.set': () => { throw hostError('unavailable') } } })
  const s = createTrackingStore(m.orca); assert.deepEqual(await s.load(), EMPTY_TRACKING); await s.update(() => stored409Left); assert.deepEqual(await s.load(), stored409Left)
})
test('updates made at once run one after the other, each on the state the last one left', async () => {
  const m = await mountOrca({}); const s = createTrackingStore(m.orca); const seen = (key: string) => (t: TrackingState) => ({ ...t, lastSeenAt: { ...t.lastSeenAt, [key]: 1 } })
  await Promise.all([s.update(seen('acme/api')), s.update(seen('acme/web'))])
  assert.deepEqual((await createTrackingStore(m.orca).load()).lastSeenAt, { 'acme/api': 1, 'acme/web': 1 })
})
test('an update that returns the state it was given writes nothing', async () => {
  const m = await mountOrca({}); await createTrackingStore(m.orca).update((t) => t); assert.equal(m.host.callsOf('storage.set').length, 0)
})
test('a change that throws rejects its own update and does not block the next', async () => {
  const s = createTrackingStore((await mountOrca({})).orca); await assert.rejects(s.update(() => { throw new Error('boom') }))
  assert.deepEqual(await s.update(() => stored409Left), stored409Left)
})
```

- [ ] **Step 2: Run `bun run test`** — Expected: FAIL on these assertions.
- [ ] **Step 3: Implement** `update` as a queue of one: each change starts when the write before it has settled. Use a hand-written `isTrackingState` guard that checks every level, including each standing's `kind` and fields. There is no version field and no migration: a value that fails the guard is discarded.
- [ ] **Step 4: Run the gate.**
- [ ] **Step 5: Commit**

```bash
git add src/adapters/orca/tracking-store.ts src/adapters/orca/tracking-store.test.ts
git commit -m "feat(adapters): persist tracking state in plugin storage"
```

### Task 19a: A host that does not answer is a failure, not an empty list
**Risk:** high

Approved change to a shared contract. A failed `workspace.list` came back as `[]`, so one hiccup in a refresh read as "every workspace was removed": it ended every fix dispatch (allowing a second agent at the same target) and dropped every queued row. **Tasks 7–12 and 20's code is already on the branch**; this task changes it as it stands.

**Files:**
- Modify: `src/application/ports.ts`, `src/application/fakes.ts`, `src/application/watch-harness.ts`, `src/application/watch-queue.ts`, `src/application/queue-pull-request.ts`, `src/application/dispatch-fix.ts`, `src/adapters/orca/workspaces.ts`
- Test: the test file beside each changed module

**Interfaces:**
- Produces: `Workspaces.local`, `projects` and `focused` answer a `Result` (Shared Contracts); the refusal code `host-unavailable`; a failed run that saves nothing and is retried later, not every second.

**Rules.**
- A refresh whose workspace or project listing is refused stops there: no lookup, no Mergify call, nothing saved, no notice. It publishes the state it already had with that refusal in `problems`, provided the token is still the one it started with, and it resolves.
- A run that throws likewise saves nothing further, publishes the state it had with the `unknown` refusal, and rejects.
- Both count as failed runs. After `n` failed runs in a row `nextDelayMs()` is at least what is left of `pollDelayMs({ baseMs: activeMs, failures: n })` since the last one; a run that completes resets the count. An explicit `refresh()` still runs at once.
- A caller who asked during a run gets the run that follows even when the first one failed; the flight rejects only when its last run did.
- `queueFocused`/`dequeueFocused` and `dispatch` relay the refusal instead of answering `no-workspace` or `no-project`.

- [ ] **Step 1: Write the failing tests.** `harness` gains `localRefusal` and `projectsRefusal`.

```ts
for (const over of [{ localRefusal: 'host-unavailable' }, { projectsRefusal: 'host-unavailable' }] as const)
  test(`a refused listing (${Object.keys(over)[0]}) changes nothing that is stored and says why`, async () => {
    const before = { ...stored409LeftAnd412Queued, dispatches: [dispatchLogin] }
    const h = harness({ tracking: before, ...over }); await h.watch.restore(); await h.watch.refresh()
    assert.deepEqual(h.store.current(), before); assert.deepEqual(h.watch.state().tracking, before); assert.equal(h.watch.state().connected, true)
    assert.deepEqual(h.watch.state().problems, [{ code: 'host-unavailable', detail: null }]); assert.deepEqual([h.mergeQueue.calls.length, h.notifier.notices.length], [0, 0])
  })
test('failed runs back off and a completed one resets them', async () => {
  /* localRefusal: after 1 failed run nextDelayMs is 60_000, after 2 it is 120_000; advancing the clock 20_000 takes 20_000 off; once local answers again, nextDelayMs is the repository's own delay */
})
test('a run that throws backs off too, keeps the state it had, and rejects', async () => { /* mergeQueue.read throws → rejects; problems [unknown]; nextDelayMs 60_000 */ })
test('a caller waiting on a run that fails still gets the next one', async () => {
  /* hold the first read; call refresh({ full: true }) meanwhile; make the held read throw, then answer → both promises resolve, and the queue was read twice */
})
test('the focused commands and a dispatch relay a host that does not answer', async () => { /* notice result refuse('host-unavailable'); dispatch → refuse('host-unavailable'), nothing launched */ })
// workspaces adapter
test('a host that does not answer is a refusal; a truncated list is logged once', async () => { /* local, projects and focused each → refuse('host-unavailable'); focused also when only readContext fails */ })
```

Write the sketched bodies out in full. In the workspaces adapter test, the lists now arrive in `ok(…)`.

- [ ] **Step 2: Run `bun run test`** — Expected: FAIL on these assertions (change the port and the fakes first, so that nothing fails for a missing name).
- [ ] **Step 3: Implement** the rules above. A failure is never turned into an empty value on the way.
- [ ] **Step 4: Run the gate.**
- [ ] **Step 5: Commit** the files above with `fix: treat a host that does not answer as a failure`.

### Task 19b: The tracking store and the token — failures are reported, not deferred
**Risk:** high

`createTrackingStore` keeps every change made while storage cannot be read, without limit, and replays them later. Now that a refresh can fail and be retried (Task 19a), the store has no need to.

**Files:**
- Modify: `src/application/ports.ts`, `src/application/fakes.ts`, `src/application/connection.ts`, `src/application/watch-queue.ts`, `src/adapters/orca/tracking-store.ts`, `src/adapters/orca/credentials.ts`
- Test: the test file beside each changed module

**Interfaces:**
- Produces: `load` and `update` reject while the stored state cannot be read; `Credentials.clear` and `Connection.disconnect` answer a `Result`; the `disconnect-refused` notice kind (type only; presented in Task 23, sent in Task 27).

**Rules.**
- While the key cannot be read, `load` and `update` reject with a plain `Error('tracking state could not be read')` and change nothing; the next call reads again. Remove the deferral. A failed **write** still keeps the new state in memory, as now.
- `restore()` never rejects: when the state cannot be read it reports connected with nothing tracked, and the next refresh loads it.
- `clear` answers `refuse('secrets-unavailable')` when Orca cannot delete the secret. `disconnect` then stops and relays it: the token is still stored, so nothing else is reset.
- Once the token is cleared, a failed reset does not stop `disconnect`: with no token nothing is shown, and connecting resets again before it uses anything.
- When the reset fails while **connecting**, the new token is cleared again and the answer is `refuse('host-unavailable')`, so one account's token never runs over another's tracked state.

- [ ] **Step 1: Write the failing tests**, one per rule. In `tracking-store.test.ts` replace the three tests that pin the deferral ('an unavailable host loads the empty state and a failed write does not throw', 'an update whose read fails keeps what was stored', 'changes made while storage cannot be read are all applied, in order, once it can') with: a failed read rejects both calls and leaves storage untouched; the call after a failed read reads again and succeeds; a failed write does not reject and later loads return the new state.
- [ ] **Step 2: Run `bun run test`** — Expected: FAIL on these assertions.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the gate.**
- [ ] **Step 5: Commit** the files above with `fix: report unreadable tracking state and an undeleted token`.

### Task 19c: A queued pull request stays tracked until it settles
**Risk:** high

Approved change to the design's tracking rule. A row was dropped as soon as its branch was no longer checked out, so requeueing from a workspace that had moved on, or switching branch while queued, lost the pull request and its outcome. This supersedes Task 7's drop rule for `requested` and `queued` rows.

**Files:**
- Modify: `src/application/watch-queue.ts`, `src/application/watch-harness.ts`
- Test: `src/application/watch-queue.test.ts`

**Rules.**
- A row whose standing is `requested`, `queued` or `left` is kept whatever became of its workspace. `not-queued` and `merged` rows follow the existing rule.
- A repository is covered while a `requested` or `queued` row belongs to it, even when no project or workspace of it is left: `{ defaultBranch: '', projectIds: [] }`. Otherwise its queue would never be read and the row never settle.
- When a queued row is missing from the reading with no departure event, its fresh lookup uses its own workspace's path if that workspace still exists, else the path of any local project or workspace of the same repository. An answer for another pull request number is not its state. When there is nowhere to ask, or no pull request of that number answers, its last known state decides, so the row settles as `left` with no reason and does not stay queued for ever. A **refused** lookup still keeps the standing.

- [ ] **Step 1: Write the failing tests.** Change 'a pull request whose workspace is gone is dropped unless its row is a left row' to expect both #412 (left) and #415 (queued, in the reading) to be kept and a `not-queued` row to be dropped. Add:

```ts
test('a requeued pull request whose workspace moved to another branch is tracked until it merges, and that is notified', async () => { /* #409 requested, ws409 on 'fix/other'; refresh with it in the reading → queued; then a merged leave event → merged and one notice; the refresh after that drops the row */ })
test('the queue of a repository with a queued row is read even when none of its projects or workspaces is left', async () => { /* workspaces [], projects [] → one read; repositories has acme/api with no projects and an empty default branch */ })
test('a queued row that vanished without an event is looked up from another checkout of its repository', async () => { /* workspace gone, project left; freshState merged → merged, and the lookup used /work/api */ })
test('with nowhere to ask, or another number under its branch, it settles as left without a reason', async () => {})
test('a refused lookup keeps it queued', async () => {})
```

Write the bodies out in full.

- [ ] **Step 2: Run `bun run test`** — Expected: FAIL on these assertions.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the gate.**
- [ ] **Step 5: Commit** the files above with `feat(application): track a queued pull request until it settles`.

### Task 19d: Refresh one repository after an action
**Risk:** normal

A repository's next read was fixed at its last one, so after Queue on an idle repository a plain refresh read nothing for up to five minutes. Using a full refresh instead would drop the lookup cache and ignore a rate limit on every press.

**Files:**
- Modify: `src/application/watch-queue.ts`, `src/application/queue-pull-request.ts`, `src/application/test-backlog.ts`
- Test: the test file beside each

**Rules.**
- `refresh({ repository })` reads that repository's queue now when its status is `ok`; one that is `failing` keeps its backoff, and one marked `no-queue` or `inaccessible` stays marked. Other repositories are read only when due, and the lookup cache is kept.
- Callers who arrive during a run are served by the one run that follows: `full` if any asked for it, and every repository any of them named.
- Queue, dequeue, quarantine and a backlog load that ended a dispatch pass the repository they acted on.

- [ ] **Step 1: Write the failing tests**, one per rule, plus: after `queue` on an idle repository, `nextDelayMs()` is the active interval; two named repositories asked for during one run are both read by the next.
- [ ] **Step 2: Run `bun run test`** — Expected: FAIL on these assertions.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the gate.**
- [ ] **Step 5: Commit** the files above with `fix(application): read a repository's queue right after acting on it`.

### Task 19e: The backlog forgets everything on reset
**Risk:** normal

**Files:**
- Modify: `src/application/test-backlog.ts`
- Test: `src/application/test-backlog.test.ts`

A `quarantine-not-in-plan` answer asked for before `reset()` and arriving after it marks the repository again, so the next account sees the last one's plan note.

- [ ] **Step 1: Write the failing tests:** for `select` and for `quarantine`, hold the answer, call `reset()`, release `refuse('quarantine-not-in-plan')`, then `select` the same repository again → `backlog` is asked and its tests are shown.
- [ ] **Step 2: Run `bun run test`** — Expected: FAIL on these assertions.
- [ ] **Step 3: Implement** with a count of resets, taken before each call and compared before marking; `turn` also advances on every load, so it cannot serve.
- [ ] **Step 4: Run the gate.**
- [ ] **Step 5: Commit** the files above with `fix(application): drop plan answers that arrive after a reset`.

### Task 19f: Verdicts are searched in batches
**Risk:** normal

**Files:**
- Modify: `src/adapters/mergify-http.ts`
- Test: `src/adapters/mergify-http.test.ts`

`verdicts` puts every name in one query string; 50 names of 300 characters pass 15 KB, which a server or proxy may refuse.

- [ ] **Step 1: Write the failing tests:** 50 names of 300 characters go out in several requests, each URL at most 6,000 characters, every name asked for exactly once, and the verdicts merged as one answer; one refused batch refuses the whole; a single name longer than the limit still goes out, alone; a few short names are one request.
- [ ] **Step 2: Run `bun run test`** — Expected: FAIL on these assertions.
- [ ] **Step 3: Implement** by splitting the names on their encoded length and merging all pages through the existing `toVerdicts`; keep the answer all or nothing.
- [ ] **Step 4: Run the gate.**
- [ ] **Step 5: Commit** the files above with `fix(adapters): keep verdict searches within a safe URL length`.

### Task 20: Orca adapter — workspaces
**Risk:** normal

**Already on the branch** as commit `353d470`, changed by Task 19a to answer results. Verify that the tests below exist and the gate passes; change nothing that already meets them.

**Files:**
- Create: `src/adapters/orca/workspaces.ts`
- Test: `src/adapters/orca/workspaces.test.ts`

**Interfaces:**
- Consumes: `Workspaces`, `LocalWorkspace`, `LocalProject`; `mountOrca` (pass `events: ['workspace.created', 'workspace.removed', 'workspace.changed']` through to `mountWorker`).
- Produces: `createWorkspaces`. This is the only file that knows workspace events carry two ids.

- [ ] **Step 1: Write the failing tests.** `list = { workspaces: [row('identity:ws-412', 'local', 'fix/cache-eviction'), row('identity:ws-418', null, 'chore/bump-deps'), row('identity:ws-ssh', 'ssh:build-box', 'feat/x'), row('identity:ws-rt', 'runtime:pair', 'feat/y')], truncated: false }`; `ids(w)` is the ids `w.local()` lists.

```ts
test('only workspaces on this machine are listed, mapped field by field', async () => {
  const m = await mountOrca({ results: { 'workspace.list': list } })
  assert.deepEqual(await createWorkspaces(m.orca).local(), ok([
    { id: 'identity:ws-412', projectId: 'p-api', name: 'api-cache', path: '/work/api-cache', branch: 'fix/cache-eviction' },
    { id: 'identity:ws-418', projectId: 'p-api', name: 'api-deps', path: '/work/api-deps', branch: 'chore/bump-deps' }]))
})
test('only local git projects are listed', async () => {
  const m = await mountOrca({ results: { 'project.list': { projects: [{ id: 'p-api', name: 'api', kind: 'git', hostId: 'local', path: '/work/api' }, { id: 'p-notes', name: 'notes', kind: 'folder', hostId: 'local', path: '/work/notes' }, { id: 'p-far', name: 'far', kind: 'git', hostId: 'ssh:build-box', path: '/srv/far' }], truncated: false } } })
  assert.deepEqual(await createWorkspaces(m.orca).projects(), ok([{ id: 'p-api', name: 'api', path: '/work/api' }]))
})
test('the focused workspace is joined to its list row; a remote or unknown one is null', async () => {
  const at = async (context: unknown) => createWorkspaces((await mountOrca({ results: { 'workspace.list': list, 'workspace.readContext': context } })).orca).focused().then((r) => (r.ok ? r.value : assert.fail('refused')))
  assert.equal((await at({ workspaceId: 'identity:ws-418', branch: 'chore/bump-deps', displayName: 'api-deps', terminals: [] }))?.path, '/work/api-deps')
  for (const context of [null, { branch: 'x', displayName: 'x', terminals: [] }, { workspaceId: 'identity:ws-ssh', branch: 'feat/x', displayName: 'x', terminals: [] }]) assert.equal(await at(context), null)
})
test('a removed event hides the workspace by its list id, never by its raw id, until the list agrees', async () => {
  const m = await mountOrca({ results: { 'workspace.list': list } }); const w = createWorkspaces(m.orca); w.subscribe(() => {})
  await m.worker.emit('workspace.removed', { workspaceId: 'raw-ws-412', workspaceListId: 'identity:ws-412', kind: 'worktree', path: '/work/api-cache' })
  assert.deepEqual(await ids(w), ['identity:ws-418'])
  await m.worker.emit('workspace.removed', { workspaceId: 'identity:ws-418', kind: 'worktree', path: '/work/elsewhere' })   // a raw id that happens to equal a list id
  assert.deepEqual(await ids(w), ['identity:ws-418'])
})
test('subscribers hear created and removed, and changed only when the focused branch differs from the listed one', async () => {
  const m = await mountOrca({ results: { 'workspace.list': list } }); const w = createWorkspaces(m.orca); let heard = 0; const stop = w.subscribe(() => heard++); await w.local()
  await m.worker.emit('workspace.created', { workspaceId: 'raw-ws-9', workspaceListId: 'identity:ws-9', kind: 'worktree', path: '/work/api-new', branch: 'feat/new' }); assert.equal(heard, 1)
  await m.worker.emit('workspace.changed', { context: { workspaceId: 'identity:ws-412', branch: 'fix/cache-eviction', displayName: 'api-cache', terminals: [{ id: 't1' }] } }); assert.equal(heard, 1)
  await m.worker.emit('workspace.changed', { context: { workspaceId: 'identity:ws-412', branch: 'fix/other', displayName: 'api-cache', terminals: [] } }); assert.equal(heard, 2)
  await m.worker.emit('workspace.changed', { context: null }); assert.equal(heard, 2)
  stop(); await m.worker.emit('workspace.removed', { workspaceId: 'raw-ws-412', workspaceListId: 'identity:ws-412', kind: 'worktree', path: '/work/api-cache' }); assert.equal(heard, 2)
})
test('a host that does not answer is a refusal; a truncated list is logged once', async () => {
  const down = await mountOrca({}); const w = createWorkspaces(down.orca)        // the mock answers workspace.list with unavailable by default
  for (const answer of [await w.local(), await w.projects(), await w.focused()]) assert.deepEqual(answer, refuse('host-unavailable'))
  const big = await mountOrca({ results: { 'workspace.list': { ...list, truncated: true } } }); const b = createWorkspaces(big.orca); await b.local(); await b.local()
  assert.deepEqual(big.worker.logs, ['workspace.list was truncated at 500 rows; some workspaces are not watched'])
})
test('open asks Orca with the list id and maps a failure to a refusal', async () => {
  const m = await mountOrca({ results: { 'workspace.open': { opened: true } } }); assert.deepEqual(await createWorkspaces(m.orca).open('identity:ws-412'), ok(undefined))
  assert.deepEqual(m.host.callsOf('workspace.open'), [{ workspaceId: 'identity:ws-412' }])
  assert.deepEqual(await createWorkspaces((await mountOrca({})).orca).open('identity:ws-412'), refuse('unavailable'))
})
```

- [ ] **Step 2: Run `bun run test`** — Expected: FAIL on these assertions.
- [ ] **Step 3: Implement.** Keep a set of list ids removed by events; `local()` filters by it and drops from the set any id the fresh list no longer holds (the reconcile for missed events is that every `local()` re-reads the list). Remember each listed branch by id for the `workspace.changed` comparison.
- [ ] **Step 4: Run the gate.**
- [ ] **Step 5: Commit**

```bash
git add src/adapters/orca/workspaces.ts src/adapters/orca/workspaces.test.ts
git commit -m "feat(adapters): list local workspaces and reconcile their events"
```

### Task 21: Orca adapter — fix agent launcher
**Risk:** normal

**Files:**
- Create: `src/adapters/orca/fix-agent-launcher.ts`
- Test: `src/adapters/orca/fix-agent-launcher.test.ts`

**Interfaces:**
- Consumes: `FixAgentLauncher`, `LaunchedFix`; `BRIEF_LIMIT` (Task 5); `mountOrca`.
- Produces: `createFixAgentLauncher`.

- [ ] **Step 1: Write the failing tests.** `req = { projectId: 'p-api', name: 'fix-flaky-test-login-timeout', baseBranch: 'main', agent: 'claude', brief: 'Fix test_login_timeout.' }`.

```ts
test('creates the workspace from the base branch with the agent and brief, in the background, running setup as normal', async () => {
  const m = await mountOrca({ results: { 'workspace.create': { workspaceId: 'identity:ws-fix', terminalId: 't-9' }, 'workspace.list': { workspaces: [row('identity:ws-fix', 'local', 'fix/flaky-test-login-timeout-2')], truncated: false } } })
  assert.deepEqual(await createFixAgentLauncher(m.orca).launch(req), ok({ workspaceId: 'identity:ws-fix', branch: 'fix/flaky-test-login-timeout-2', agentStarted: true }))
  assert.deepEqual(m.host.callsOf('workspace.create'), [{ projectId: 'p-api', name: 'fix-flaky-test-login-timeout', baseBranch: 'main', agent: 'claude', prompt: 'Fix test_login_timeout.' }])   // no setup, no open, no hostId
  assert.deepEqual(m.worker.refusals, [])
})
test('the branch Orca made is read back from the list; unknown when the list does not have it yet', async () => {
  const m = await mountOrca({ results: { 'workspace.create': { workspaceId: 'identity:ws-fix' }, 'workspace.list': { workspaces: [], truncated: false } } })
  assert.deepEqual(await createFixAgentLauncher(m.orca).launch(req), ok({ workspaceId: 'identity:ws-fix', branch: null, agentStarted: true }))
})
test('an agent failure after the workspace exists is a partial success naming that workspace, with no second create', async () => {
  const m = await mountOrca({ results: { 'workspace.create': () => { throw hostError('action_failed', 'agent failed to start; workspace was created: identity:ws-fix') }, 'workspace.list': { workspaces: [row('identity:ws-fix', 'local', 'fix/flaky-x')], truncated: false } } })
  assert.deepEqual(await createFixAgentLauncher(m.orca).launch(req), ok({ workspaceId: 'identity:ws-fix', branch: 'fix/flaky-x', agentStarted: false }))
  assert.equal(m.host.callsOf('workspace.create').length, 1); assert.equal(m.host.callsOf('agent.launch').length, 0)
})
test('any other failure, a setup script included, is setup-failed with Orca\'s message cut to 300 characters', async () => {
  const m = await mountOrca({ results: { 'workspace.create': () => { throw hostError('action_failed', 'setup script exited with 1' + 'x'.repeat(500)) } } })
  const r = await createFixAgentLauncher(m.orca).launch(req); assert.equal(!r.ok && r.refusal.code, 'setup-failed'); assert.equal(!r.ok && r.refusal.detail!.length, 300)
})
test('a brief over the host limit is refused before any call', async () => {
  const m = await mountOrca({}); assert.deepEqual(await createFixAgentLauncher(m.orca).launch({ ...req, brief: 'b'.repeat(4097) }), refuse('brief-too-long')); assert.equal(m.host.calls.length, 0)
})
```

- [ ] **Step 2: Run `bun run test`** — Expected: FAIL on these assertions.
- [ ] **Step 3: Implement.** The partial-success id is taken with `/workspace was created: (\S+)/` from the error message. `setup: 'skip'` is never sent.
- [ ] **Step 4: Run the gate.**
- [ ] **Step 5: Commit**

```bash
git add src/adapters/orca/fix-agent-launcher.ts src/adapters/orca/fix-agent-launcher.test.ts
git commit -m "feat(adapters): launch a fixing agent in a new workspace"
```

### Task 22: Orca adapters — notifier, status bar and settings
**Risk:** normal

**Files:**
- Create: `src/adapters/orca/notifier.ts`, `src/adapters/orca/status-bar.ts`, `src/adapters/orca/settings.ts`
- Test: `src/adapters/orca/notifier.test.ts`, `src/adapters/orca/status-bar.test.ts`, `src/adapters/orca/settings.test.ts`

**Interfaces:**
- Consumes: `Notifier`, `Notice`, `StatusBar`, `StatusBarModel`, `PollIntervals`; `mountOrca`.
- Produces: `createNotifier`, `createStatusBar`, `createSettings`, `PluginSettings`. Status bar item id: `queue`.

- [ ] **Step 1: Write the failing tests.**

```ts
// notifier
test('a notice is formatted by the given formatter and shown', async () => {
  const m = await mountOrca({}); await createNotifier(m.orca, () => ({ title: '#412 merged', body: 'acme/api' })).notify(merged412)
  assert.deepEqual(m.host.callsOf('notifications.show'), [{ title: '#412 merged', body: 'acme/api' }])
})
test('a notice without a body sends no body field', async () => {
  const m = await mountOrca({}); await createNotifier(m.orca, () => ({ title: 'Queued #418' })).notify(merged412); assert.deepEqual(m.host.callsOf('notifications.show'), [{ title: 'Queued #418' }])
})
test('notifications switched off, or a failing host, never throw', async () => {
  for (const result of [{ delivered: false }, () => { throw hostError('unavailable') }])
    await createNotifier((await mountOrca({ results: { 'notifications.show': result } })).orca, () => ({ title: 't' })).notify(merged412)
})
// status bar
test('the model updates the one item', async () => {
  const m = await mountOrca({}); await createStatusBar(m.orca).show({ text: 'Queue 2 · #412 1st', tone: 'neutral', tooltip: 'Refresh Mergify' })
  assert.deepEqual(m.host.callsOf('statusBar.update'), [{ id: 'queue', text: 'Queue 2 · #412 1st', tone: 'neutral', tooltip: 'Refresh Mergify' }])
})
test('text and tooltip are cut to the host limits; an identical model is not sent twice; a failing host does not throw', async () => {
  const m = await mountOrca({}); const bar = createStatusBar(m.orca); const model = { text: 't'.repeat(100), tone: 'danger' as const, tooltip: 'p'.repeat(400) }
  await bar.show(model); await bar.show(model); const sent = m.host.callsOf('statusBar.update') as { text: string; tooltip: string }[]
  assert.deepEqual([sent.length, sent[0].text.length, sent[0].tooltip.length], [1, 64, 256])
  await createStatusBar((await mountOrca({ results: { 'statusBar.update': () => { throw hostError('unavailable') } } })).orca).show(model)
})
// settings
test('defaults apply when nothing is set (the mock host does not supply manifest defaults)', async () => {
  assert.deepEqual(await createSettings((await mountOrca({})).orca).read(), { intervals: { activeMs: 30_000, idleMs: 300_000 }, agent: 'claude' })
})
test('set values are read in seconds and clamped to the manifest bounds; wrong types fall back', async () => {
  const read = async (settings: Record<string, never>) => createSettings((await mountOrca({ settings })).orca).read()
  assert.deepEqual(await read({ activePollSeconds: 45, idlePollSeconds: 900, fixAgent: 'codex' } as never), { intervals: { activeMs: 45_000, idleMs: 900_000 }, agent: 'codex' })
  assert.deepEqual(await read({ activePollSeconds: 1, idlePollSeconds: 999_999, fixAgent: '' } as never), { intervals: { activeMs: 10_000, idleMs: 3_600_000 }, agent: 'claude' })
  assert.deepEqual(await read({ activePollSeconds: 'fast', idlePollSeconds: null, fixAgent: 7 } as never), { intervals: { activeMs: 30_000, idleMs: 300_000 }, agent: 'claude' })
})
```

- [ ] **Step 2: Run `bun run test`** — Expected: FAIL on these assertions.
- [ ] **Step 3: Implement the three adapters.** `statusBar.update` is an `orca.host.call`, tones are `neutral` and `danger` only.
- [ ] **Step 4: Run the gate.**
- [ ] **Step 5: Commit**

```bash
git add src/adapters/orca/notifier.ts src/adapters/orca/notifier.test.ts src/adapters/orca/status-bar.ts src/adapters/orca/status-bar.test.ts src/adapters/orca/settings.ts src/adapters/orca/settings.test.ts
git commit -m "feat(adapters): notifications, the status bar item and settings"
```

### Task 23: Presentation — protocol and presenter
**Risk:** normal

**Files:**
- Create: `src/presentation/protocol.ts`, `src/presentation/presenter.ts`
- Test: `src/presentation/presenter.test.ts`

**Interfaces:**
- Consumes: `WatchState`, `BacklogView`, `Notice`, `Refusal`, `Result`; `offersQuarantine`, `offersFix`, `isReadyToQueue`, `fixTargetKey`, `pullRequestKey`, `repositoryKey`; `StatusBarModel` (`ports.ts`).
- Produces: `protocol.ts` and `presenter.ts` as in Shared Contracts. The old `src/protocol.ts` stays until Task 28; both files augment `orca` without clashing names.

- [ ] **Step 1: Write the failing tests.** `state(over)` builds a connected `WatchState` for `acme/api`; `now = Date.parse('2026-12-30T10:00:00Z')`.

```ts
test('disconnected is the whole snapshot', () => assert.deepEqual(present({ watch: { ...state(), connected: false }, backlog: null, now }), { status: 'disconnected' }))
test('queue rows read as in the design sketch, ordered by position, then requested, then left', () => {
  const s = present({ watch: state({ rows: [queued(412, 1, null, { passed: 45, total: 67 }, now + 11.2 * 60_000), queued(415, 2, 412, null, null), requested(420), left409] }), backlog: null, now })
  assert.deepEqual(s.status === 'connected' && s.queue.map((r) => [r.number, r.kind, r.summary, r.canDequeue, r.canRequeue]), [
    [412, 'queued', '1st · CI 45/67 · ~12 min', true, false], [415, 'queued', '2nd · waiting for #412', true, false],
    [420, 'requested', 'Queue requested', false, false], [409, 'left', 'Left queue: checks failed', false, true]])
})
test('markdown code spans and newlines in a reason are flattened; a missing reason has none; long ones are cut to 120 characters', () => {
  const summary = (reason: string | null) => (present({ watch: state({ rows: [{ ...left409, standing: { ...left409.standing, reason } }] }), backlog: null, now }) as any).queue[0].summary
  assert.equal(summary('The check `ci / test`\nfailed'), 'Left queue: The check ci / test failed'); assert.equal(summary(null), 'Left queue'); assert.equal(summary('r'.repeat(500)).length, 'Left queue: '.length + 120)
})
test('a failed row lists tests with verdict and impact, and offers Fix for flaky ones only', () => {
  const row = (present({ watch: state({ rows: [{ ...left409, failedTests: [flakyLogin, brokenInvoice, { ...flakyLogin, name: 'test_q', testId: 't-9', quarantined: true }] }] }), backlog: null, now }) as any).queue[0]
  assert.deepEqual(row.tests.map((t: TestRow) => [t.testName, t.verdict, t.quarantined, t.canQuarantine, t.canFix]), [
    ['test_login_timeout', 'flaky · high impact', false, true, true], ['test_invoice_totals', 'broken', false, true, false], ['test_q', 'flaky · high impact', true, false, true]])
  assert.deepEqual(row.checks.map((c: CheckRow) => [c.name, c.canFix]), [['ci / test', false]])        // tests are listed, so checks carry no action
})
test('with no failed tests, a checks-failed row offers Fix per check; any other departure offers Requeue only', () => {
  const checks = (code: string | null) => (present({ watch: state({ rows: [{ ...left409, failedTests: [], standing: { ...left409.standing, code } }] }), backlog: null, now }) as any).queue[0].checks
  assert.deepEqual(checks('CHECKS_FAILED').map((c: CheckRow) => [c.key, c.canFix]), [['check:acme/api#409:ci / test', true]])
  for (const code of ['CHECKS_TIMEOUT', 'CONFLICT_WITH_BASE_BRANCH', 'PR_MANUALLY_DEQUEUED', null]) assert.deepEqual(checks(code).map((c: CheckRow) => c.canFix), [false])
})
test('a target with an agent at work shows the workspace instead of the Fix offer', () => {
  const t = (present({ watch: state({ rows: [{ ...left409, failedTests: [flakyLogin] }], dispatches: [dispatchLogin] }), backlog: null, now }) as any).queue[0].tests[0]
  assert.deepEqual([t.canFix, t.fix], [false, { key: 'test:acme/api:test_login_timeout', workspaceId: 'identity:ws-fix' }])
})
test('ready to queue lists open, unqueued pull requests only', () => {
  const s = present({ watch: state({ rows: [open(418), draft(421), queued(412, 1, null, null, null)] }), backlog: null, now }) as any
  assert.deepEqual(s.ready, [{ key: 'acme/api#418', number: 418, branch: 'chore/bump-deps' }])
})
test('unseen departures are counted; repository and CLI problems become notes, each once', () => {
  const s = present({ watch: state({ rows: [left409, { ...left409b, standing: { ...left409b.standing, seen: true } }], repositories: [repoStatus('acme/web', 'no-queue'), repoStatus('acme/ops', 'inaccessible'), repoStatus('acme/api', 'failing')], problems: [{ code: 'cli-missing', detail: 'gh' }] }), backlog: null, now }) as any
  assert.equal(s.unseenDepartures, 1)
  assert.deepEqual(s.notes, ['acme/web has no Mergify queue.', 'acme/ops is not accessible with this token.', 'Mergify is not answering for acme/api; retrying.', 'The gh CLI was not found, so pull requests cannot be matched to workspaces.'])
})
test('a host that does not answer is a note, and what is held stays on show', () => {
  const s = present({ watch: state({ rows: [left409], problems: [{ code: 'host-unavailable', detail: null }] }), backlog: null, now }) as any
  assert.deepEqual([s.notes, s.queue.length], [['Orca is not answering; retrying.'], 1])
})
test('the tests section offers every covered repository and shows the selected backlog', () => {
  const s = present({ watch: state({}), backlog: { repository: repo, availability: 'available', tests: [flakyLogin, brokenInvoice], truncated: true, problem: null }, now }) as any
  assert.deepEqual([s.tests.repositories, s.tests.selected, s.tests.note], [['acme/api'], 'acme/api', 'Showing the first 200 tests.'])
  assert.deepEqual(s.tests.rows.map((t: TestRow) => [t.key, t.verdict, t.canQuarantine, t.canFix]), [['test:acme/api:test_login_timeout', 'flaky · high impact', true, true], ['test:acme/api:test_invoice_totals', 'broken', true, true]])
})
for (const [availability, note] of [['quarantine-not-in-plan', 'Test Engine quarantine is not part of this organisation\'s Mergify plan.'], ['not-set-up', 'Test Engine is not set up for this repository.'], ['branch-not-tracked', 'Mergify does not track tests on this repository\'s default branch.']] as const)
  test(`${availability} replaces the rows with one note`, () => {
    const s = present({ watch: state({}), backlog: { repository: repo, availability, tests: [], truncated: false, problem: null }, now }) as any; assert.deepEqual([s.tests.rows, s.tests.note], [[], note])
  })
test('a 402 also hides Quarantine on that repository\'s failed rows', () => {
  const s = present({ watch: state({ rows: [{ ...left409, failedTests: [flakyLogin] }] }), backlog: { repository: repo, availability: 'quarantine-not-in-plan', tests: [], truncated: false, problem: null }, now }) as any
  assert.equal(s.queue[0].tests[0].canQuarantine, false)
})
test('the status bar: disconnected, idle, queued, and a departure not yet seen', () => {
  const bar = (watch: WatchState) => presentStatusBar({ watch, backlog: null, now })
  assert.deepEqual(bar({ ...state(), connected: false }), { text: 'Not connected', tone: 'neutral', tooltip: 'Mergify: open the panel to connect' })
  assert.deepEqual(bar(state({})), { text: 'Queue 0', tone: 'neutral', tooltip: 'Mergify: press to refresh' })
  assert.deepEqual(bar(state({ rows: [queued(415, 2, 412, null, null), queued(412, 1, null, null, null)] })), { text: 'Queue 2 · #412 1st', tone: 'neutral', tooltip: 'Mergify: press to refresh' })
  assert.deepEqual(bar(state({ rows: [left409] })), { text: '#409 left the queue', tone: 'danger', tooltip: 'Mergify: press to refresh' })
  assert.equal(bar(state({ rows: [left409, left409b] })).text, '2 left the queue')
  assert.equal(bar(state({ rows: [{ ...left409, standing: { ...left409.standing, seen: true } }] })).tone, 'neutral')
})
test('notices', () => {
  assert.deepEqual(presentNotice({ kind: 'merged', pullRequest: ref412, branch: 'fix/cache-eviction' }), { title: '#412 merged', body: 'acme/api · fix/cache-eviction' })
  assert.deepEqual(presentNotice({ kind: 'left', pullRequest: ref409, branch: 'fix/login-timeout', reason: 'The check `ci / test` failed' }), { title: '#409 left the merge queue', body: 'The check ci / test failed' })
  assert.deepEqual(presentNotice({ kind: 'left', pullRequest: ref409, branch: 'fix/login-timeout', reason: null }), { title: '#409 left the merge queue' })
  assert.deepEqual(presentNotice({ kind: 'command', command: 'queue', result: ok(ref418) }), { title: 'Queue requested for #418' })
  assert.deepEqual(presentNotice({ kind: 'command', command: 'dequeue', result: ok(ref418) }), { title: 'Dequeued #418' })
  assert.deepEqual(presentNotice({ kind: 'command', command: 'queue', result: refuse('no-workspace') }), { title: 'Could not queue', body: 'No workspace is focused.' })
  assert.deepEqual(presentNotice({ kind: 'disconnect-refused', refusal: { code: 'secrets-unavailable', detail: null } }), { title: 'Could not disconnect', body: describeRefusal({ code: 'secrets-unavailable', detail: null }) })
})
test('every refusal code has its own sentence, and Mergify\'s detail follows when there is one', () => {
  const codes: RefusalCode[] = [/* every member of RefusalCode */]
  const sentences = codes.map((code) => describeRefusal({ code, detail: null })); assert.equal(new Set(sentences).size, codes.length); for (const s of sentences) assert.ok(s.length > 0 && s.endsWith('.'))
  assert.equal(describeRefusal({ code: 'not-queueable', detail: 'The pull request is closed.' }), 'Mergify cannot queue this pull request. The pull request is closed.')
  assert.deepEqual(toActionResult(ok(1)), { ok: true }); assert.deepEqual(toActionResult(refuse('duplicate-dispatch')), { ok: false, message: 'An agent is already working on this.' })
})
```

- [ ] **Step 2: Run `bun run test`** — Expected: FAIL on these assertions.
- [ ] **Step 3: Write `protocol.ts`** (Shared Contracts, verbatim; it must stay a module) **and implement the presenter.** Ordinals: `1st`, `2nd`, `3rd`, `4th`…, with `11th`–`13th`. ETA is minutes rounded up, omitted when null or past. `describeRefusal` is one `Record<RefusalCode, string>` so the compiler demands a sentence per code; the three sentences the tests fix are given above, the rest are the builder's wording under the same rule (one plain sentence, ends with a full stop, no code names).
- [ ] **Step 4: Run the gate** (with validate and check).
- [ ] **Step 5: Commit**

```bash
git add src/presentation/protocol.ts src/presentation/presenter.ts src/presentation/presenter.test.ts
git commit -m "feat(presentation): typed protocol and the snapshot presenter"
```

### Task 24: Panel — loading, connecting and failure handling
**Risk:** high

**Files:**
- Create: `src/presentation/panel.tsx`, `src/presentation/fixtures.ts`
- Test: `src/presentation/panel.test.tsx`

**Interfaces:**
- Consumes: `protocol.ts` types only. From `orca`: `atom`, `read`, `set`, `plugin`, `Stack`, `Row`, `Text`, `Heading`, `Button`, `Input`, `Callout`, `Skeleton`, `PanelContext`.
- Produces: `setup(ctx)` and the default `Panel` handling the null and `disconnected` snapshots; `fixtures.ts` exporting `disconnected: Snapshot` (more in Task 25). The old `src/panel.tsx` stays until Task 28.

- [ ] **Step 1: Write the failing tests.** `import * as panel from './panel.tsx'`.

```ts
test('before the worker answers, the panel shows a loading placeholder and no controls', async () => {
  const view = await mount(panel.default); assert.ok(view.find({ type: 'Skeleton' })); assert.equal(view.findAll({ type: 'Button' }).length, 0); await view.unmount()
})
test('not connected shows only the two ways to connect', async () => {
  const view = await mount(panel, { host: mockHost({ requests: { 'state.get': fixtures.disconnected } }) })
  assert.deepEqual(view.findAll({ type: 'Button' }).map((b) => b.text), ['Use Mergify CLI login', 'Save'])
  assert.equal(view.find({ type: 'Input' })?.props.type, 'password'); assert.equal(view.findAll({ type: 'Heading' }).length, 0)
  assert.deepEqual([view.errors, view.refusals, view.warnings], [[], [], []]); await view.unmount()
})
test('saving a token sends it to the worker once and clears the field; the token is never persisted or drawn', async () => {
  const sent: string[] = []; const host = mockHost({ requests: { 'state.get': fixtures.disconnected, 'connection.saveToken': ({ token }) => { sent.push(token); return { ok: true } } } })
  const view = await mount(panel, { host }); await view.type({ type: 'Input' }, 'mut_test_0000'); await view.press({ text: 'Save' })
  assert.deepEqual(sent, ['mut_test_0000']); assert.equal(view.valueOf({ type: 'Input' }), '')
  assert.ok(!JSON.stringify([view.persisted, view.tree()]).includes('mut_test_0000')); await view.unmount()
})
test('Enter in the token field saves too', async () => { /* view.type(…, { submit: true }) → one 'connection.saveToken' call */ })
test('a refused token shows the worker\'s message inline and keeps the field for another try', async () => {
  const view = await mount(panel, { host: mockHost({ requests: { 'state.get': fixtures.disconnected, 'connection.saveToken': { ok: false, message: 'Mergify rejected this token.' } } }) })
  await view.type({ type: 'Input' }, 'mut_test_0000'); await view.press({ text: 'Save' })
  assert.ok(view.find({ type: 'Callout', text: /Mergify rejected this token\./ })); assert.equal(view.findAll({ text: /Mergify rejected this token\./, type: 'Callout' }).length, 1); await view.unmount()
})
test('the CLI login button asks the worker and shows its refusal', async () => {
  const view = await mount(panel, { host: mockHost({ requests: { 'state.get': fixtures.disconnected, 'connection.useCli': { ok: false, message: 'The mergify CLI is not logged in.' } } }) })
  await view.press({ text: 'Use Mergify CLI login' }); assert.ok(view.find({ type: 'Callout', text: /not logged in/ })); await view.unmount()
})
test('a rejected request is shown, not thrown', async () => {
  const view = await mount(panel, { host: mockHost({ requests: { 'state.get': fixtures.disconnected, 'connection.useCli': () => { throw hostError('timeout') } } }) })
  await view.press({ text: 'Use Mergify CLI login' }); assert.ok(view.find({ type: 'Callout' })); assert.deepEqual(view.errors, []); await view.unmount()
})
test('a failing state.get shows a retry instead of loading for ever', async () => {
  let fail = true; const view = await mount(panel, { host: mockHost({ requests: { 'state.get': () => { if (fail) throw hostError('unavailable'); return fixtures.disconnected } } }) })
  assert.ok(view.find({ text: 'Retry' })); fail = false; await view.press({ text: 'Retry' }); assert.ok(view.find({ text: 'Save' })); assert.deepEqual(view.errors, []); await view.unmount()
})
test('a state.changed post replaces what is shown', async () => {
  const view = await mount(panel, { host: mockHost({ requests: { 'state.get': fixtures.disconnected } }) }); await view.post('state.changed', fixtures.empty)
  assert.equal(view.find({ text: 'Save' }), null); await view.unmount()
})
```

- [ ] **Step 2: Run `bun run test`** — Expected: FAIL on these assertions.
- [ ] **Step 3: Implement.** Atoms, all unkeyed (in memory for this panel run): `snapshot: Snapshot | null`, `loadFailed: boolean`, `tokenDraft: string`, `notice: string | null`. `setup(ctx)` pushes `plugin.on('state.changed', …)` into `ctx.subscriptions`, then requests `state.get`. One helper `act(run: () => Promise<ActionResult>)` wraps every press: it clears `notice`, awaits, sets `notice` from a refusal's `message` or, on a thrown error, `Orca could not reach the plugin's worker.` Nothing is `set` during render. Not connected draws exactly: `[Use Mergify CLI login]`, the text `or paste a token`, a password `Input` labelled `Mergify token`, `[Save]`, and the notice `Callout` when there is one. `fixtures.ts` adds `empty` (connected, no rows, `tests.repositories: []`).
- [ ] **Step 4: Copy pass:** read the drawn not-connected screen (`view.summary()` in a scratch test) and confirm no fact is stated twice.
- [ ] **Step 5: Run the gate** (with validate and check).
- [ ] **Step 6: Commit**

```bash
git add src/presentation/panel.tsx src/presentation/panel.test.tsx src/presentation/fixtures.ts
git commit -m "feat(panel): connect to Mergify and survive a failing worker"
```

### Task 25: Panel — queue, failed rows and the test backlog
**Risk:** normal

**Files:**
- Modify: `src/presentation/panel.tsx`, `src/presentation/fixtures.ts`
- Test: `src/presentation/panel.test.tsx`

**Interfaces:**
- Consumes: Task 24's panel; `Snapshot` and row types. From `orca`: `List`, `ListItem`, `Badge`, `Select`, `EmptyState`, `shell`.
- Produces: the connected panel. `fixtures.ts` exports `queued`, `failed`, `backlog`, `featureAbsent`, built from the Global Constraints' made-up values: `queued` has #412 `1st · CI 45/67 · ~12 min`, #415 `2nd · waiting for #412` and ready #418; `failed` adds #409 `Left queue: checks failed` with `test_login_timeout` (`flaky · high impact`, can quarantine, can fix) and check `build / lint` (no action), `unseenDepartures: 1`; `backlog` selects `acme/api` with the three sketch rows, the first quarantined with an agent at work; `featureAbsent` has the plan note and no rows.

Button keys are unique per row because `press` silently takes the first match: `dequeue:<key>`, `requeue:<key>`, `open-pr:<key>`, `dismiss:<key>`, `queue:<key>`, `quarantine:<row key>`, `fix:<row key>`, `open-ws:<fix key>`, `clear:<fix key>`.

- [ ] **Step 1: Write the failing tests.**

```ts
test('an empty connected panel says so once', async () => {
  const view = await mount(panel, { host: mockHost({ requests: { 'state.get': fixtures.empty } }) })
  assert.equal(view.findAll({ type: 'EmptyState' }).length, 1); assert.equal(view.find({ type: 'EmptyState' })?.label, 'No pull requests in local workspaces'); await view.unmount()
})
test('the queue section draws each row with its summary and its own controls', async () => {
  const view = await mount(panel, { host: mockHost({ requests: { 'state.get': fixtures.queued } }) })
  assert.deepEqual(view.findAll({ type: 'Heading' }).map((h) => h.text), ['Queue', 'Ready to queue', 'Flaky and broken tests'])
  assert.ok(view.find({ text: /1st · CI 45\/67 · ~12 min/ })); assert.ok(view.find({ testId: 'dequeue:acme/api#412' })); assert.ok(view.find({ testId: 'queue:acme/api#418' }))
  assert.deepEqual([view.errors, view.refusals, view.warnings], [[], [], []]); await view.unmount()
})
test('Dequeue, Queue and Requeue each send their pull request', async () => {
  const calls: unknown[] = []; const rec = (name: string) => (input: unknown) => { calls.push([name, input]); return { ok: true as const } }
  const view = await mount(panel, { host: mockHost({ requests: { 'state.get': fixtures.failed, 'queue.add': rec('queue.add'), 'queue.remove': rec('queue.remove') } }) })
  await view.press({ testId: 'dequeue:acme/api#412' }); await view.press({ testId: 'queue:acme/api#418' }); await view.press({ testId: 'requeue:acme/api#409' })
  assert.deepEqual(calls, [['queue.remove', { pullRequest: 'acme/api#412' }], ['queue.add', { pullRequest: 'acme/api#418' }], ['queue.add', { pullRequest: 'acme/api#409' }]]); await view.unmount()
})
test('a refusal from Mergify is shown inline once and the rows stay as the worker last reported them', async () => {
  const view = await mount(panel, { host: mockHost({ requests: { 'state.get': fixtures.queued, 'queue.add': { ok: false, message: 'Mergify cannot queue this pull request.' } } }) })
  await view.press({ testId: 'queue:acme/api#418' }); assert.equal(view.findAll({ type: 'Callout', text: /cannot queue/ }).length, 1); assert.ok(view.find({ testId: 'queue:acme/api#418' })); await view.unmount()
})
test('a failed row shows Mergify\'s verdict beside Quarantine, and offers Fix only where the snapshot allows', async () => {
  const view = await mount(panel, { host: mockHost({ requests: { 'state.get': fixtures.failed } }) })
  assert.ok(view.find({ text: /flaky · high impact/ })); assert.ok(view.find({ testId: 'quarantine:test:acme/api:test_login_timeout' })); assert.ok(view.find({ testId: 'fix:test:acme/api:test_login_timeout' }))
  assert.equal(view.find({ testId: 'fix:check:acme/api#409:build / lint' }), null); await view.unmount()
})
test('Quarantine and Fix with agent send the row; Fix waits up to the host maximum', async () => {
  const host = mockHost({ requests: { 'state.get': fixtures.failed, 'test.quarantine': { ok: true }, 'fix.dispatch': { ok: true } } }); const view = await mount(panel, { host })
  await view.press({ testId: 'quarantine:test:acme/api:test_login_timeout' }); await view.press({ testId: 'fix:test:acme/api:test_login_timeout' })
  const sent = host.callsOf('plugin.request') as { name: string; input: unknown; timeoutMs?: number }[]
  assert.deepEqual(sent.find((c) => c.name === 'test.quarantine')!.input, { repository: 'acme/api', testName: 'test_login_timeout' })
  assert.deepEqual([sent.find((c) => c.name === 'fix.dispatch')!.input, sent.find((c) => c.name === 'fix.dispatch')!.timeoutMs], [{ kind: 'test', repository: 'acme/api', testName: 'test_login_timeout', testId: 't-1', projectId: 'p-api' }, 120_000]); await view.unmount()
})
test('Open PR opens the pull request in the browser as the first thing the press does', async () => {
  const host = mockHost({ requests: { 'state.get': fixtures.failed } }); const view = await mount(panel, { host }); await view.press({ testId: 'open-pr:acme/api#409' })
  assert.deepEqual(host.callsOf('shell.openExternal'), [{ url: 'https://github.com/acme/api/pull/409' }]); assert.deepEqual(view.refusals, []); await view.unmount()
})
test('Dismiss, Open workspace and Clear send their keys', async () => { /* 'departure.dismiss' { pullRequest: 'acme/api#409' }; on fixtures.backlog: 'fix.open' { workspaceId: 'identity:ws-fix' }, 'fix.clear' { key: 'test:acme/api:test_login_timeout' } */ })
test('choosing a repository asks the worker to load its backlog', async () => {
  const picked: unknown[] = []; const view = await mount(panel, { host: mockHost({ requests: { 'state.get': fixtures.queued, 'backlog.select': (i) => { picked.push(i); return { ok: true } } } }) })
  await view.select({ type: 'Select' }, 'acme/api'); assert.deepEqual(picked, [{ repository: 'acme/api' }]); await view.unmount()
})
test('the backlog draws verdict, quarantine state and the agent at work, each once per row', async () => {
  const view = await mount(panel, { host: mockHost({ requests: { 'state.get': fixtures.backlog } }) })
  assert.equal(view.findAll({ text: 'quarantined', type: 'Badge' }).length, 1); assert.ok(view.find({ testId: 'open-ws:test:acme/api:test_login_timeout' }))
  assert.equal(view.find({ testId: 'fix:test:acme/api:test_login_timeout' }), null); assert.ok(view.find({ testId: 'fix:test:acme/api:test_invoice_totals' })); await view.unmount()
})
test('feature absent shows the one-line note and no test rows or test buttons', async () => {
  const view = await mount(panel, { host: mockHost({ requests: { 'state.get': fixtures.featureAbsent } }) })
  assert.equal(view.findAll({ text: /not part of this organisation's Mergify plan/ }).length, 1); assert.equal(view.findAll({ testId: /^quarantine:/ as never }).length, 0); await view.unmount()
})
test('a post with an unseen departure while the panel is visible asks state.get again, which is the seen signal; hidden, it does not', async () => {
  const host = mockHost({ requests: { 'state.get': fixtures.queued } }); const view = await mount(panel, { host }); const gets = () => (host.callsOf('plugin.request') as { name: string }[]).filter((c) => c.name === 'state.get').length
  await view.post('state.changed', fixtures.failed); assert.equal(gets(), 2)
  await view.setVisible(false); await view.post('state.changed', fixtures.failed); assert.equal(gets(), 2)
  await view.post('state.changed', fixtures.queued); assert.equal(gets(), 2); await view.unmount()
})
```

If `testId` does not accept a RegExp, count with `view.findAll({ type: 'Button' }).filter((b) => b.key?.startsWith('quarantine:'))`.

- [ ] **Step 2: Run `bun run test`** — Expected: FAIL on these assertions.
- [ ] **Step 3: Implement.** Rows are `ListItem`s without `onPress` holding a `Row` of `Button`s (a `ListItem` with `onPress` containing a button refuses the whole render; a `Table` cannot hold buttons). Each button's `key` is the string above. The verdict text sits directly beside the Quarantine button in the same `Row`. `Open PR` calls `shell.openExternal(url)` first thing in its handler. `fix.dispatch` is requested with `{ timeoutMs: 120_000 }`. `setup` keeps `ctx.visible` and, in the `state.changed` handler, re-requests `state.get` when `payload.status === 'connected' && payload.unseenDepartures > 0 && read(ctx.visible)`. Sections with nothing to show are not drawn; when the queue and ready lists are both empty the one `EmptyState` is drawn. The repository `Select` has the placeholder `Choose a repository`.
- [ ] **Step 4: Copy pass** over each fixture's `view.summary()`: no heading echoes another, no label echoes its container, no note is repeated.
- [ ] **Step 5: Run the gate** (with validate and check).
- [ ] **Step 6: Commit**

```bash
git add src/presentation/panel.tsx src/presentation/panel.test.tsx src/presentation/fixtures.ts
git commit -m "feat(panel): queue, failed pull requests and the test backlog"
```

### Task 26: Panel check scenarios and the panel entry
**Risk:** normal

**Files:**
- Create: `src/presentation/panel.check.ts`
- Modify: `orca-plugin.json` (panel `entry`, `icon`), `src/manifest.test.ts`

**Interfaces:**
- Consumes: `fixtures.ts` (Tasks 24–25); `defineCheck` from `orca/testing`.
- Produces: six scenarios rendered by `orca plugin check .`: `notConnected`, `empty`, `queued`, `failed`, `backlog`, `featureAbsent`. The manifest's panel entry is `src/presentation/panel.tsx`.

- [ ] **Step 1: Write the failing test** in `src/manifest.test.ts`:

```ts
test('the panel entry is the presentation panel, with its check file beside it', () => {
  assert.deepEqual(m.contributes.panels, [{ id: 'mergify', title: 'Mergify', icon: 'branch', entry: 'src/presentation/panel.tsx', ui: 'components' }])
  assert.ok(existsSync(join(process.cwd(), 'src/presentation/panel.check.ts')))
})
```

- [ ] **Step 2: Run `bun run test`** — Expected: FAIL (`entry` is `src/panel.tsx`; the check file does not exist).
- [ ] **Step 3: Write `src/presentation/panel.check.ts`:** `export default defineCheck({ notConnected: { requests: { 'state.get': fixtures.disconnected } }, empty: { requests: { 'state.get': fixtures.empty } }, queued: …, failed: …, backlog: …, featureAbsent: … })`, each stubbing only `state.get`. Then set the panel's `entry` and `icon` in `orca-plugin.json`. A check file anywhere but beside the entry is silently ignored, which is why the entry moves in this task.
- [ ] **Step 4: Run the gate.** `orca plugin check .` must list all six scenario names, each rendered with no error. (`validate` does not prove the entry's imports load; `check` and `test` do.) The worker is still the counter scaffold here, and `check` runs its real `activate`: that is expected until Task 27.
- [ ] **Step 5: Commit**

```bash
git add src/presentation/panel.check.ts orca-plugin.json src/manifest.test.ts
git commit -m "feat(panel): render every panel state in the check scenarios"
```

### Task 27: Worker composition root and the final manifest
**Risk:** high

**Files:**
- Modify: `src/worker.ts` (rewrite), `src/worker.test.ts` (rewrite), `orca-plugin.json`, `src/manifest.test.ts`

**Interfaces:**
- Consumes: every use case (Tasks 6–12), every adapter (Tasks 1, 13–22), `present`, `presentStatusBar`, `presentNotice`, `toActionResult`, `parseRepositoryKey`, `fakeFetch`, `fakeExec`.
- Produces: `Edge`, `wire(orca, edge)`, default `activate`, `deactivate`. Commands `queue`, `dequeue`, `refresh`, `disconnect`; status bar item `queue` whose press runs `refresh`.

- [ ] **Step 1: Write the failing manifest test.**

```ts
test('four commands, and one status bar item whose press refreshes', () => {
  assert.deepEqual(m.contributes.commands, [
    { id: 'queue', title: 'Mergify: Queue pull request', when: 'workspace' }, { id: 'dequeue', title: 'Mergify: Dequeue pull request', when: 'workspace' },
    { id: 'refresh', title: 'Mergify: Refresh' }, { id: 'disconnect', title: 'Mergify: Disconnect' }])
  assert.deepEqual(m.contributes.statusBarItems, [{ id: 'queue', text: 'Mergify', icon: 'branch', tooltip: 'Mergify: press to refresh', command: 'refresh' }])
})
```

- [ ] **Step 2: Write the failing worker tests.** `boot(over)` builds a manual clock (`schedule` records `{ run, delayMs }`, `cancelled` counts), `fakeFetch` routes for `acme/api` (status with #412 queued, `/user` ok), `fakeExec` answering `gh repo view`, `gh pr view` by branch and `mergify auth token`, a `mockHost` with `workspace.list`, `project.list`, `workspace.readContext`, `workspace.create` results and, unless overridden, `secrets: { 'mergify.token': 'mut_test_0000' }`, then `mountWorker({ default: (orca) => wire(orca, edge), deactivate }, { host })`.

```ts
test('without a token start-up is inert: no network, no CLI, no workspace read, and the panel is told it is disconnected', async () => {
  const b = await boot({ secrets: {} }); assert.deepEqual(await b.worker.request('state.get'), { status: 'disconnected' })
  assert.deepEqual([b.fetch.calls.length, b.exec.calls.length, b.host.callsOf('workspace.list').length], [0, 0, 0]); assert.deepEqual(b.worker.refusals, []); await b.worker.deactivate()
})
test('the real activate is inert too, on a host that answers nothing, and deactivate stops its timer', async () => {
  const worker = await mountWorker(main, { host: mockHost({}) }); assert.deepEqual(await worker.request('state.get'), { status: 'disconnected' }); assert.deepEqual(worker.refusals, []); await worker.deactivate()
})
test('with a token the first refresh posts the snapshot and sets the status bar', async () => {
  const b = await boot(); await b.settle()
  assert.deepEqual(b.worker.posts.at(-1), { event: 'state.changed', payload: await b.worker.request('state.get') })
  assert.deepEqual(b.host.callsOf('statusBar.update').at(-1), { id: 'queue', text: 'Queue 1 · #412 1st', tone: 'neutral', tooltip: 'Mergify: press to refresh' }); await b.worker.deactivate()
})
test('state.get answers from what is held, without waiting on Mergify', async () => {
  const b = await boot({ hangFetch: true }); const s = await b.worker.request('state.get'); assert.equal(s.status, 'connected'); await b.worker.deactivate()
})
test('state.get is the seen signal: the danger tone clears once the panel has asked', async () => {
  const b = await boot({ storage: { tracking: stored409Left } }); await b.settle(); assert.equal((b.host.callsOf('statusBar.update').at(-1) as any).tone, 'danger')
  await b.worker.request('state.get'); assert.equal((b.host.callsOf('statusBar.update').at(-1) as any).tone, 'neutral'); await b.worker.deactivate()
})
test('the poll timer follows the watch: active while a pull request is queued, rescheduled after each tick, cancelled on deactivate', async () => {
  const b = await boot(); await b.settle(); assert.equal(b.clock.scheduled.at(-1)!.delayMs, 30_000)
  const reads = b.fetch.calls.length; b.clock.advance(30_000); await b.clock.scheduled.at(-1)!.run(); await b.settle(); assert.ok(b.fetch.calls.length > reads); assert.equal(b.clock.scheduled.at(-1)!.delayMs, 30_000)
  await b.worker.deactivate(); assert.equal(b.clock.cancelled, b.clock.scheduled.length)
})
test('the Queue command acts on the focused workspace and reports by notification, returning nothing', async () => {
  const b = await boot({ focused: 'identity:ws-418' }); await b.settle(); assert.equal(await b.worker.command('queue'), undefined)
  assert.ok(b.fetch.calls.some((c) => c.method === 'POST' && c.url.endsWith('/merge-queue/pull/418/queue'))); assert.deepEqual(b.host.callsOf('notifications.show').at(-1), { title: 'Queue requested for #418' }); await b.worker.deactivate()
})
test('a refused command notifies with the reason and does not throw', async () => {
  const b = await boot({ focused: null }); await b.settle(); await b.worker.command('dequeue')
  assert.deepEqual(b.host.callsOf('notifications.show').at(-1), { title: 'Could not dequeue', body: 'No workspace is focused.' }); await b.worker.deactivate()
})
test('the Refresh command forces a full refresh; Disconnect clears the token and what was tracked', async () => {
  const b = await boot(); await b.settle(); const before = b.exec.calls.length; await b.worker.command('refresh'); assert.ok(b.exec.calls.length > before)
  await b.worker.command('disconnect'); assert.deepEqual(b.host.data().secrets, {}); assert.deepEqual(await b.worker.request('state.get'), { status: 'disconnected' }); await b.worker.deactivate()
})
test('Disconnect that cannot delete the token says so and stays connected', async () => {
  const b = await boot({ results: { 'secrets.delete': () => { throw hostError('unavailable') } } }); await b.settle(); assert.equal(await b.worker.command('disconnect'), undefined)
  assert.equal((b.host.callsOf('notifications.show').at(-1) as any).title, 'Could not disconnect'); assert.equal((await b.worker.request('state.get')).status, 'connected'); await b.worker.deactivate()
})
test('a tick that fails is rescheduled with a backoff, and what was tracked survives it', async () => {
  const b = await boot({ storage: { tracking: stored409Left }, results: { 'workspace.list': () => { throw hostError('unavailable') } } }); await b.settle()
  assert.equal(b.clock.scheduled.at(-1)!.delayMs, 60_000); assert.deepEqual(b.host.data().storage, { tracking: stored409Left }); await b.worker.deactivate()
})
test('panel requests reach their use cases and answer with a typed result', async () => {
  const b = await boot(); await b.settle()
  assert.deepEqual(await b.worker.request('queue.add', { pullRequest: 'acme/api#418' }), { ok: true })
  assert.deepEqual(await b.worker.request('queue.add', { pullRequest: 'acme/api#999' }), { ok: false, message: describeRefusal({ code: 'no-pull-request', detail: null }) })
  assert.deepEqual(await b.worker.request('backlog.select', { repository: 'not a repository' }), { ok: false, message: describeRefusal({ code: 'unknown', detail: null }) })
  assert.deepEqual(await b.worker.request('refresh'), { ok: true }); await b.worker.deactivate()
})
test('connecting from the panel verifies, stores in secrets only, and the panel becomes connected', async () => {
  const b = await boot({ secrets: {} }); assert.deepEqual(await b.worker.request('connection.saveToken', { token: 'mut_test_0000' }), { ok: true }); await b.settle()
  assert.deepEqual(b.host.data().secrets, { 'mergify.token': 'mut_test_0000' }); assert.equal((await b.worker.request('state.get')).status, 'connected'); await b.worker.deactivate()
})
test('Mergify rejecting the credential during a refresh returns the plugin to not connected', async () => {
  const b = await boot({ statusAnswers: 401, userAnswers: 401 }); await b.settle(); assert.deepEqual(b.host.data().secrets, {}); assert.deepEqual(b.worker.posts.at(-1)!.payload, { status: 'disconnected' }); await b.worker.deactivate()
})
test('a workspace event triggers a full refresh', async () => {
  const b = await boot(); await b.settle(); const before = b.exec.calls.length
  await b.worker.emit('workspace.created', { workspaceId: 'raw-ws-9', workspaceListId: 'identity:ws-9', kind: 'worktree', path: '/work/api-new', branch: 'feat/new' }); await b.settle(); assert.ok(b.exec.calls.length > before); await b.worker.deactivate()
})
test('fix dispatch creates one workspace with the settings agent and a brief', async () => {
  const b = await boot({ storage: { tracking: stored409LeftWithFlakyLogin }, settings: { fixAgent: 'codex' } }); await b.settle()
  assert.deepEqual(await b.worker.request('fix.dispatch', { kind: 'test', repository: 'acme/api', testName: 'test_login_timeout', testId: 't-1', projectId: 'p-api' }), { ok: true })
  const created = b.host.callsOf('workspace.create') as { agent: string; baseBranch: string; prompt: string }[]; assert.deepEqual([created.length, created[0].agent, created[0].baseBranch], [1, 'codex', 'main']); await b.worker.deactivate()
})
test('the token reaches nothing but the Mergify API and the secrets store', async () => {
  const b = await boot({ storage: { tracking: stored409LeftWithFlakyLogin }, secrets: {} })
  await b.worker.request('connection.useCli'); await b.settle(); await b.worker.request('state.get'); await b.worker.command('queue')
  await b.worker.request('fix.dispatch', { kind: 'test', repository: 'acme/api', testName: 'test_login_timeout', testId: 't-1', projectId: 'p-api' })
  const everythingElse = JSON.stringify([b.worker.posts, b.worker.logs, b.host.data().storage, b.host.data().settings, b.host.calls.filter((c) => !c.method.startsWith('secrets.')), b.exec.calls])
  assert.ok(!everythingElse.includes('mut_test_0000'))
  for (const call of b.fetch.calls) assert.ok(call.url.startsWith('https://api.mergify.com/v1/'))
  await b.worker.deactivate()
})
test('an unexpected throw inside a handler becomes a typed refusal and a log line that carries only the error name', async () => {
  const b = await boot({ execThrows: Object.assign(new TypeError('boom mut_test_0000'), {}) }); await b.settle()
  assert.deepEqual(await b.worker.request('refresh'), { ok: false, message: describeRefusal({ code: 'unknown', detail: null }) }); assert.deepEqual(b.worker.logs.filter((l) => l.includes('mut_test_0000')), []); await b.worker.deactivate()
})
```

- [ ] **Step 3: Run `bun run test`** — Expected: the manifest test and the new worker tests FAIL on their assertions; the counter worker test is gone with the rewrite.

- [ ] **Step 4: Add `commands` and `statusBarItems` to `orca-plugin.json`** exactly as the manifest test states.

- [ ] **Step 5: Rewrite `src/worker.ts`.** `wire` only constructs and connects; every decision lives in a use case, an adapter or the presenter. In order: build adapters (`createMergifyClient({ fetch: edge.fetch, token: () => credentials.token() })`, `createLocalCli({ execFile: edge.execFile })`, the Orca adapters, `createNotifier(orca, presentNotice)`); build `watch` with `intervals: async () => (await settings.read()).intervals` and `credentialRejected: () => connection.disconnect()`; build `connection` with `refresh: () => watch.refresh({ full: true })`, `actions` and `backlog` with `refresh: (repository) => watch.refresh({ repository })`, and `dispatcher` with `refresh: () => watch.refresh()` (and `agent: async () => (await settings.read()).agent`); a `connection.disconnect` that succeeds is followed by `backlog.reset()`, and the Disconnect command sends a `disconnect-refused` notice for one that does not; `createWorkspaces` and `createTrackingStore` are each called once, synchronously, as the first registers event handlers and the second holds the state; every refresh nobody awaits (the timer, start-up, workspace events) goes through one helper that logs only `error.name` on a rejection, so a failed tick is always rescheduled; `watch.subscribe` posts `state.changed` and shows the status bar from one `PresenterInput`; register the twelve `orca.panels.handle` handlers, each through one `answer(run)` wrapper that returns `toActionResult(result)` and turns an unexpected throw into the `unknown` refusal plus `orca.log(error.name)`; `state.get` awaits the `restore()` promise, calls `watch.markSeen()`, and returns `present(…)`; repository and pull-request keys from the panel are parsed with `parseRepositoryKey`/tracked-row lookup and refused when unknown; register the four commands (each returns `undefined`); `workspaces.subscribe(() => void watch.refresh({ full: true }))`; start `restore()` then one `watch.refresh()`; run the timer loop with `edge.clock.schedule(tick, watch.nextDelayMs())`, rescheduling after every tick. `deactivate` cancels the pending timer and the subscriptions. The default `activate` calls `wire` with `globalThis.fetch`, `nodeExecFile` and a clock over `Date.now`/`setTimeout`. Registration is synchronous: nothing in `wire` is awaited before the handlers are registered.

- [ ] **Step 6: Run the gate** (with validate and check; `check` now runs the new `activate` on a tokenless mock host for all six scenarios).
- [ ] **Step 7: Commit**

```bash
git add src/worker.ts src/worker.test.ts orca-plugin.json src/manifest.test.ts
git commit -m "feat: wire the Mergify plugin worker, its commands and status bar item"
```

### Task 28: Remove the counter scaffold
**Risk:** normal

**Files:**
- Delete: `src/panel.tsx`, `src/panel.test.tsx`, `src/panel.check.ts`, `src/protocol.ts`

**Interfaces:**
- Consumes: Tasks 26–27 (nothing references the old files any more).
- Produces: a `src/` with no counter code.

- [ ] **Step 1: Confirm nothing uses the old files.** Run: `grep -rnE "counter|from '\./(panel|protocol)'|src/panel|src/protocol" src orca-plugin.json` — Expected: matches only inside the four files to delete.
- [ ] **Step 2: Delete them.** `git rm src/panel.tsx src/panel.test.tsx src/panel.check.ts src/protocol.ts`
- [ ] **Step 3: Run the gate** (with validate and check). Expected: the test count drops by the one counter panel test and nothing else fails; `orca plugin check .` still lists six scenarios. Run: `grep -rn "counter" src` — Expected: no output.
- [ ] **Step 4: Commit**

```bash
git commit -m "chore: remove the counter scaffold"
```

### Task 29: README and CLAUDE.md
**Risk:** normal

**Files:**
- Modify: `README.md` (rewrite), `CLAUDE.md` (paths and one setup line)

**Interfaces:**
- Consumes: the final layout.
- Produces: documentation that names only files that exist.

- [ ] **Step 1: See the stale text.** Run: `grep -nE "src/panel|src/protocol|counter" README.md CLAUDE.md` — Expected: matches in both files.
- [ ] **Step 2: Edit `CLAUDE.md`:** line 3 names `src/presentation/panel.tsx`; the Tests bullet names `src/presentation/panel.check.ts` Change nothing else (the design principles and commands are binding as written).
- [ ] **Step 3: Rewrite `README.md`** with these sections and nothing about the counter: what the plugin does (the four goals, one line each); requirements (Orca `>=1.4.259`, `gh` logged in, a personal Mergify token or the `mergify` CLI logged in, local workspaces only); connecting (the two ways; the token is kept in Orca's encrypted plugin secrets and sent only to `api.mergify.com`); the layout (the File Structure block of this plan, shortened to directories); develop (`bun install`, `bun run typecheck`, `bun run lint`, `bun run test`, `orca plugin validate .`, `orca plugin check .`, `orca plugin dev watch .`). Use only made-up names (`acme/api`); no token, name or home path.
- [ ] **Step 4: Verify.** Run: `grep -nE "src/panel\.|src/protocol|counter" README.md CLAUDE.md` — Expected: no output. Run: `grep -rnE "/Users/|/home/" README.md CLAUDE.md src` — Expected: no output. Run: `grep -rnoE "mut_[A-Za-z0-9_]+" README.md CLAUDE.md src | grep -vE "mut_(test|old)_0000|mut_(a|b|has)$"` — Expected: no output (only the made-up fixture tokens exist). Then run the gate.
- [ ] **Step 5: Commit**

```bash
git add README.md CLAUDE.md
git commit -m "docs: describe the Mergify plugin and its layout"
```

### Task 29a: Close the findings the gate reviews left open
**Risk:** high

**Files:**
- Modify: `src/application/connection.ts`, `src/application/watch-queue.ts`, `src/adapters/mergify-http.ts`, `src/presentation/panel.tsx`
- Test: the test file beside each

**Rules.**
1. **Connecting checks the tracking state before it stores the token.** The order is validate → verify → `store.load()` → `credentials.store` → reset → refresh. When `load` rejects the answer is `refuse('host-unavailable')` and nothing has changed: the previous account stays connected with its own state. After one successful read the store no longer rejects, so the "clear the new token again" path of Task 19b goes away, and with it the case where that clear is refused as well.
2. **A repository named in a failed run is read by the next run.** Named repositories are kept until a run completes, whether or not a caller is waiting. The retry is otherwise a plain one, and a repository that is backing off keeps its backoff.
3. **The measured query length is the sent length.** `queryString` also encodes `'` as `%27`, as the URL serialiser behind `fetch` does, and a lone surrogate is replaced (`toWellFormed`) so that encoding never throws out of `verdicts`.
4. **A press's leftovers go when the connection changes.** When a posted snapshot's `status` differs from the one on show, `notice` and `tokenDraft` are cleared.
5. **Every press waits as long as its work can take.** Connecting, Refresh, Queue, Dequeue and Quarantine all end with a refresh, which runs `gh` once or more per workspace and can pass Orca's 30 s default. All requests sent through `act` use the 120 s limit that `fix.dispatch` already has, from one constant.

- [ ] **Step 1: Write the failing tests:** (1) `load` rejects → `host-unavailable`, the previous token still stored, `credentials.store` never called, no refresh; replace the two tests that pin the clear-again path; (2) a named run fails with nobody waiting, then a plain refresh reads the named repository, and a failing one is still not read; (3) 50 names full of apostrophes give `new URL(url).href.length` of at most 6,000 for every request, and a name holding a lone surrogate resolves; (4) `connection.saveToken` rejects with `hostError('timeout')`, then `state.changed` posts `fixtures.empty` → no notice is shown, and a later `disconnected` post shows neither the notice nor the token; (5) the recorded request options carry the limit, if the test kit exposes them; otherwise say in the notes that it does not.
- [ ] **Step 2: Run `bun run test`** — Expected: FAIL on these assertions.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the gate** (with validate and check).
- [ ] **Step 5: Commit** the files above with `fix: close the findings left open by the task reviews`.

### Task 30: Manual live-verification checklist
**Risk:** normal

**Files:**
- Create: `docs/plans/2026-12-30-mergify-plugin-live-verification.md`

**Interfaces:**
- Consumes: the finished plugin.
- Produces: the record of the one manual pass the design requires. Nothing in the automated suite exercises these; they are the items the map and the design mark as not verified live.

- [ ] **Step 1: Write the checklist file** with one row per item below and the columns `Item | How to check | Status | Notes`. Set every `Status` to `not yet run`. Do not mark an item passed unless you ran it against a real Mergify repository in the running Orca app in this session; if you cannot run it, it stays `not yet run`. Record no token, real repository name, account name or home path in the notes: write `<owner>/<repo>` and `#<n>`.

  1. Response shapes at `Mergify-Version: 2026-12-14`, each read once and compared with the guards: merge-queue `status`; `logs` with `event_type=action.queue.leave` (metadata `merged`, `dequeue_code`, `reason`, `batch_id`, `unsuccessful_checks`); `search/tests`; `tests/{id}/failures`; `test-selection/batches/{batch_id}/failure-first`; `POST test-states`; `/user`.
  2. `received_from` is accepted in the ISO form the client sends, and `Link` pagination returns `rel="next"` on the Mergify host.
  3. Auth failure: a revoked token answers 401 or 403, `/user` then fails, and the panel returns to not connected; a repository the token cannot reach answers 403 or 404 while `/user` passes, and only that repository is noted.
  4. A repository without a Mergify queue answers `MERGE_QUEUE_DISABLED` or 404 on `status` and is noted as having no queue.
  5. The three Test Engine empty states: which call answers 402 `SUBSCRIPTION_FEATURE_REQUIRED`; what a repository without Test Engine answers on `search/tests` (the client assumes a 404 without a code, or one of two codes); `TEST_BRANCH_NOT_TRACKED` on an untracked default branch.
  6. Rate limiting: whether 429 carries `Retry-After`, and in which form.
  7. Queue and dequeue from the palette on the focused workspace: the 202 is followed by the pull request appearing in `status`; a pending request really is absent from `status` meanwhile; the outcome arrives as a notification and the command's return value is shown nowhere.
  8. A pull request leaving the queue unmerged: the notification, the left row with its reason, the status bar's danger tone, and the tone clearing when the panel is shown; a pull request that left while Orca was closed is reported on the next start.
  9. The panel is closed when hidden, so `setup` reruns and `state.get` is sent on each show; a `state.changed` post while the panel is open and visible triggers the second `state.get`.
  10. Workspace ids: `workspace.removed` carries a raw `workspaceId` different from `workspaceListId`, and the list id is what `workspace.list`, `workspace.readContext`, `workspace.changed` and the `workspace.create` result use.
  11. Fix with agent: the workspace is created from the default branch, in the background, with the project's setup run; the branch Orca derived is read back from the list; each value of the `fixAgent` setting is accepted as `agent`; a failing setup script's message reaches the panel; an agent failure after creation rejects with `workspace was created: <id>` and no second workspace appears; the brief arrives whole at 4096 characters.
  12. Quarantine from a failed row and from the backlog: the test becomes quarantined in Mergify with `unquarantine_when_healthy` set and the plugin's reason.
  13. `gh`: `gh pr view -- <branch>` with `--json` accepts the branch after `--`; "no pull request" is exit 1 with the stderr the adapter matches; exit 4 when logged out; `gh repo view` on a fork resolves the repository `gh pr view` uses; an empty `defaultBranchRef`.
  14. `mergify auth token --api-url https://api.mergify.com` prints a bare `mut_…` token on stdout, and `MERGIFY_TOKEN` overrides the stored login.
  15. The loader: `orca plugin dev watch .` loads the panel from `src/presentation/` and reloads on save; relative imports with explicit `.ts` extensions load in the real worker; the status bar text is restored after an Orca restart.
  16. Secret hygiene on the live run: `orca plugin logs` for the plugin, its storage file and the created agent's prompt contain no token.

- [ ] **Step 2: Verify the file's hygiene.** Run: `grep -nE "mut_[A-Za-z0-9]{6,}|/Users/|/home/" docs/plans/2026-12-30-mergify-plugin-live-verification.md` — Expected: no output. Run: `grep -c "not yet run" docs/plans/2026-12-30-mergify-plugin-live-verification.md` — Expected: `16`, less only the items actually run in this session.
- [ ] **Step 3: Commit**

```bash
git add docs/plans/2026-12-30-mergify-plugin-live-verification.md
git commit -m "docs: add the live verification checklist for the Mergify plugin"
```
