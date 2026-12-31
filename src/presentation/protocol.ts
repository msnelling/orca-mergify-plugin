// The panel <-> worker contract, declared once: the panel's page and worker.ts both read it.
import type { BatchStage } from '../domain/queue.ts'
import type { PluginSettings } from '../application/settings.ts'

export type ActionResult = { ok: true } | { ok: false; message: string }
/** `agentStarted` is false when Orca made the workspace but could not start the agent in it. */
export type FixState = { workspaceId: string; agentStarted: boolean } | null
export type TestRow = {
  key: string
  repository: string
  testName: string
  testId: string | null
  health: 'healthy' | 'flaky' | 'broken' | 'dormant'
  impact: 'low' | 'medium' | 'high' | null
  quarantined: boolean
  canQuarantine: boolean
  canFix: boolean
  fix: FixState
}
export type CheckRow = { key: string; name: string; canFix: boolean; fix: FixState }
/** `position` counts from 1; `estimatedMergeAt` is in epoch milliseconds, and may have passed. */
export type QueueProgress = { position: number; checks: { passed: number; total: number } | null; estimatedMergeAt: number | null }
/** The checks GitHub has for a pull request; skipped and neutral ones count as passed. */
export type ChecksTally = { passed: number; failed: number; running: number }
/**
 * A pull request on show, the user's or someone else's. `isFocused` when it is that of the focused workspace. `title` is empty,
 * and `updatedAt` (epoch milliseconds) and `checks` are null, while not known. `readiness` says whether an open one meets the conditions of the queue,
 * as far as Mergify tells. Only a queued one has `progress`; `reason`
 * is why Mergify says one left.
 */
export type PullRequestRow = {
  key: string
  number: number
  title: string
  branch: string
  url: string
  projectId: string | null
  isFocused: boolean
  kind: 'draft' | 'open' | 'requested' | 'queued' | 'left'
  readiness: 'ready' | 'waiting' | null
  updatedAt: number | null
  checks: ChecksTally | null
  progress: QueueProgress | null
  reason: string | null
  tests: TestRow[]
  failedChecks: CheckRow[]
}
/** A place in the merge queue, whoever's pull request it is. */
export type QueuePlace = {
  key: string
  number: number
  title: string
  url: string
  author: string
  isOwn: boolean
  position: number
  estimatedMergeAt: number | null
}
/** `pullRequests` are keys of the `line`. `parts` are what a failed batch was split into, to find the pull request at fault. */
export type BatchRow = { stage: BatchStage; checks: { passed: number; total: number; failed: number }; pullRequests: string[]; parts: BatchRow[] }
/** A batch that still takes in pull requests, which are waiting in the `line`: it starts with `target` of them, or at `startsBy` (epoch milliseconds). */
export type FormingRow = { pullRequests: string[]; target: number; startsBy: number | null }
/** A pull request the queue has merged; `at` is in epoch milliseconds. */
export type MergedRow = { number: number; title: string; url: string; author: string; at: number }
/** Empty until the tests have been loaded: they never are without being asked for. */
export type TestsSection = { isLoaded: boolean; note: string | null; rows: TestRow[] }
/**
 * `pullRequests` are the user's own: the focused one first, then those that left, are queued, requested, open and draft.
 * `others` are the open ones of other people, in the same order, while the settings have them shown.
 * `line` is the whole queue in order. `placeholder` is what to say in place of a queue that has yet to be read, could not be, or is not
 * there; an empty `line` without one is an empty queue. `pause` is set while the queue is paused. `merged` holds the latest
 * few, newest first. `tests` is null when there is no queue to go with them.
 */
export type RepositoryView = {
  name: string
  defaultBranch: string
  pullRequests: PullRequestRow[]
  others: PullRequestRow[]
  line: QueuePlace[]
  batches: BatchRow[]
  forming: FormingRow[]
  pause: { reason: string | null } | null
  merged: MergedRow[]
  placeholder: 'loading' | 'unreadable' | 'no-queue' | null
  tests: TestsSection | null
  unseenDepartures: number
}
/**
 * A repository that is watched but not on show: its queue, as in `RepositoryView`, and the user's own pull requests, queued or
 * not. When the queue could not be read just now, `reading` says whether what was read before is still there to show.
 */
export type WatchedSummary = Pick<RepositoryView, 'name' | 'line' | 'batches' | 'forming' | 'pause' | 'pullRequests'> & { reading: 'latest' | 'outdated' | 'none' }
/** Why a connection stopped: what happened, and what to do about it, where backquotes mark a command. */
export type ConnectFailure = { title: string; remedy: string; canRetry: boolean }
/** Getting hold of a token, then asking Mergify whose it is; under way until there is a `failure`. */
export type ConnectAttempt = { means: 'cli' | 'token'; step: 'credential' | 'account'; failure: ConnectFailure | null }
/**
 * `login` is null when it is not known who is signed in; `watching` has the other repositories with a merge queue.
 * `repository` is that of the focused workspace: 'none' without a GitHub repository in focus, 'unknown' until it is found.
 */
export type Snapshot =
  | { status: 'disconnected'; notes: string[]; attempt: ConnectAttempt | null }
  | { status: 'connected'; notes: string[]; login: string | null; watching: WatchedSummary[]; settings: PluginSettings; repository: RepositoryView | 'none' | 'unknown' }
export type MergedPullRequest = { repository: string; number: number }
export type FixRequest =
  | { kind: 'test'; repository: string; testName: string; testId: string | null; projectId: string | null }
  | { kind: 'check'; pullRequest: string; checkName: string; projectId: string | null }

declare module 'orca' {
  interface PluginRequests {
    'state.get': { output: Snapshot }
    /** Reads everything again. */
    'state.refresh': { output: ActionResult }
    'connection.useCli': { output: ActionResult }
    'connection.saveToken': { input: { token: string }; output: ActionResult }
    /** Gives up the connection under way, or puts away one that failed. */
    'connection.abandon': { output: ActionResult }
    'connection.disconnect': { output: ActionResult }
    'settings.change': { input: { key: keyof PluginSettings; value: string | number }; output: ActionResult }
    /** In Orca's own browser; the panel itself opens the system's. */
    'pull-request.open': { input: { pullRequest: string }; output: ActionResult }
    /** Queue and Requeue. */
    'queue.add': { input: { pullRequest: string }; output: ActionResult }
    'queue.remove': { input: { pullRequest: string }; output: ActionResult }
    'departure.dismiss': { input: { pullRequest: string }; output: ActionResult }
    'backlog.select': { input: { repository: string }; output: ActionResult }
    'test.quarantine': { input: { repository: string; testName: string }; output: ActionResult }
    'fix.dispatch': { input: FixRequest; output: ActionResult }
    'fix.clear': { input: { key: string }; output: ActionResult }
    'fix.open': { input: { workspaceId: string }; output: ActionResult }
  }
  interface PluginPanelEvents {
    'state.changed': Snapshot
    'pull-request.merged': MergedPullRequest
  }
}
