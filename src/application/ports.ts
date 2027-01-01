import type { BranchPullRequest, FixDispatch } from '../domain/fix-dispatch.ts'
import type { ChecksTally, DepartureEvent, PullRequestRef, PullRequestState, QueueMerge, QueuePause, FormingBatch, QueueBatch, QueuePlace, QueueReadiness, QueueRow, RepositoryRef } from '../domain/queue.ts'
import type { TestFacts } from '../domain/test-facts.ts'
import type { Health, TestVerdict } from '../domain/test-health.ts'
import type { Quarantine, TestReading } from '../domain/tracked-test.ts'

export type RefusalCode =
  | 'not-connected' | 'credential-rejected' | 'secrets-unavailable' | 'invalid-token' | 'cli-missing' | 'cli-not-logged-in'
  | 'repository-inaccessible' | 'no-merge-queue' | 'already-queued' | 'queue-requested' | 'leaving-queue' | 'not-queueable'
  | 'not-queued' | 'draft-pull-request' | 'pull-request-not-found' | 'command-restricted' | 'write-role-required' | 'configuration-invalid'
  | 'quarantine-not-in-plan' | 'test-engine-not-set-up' | 'branch-not-tracked' | 'already-quarantined' | 'not-quarantined' | 'ambiguous-test-name'
  | 'rate-limited' | 'unavailable' | 'unexpected-response' | 'no-pull-request' | 'no-workspace' | 'no-project'
  | 'no-default-branch' | 'duplicate-dispatch' | 'setup-failed' | 'brief-too-long' | 'host-unavailable' | 'unknown'
/** `program` is the command line tool that refused, when one did. */
export type Refusal = { code: RefusalCode; detail: string | null; retryAfterMs?: number; program?: 'gh' | 'mergify' | 'orca' }
export type Result<T> = { ok: true; value: T } | { ok: false; refusal: Refusal }

export function ok<T>(value: T): Result<T> {
  return { ok: true, value }
}

export function refuse(code: RefusalCode, detail: string | null = null, retryAfterMs?: number): Result<never> {
  return { ok: false, refusal: retryAfterMs === undefined ? { code, detail } : { code, detail, retryAfterMs } }
}

/** The whole queue in order; `pause` is null unless it is paused. */
export type QueueReading = { places: QueuePlace[]; batches: QueueBatch[]; forming: FormingBatch[]; pause: QueuePause | null }
/** `defaultBranch` is empty when gh reports none. */
export type LocatedRepository = { repository: RepositoryRef; defaultBranch: string }
/** What GitHub tells of a pull request besides its state; `base` is the branch it is to merge into. While not known, `title` is empty and the others are null. */
export type PullRequestFacts = { title: string; updatedAt: number | null; checks: ChecksTally | null; base: string | null }
export type LocatedPullRequest = PullRequestFacts & { number: number; state: PullRequestState; headBranch: string; url: string }
/** `id` is the id Orca lists the workspace under, not its raw id. */
export type LocalWorkspace = { id: string; projectId: string | null; path: string; branch: string | null }
export type LocalProject = { id: string; path: string }
export type LaunchedFix = { workspaceId: string; branch: string | null; agentStarted: boolean }
export type TrackedPullRequest = PullRequestFacts & QueueRow & {
  ref: PullRequestRef
  /** Null when no workspace has its branch, as for one the user opened elsewhere. */
  workspaceId: string | null
  projectId: string | null
  branch: string
  url: string
  /** Null while Mergify has not yet answered which tests failed on departure. */
  failedTests: TestVerdict[] | null
}
export type TrackingState = { pullRequests: Record<string, TrackedPullRequest>; lastSeenAt: Record<string, number>; dispatches: FixDispatch[] }
export const EMPTY_TRACKING: TrackingState = { pullRequests: {}, lastSeenAt: {}, dispatches: [] }
export type Notice =
  | { kind: 'merged'; pullRequest: PullRequestRef; branch: string }
  | { kind: 'left'; pullRequest: PullRequestRef; branch: string; reason: string | null }
  /** Mergify gave up a request to queue it before it joined, as it does when commits are pushed. */
  | { kind: 'cancelled'; pullRequest: PullRequestRef; branch: string }
  | { kind: 'command'; command: 'queue' | 'dequeue'; result: Result<PullRequestRef> }
  /** Mergify rejected the stored token, so the plugin gave it up. */
  | { kind: 'disconnected'; refusal: Refusal }
  | { kind: 'disconnect-refused'; refusal: Refusal }
export type PollIntervals = { activeMs: number; idleMs: number }

/** By number, those of a base branch that nobody has queued; of very many, only the first. */
export type UnqueuedPullRequests = Map<number, QueueReadiness>
export interface MergeQueue {
  unqueued(repository: RepositoryRef, base: string): Promise<Result<UnqueuedPullRequests>>
  /** Each base branch has a queue of its own. Null leaves the choice to Mergify, which can change with what is queued: only for when the default branch is not known. */
  read(repository: RepositoryRef, branch: string | null): Promise<Result<QueueReading>>
  departuresSince(repository: RepositoryRef, since: number): Promise<Result<DepartureEvent[]>>
  /** The latest merges of the queue, newest first. */
  merges(repository: RepositoryRef, limit: number): Promise<Result<QueueMerge[]>>
  queue(pullRequest: PullRequestRef): Promise<Result<void>>
  dequeue(pullRequest: PullRequestRef): Promise<Result<void>>
}
/** The most rows one list of tests, or of quarantines, is read to; past it the list is truncated. */
export const BACKLOG_LIMIT = 200
export interface TestHealth {
  /** At most `BACKLOG_LIMIT` rows of the default branch; of a name, only those of that exact one. */
  tests(repository: RepositoryRef, which: { healths: readonly Health[] } | { name: string }): Promise<Result<{ readings: TestReading[]; truncated: boolean }>>
  /** Those of every branch, at most `BACKLOG_LIMIT`. */
  quarantines(repository: RepositoryRef): Promise<Result<{ quarantines: Quarantine[]; truncated: boolean }>>
  healthyCount(repository: RepositoryRef): Promise<Result<number>>
  /** Refused only when nothing at all could be read. */
  facts(repository: RepositoryRef, testId: string): Promise<Result<TestFacts>>
  /** One that is already gone counts as lifted. */
  lift(repository: RepositoryRef, quarantineId: string): Promise<Result<void>>
  /** One verdict per test id. */
  verdicts(repository: RepositoryRef, testNames: readonly string[]): Promise<Result<TestVerdict[]>>
  failedTests(repository: RepositoryRef, batchId: string): Promise<Result<string[]>>
  quarantine(repository: RepositoryRef, testName: string, reason: string): Promise<Result<void>>
}
/** The shape of a personal Mergify user token. */
export const USER_TOKEN = /^mut_\S+$/
export interface TokenVerifier {
  verify(token: string): Promise<Result<{ login: string }>>
}
export interface TokenImporter {
  importToken(): Promise<Result<string>>
}
export type PullRequestAuthors = 'me' | 'others'
export interface PullRequestLocator {
  /** Null when the path is not a GitHub repository. */
  repository(path: string): Promise<Result<LocatedRepository | null>>
  /** Answers from what was last heard, unless that is as old as `maxAgeMs`. */
  pullRequest(path: string, branch: string, options?: { maxAgeMs?: number }): Promise<Result<LocatedPullRequest | null>>
  /** As fresh as for `pullRequest`, whatever has become of its branch. */
  pullRequestByNumber(pullRequest: PullRequestRef, options?: { maxAgeMs?: number }): Promise<Result<LocatedPullRequest | null>>
  /** As fresh as for `pullRequest`; of very many, only the newest. Those of others leave out what Mergify opens to test a batch. */
  openPullRequests(repository: RepositoryRef, options: { from: PullRequestAuthors; maxAgeMs?: number }): Promise<Result<LocatedPullRequest[]>>
  /** What has become of a branch, asked of the repository by name, as its checkout may be gone: null when it has no pull request. As fresh as for `pullRequest`. */
  branchPullRequest(repository: RepositoryRef, branch: string, options?: { maxAgeMs?: number }): Promise<Result<BranchPullRequest | null>>
  forget(): void
}
export interface Workspaces {
  // Refused with 'host-unavailable' when Orca does not answer: never an empty list, which means there are none.
  local(): Promise<Result<LocalWorkspace[]>>
  projects(): Promise<Result<LocalProject[]>>
  focused(): Promise<Result<LocalWorkspace | null>>
  open(workspaceId: string): Promise<Result<void>>
  /** Hears that a workspace was created or removed, or is on another branch. */
  subscribe(listener: () => void): () => void
  /** Hears that another workspace is focused, or none. */
  subscribeFocus(listener: () => void): () => void
}
/** The browser inside Orca. */
export interface OrcaBrowser {
  /** Shows a pull request beside what is open in the workspace. */
  openPullRequest(url: string, workspaceId: string): Promise<Result<void>>
}
export interface FixAgentLauncher {
  launch(request: { projectId: string; name: string; baseBranch: string; agent: string; brief: string }): Promise<Result<LaunchedFix>>
}
export interface TrackingStore {
  /** Rejects when the stored state cannot be read: never the empty state, which means nothing is tracked. */
  load(): Promise<TrackingState>
  /**
   * The only way to write. Changes run one at a time, each on the state the previous one left;
   * returns what is now stored. A change that returns the state it was given writes nothing.
   * Like load, rejects when the stored state cannot be read, and then changes nothing.
   */
  update(change: (latest: TrackingState) => TrackingState): Promise<TrackingState>
}
export interface Credentials {
  /** Null when none is stored; refused with 'secrets-unavailable' when that cannot be told. */
  token(): Promise<Result<string | null>>
  /** Whose token is stored; null when that is not known. */
  login(): Promise<string | null>
  store(token: string, login: string): Promise<Result<void>>
  /** Refused when the token could not be deleted: it is still stored. */
  clear(): Promise<Result<void>>
}
export interface Notifier {
  notify(notice: Notice): Promise<void>
}
export interface Clock {
  now(): number
}
/** The longest status bar text Orca shows. */
export const STATUS_TEXT_LIMIT = 64
export type StatusBarModel = { text: string; tone: 'neutral' | 'danger'; tooltip: string }
export interface StatusBar {
  show(model: StatusBarModel): Promise<void>
}
