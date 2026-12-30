// The panel <-> worker contract, declared once: the panel's page and worker.ts both read it.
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
/** Only a queued row has `progress`; `reason` is why Mergify says a row left. */
export type QueueRow = {
  key: string
  number: number
  branch: string
  url: string
  projectId: string | null
  kind: 'requested' | 'queued' | 'left'
  progress: QueueProgress | null
  reason: string | null
  tests: TestRow[]
  checks: CheckRow[]
}
export type ReadyRow = { key: string; number: number; branch: string; url: string }
/** Empty until the tests have been loaded: they never are without a press. */
export type TestsSection = { note: string | null; rows: TestRow[] }
/**
 * `defaultBranch` is empty when it is not known. `placeholder` is what to say of a queue that has nothing to show, or is not there; `tests`
 * is null when there is no queue to go with them.
 */
export type RepositoryView = {
  name: string
  defaultBranch: string
  queue: QueueRow[]
  ready: ReadyRow[]
  placeholder: 'loading' | 'nothing' | 'no-queue' | null
  tests: TestsSection | null
  unseenDepartures: number
}
/** Why a connection stopped: what happened, and what to do about it, where backquotes mark a command. */
export type ConnectFailure = { title: string; remedy: string; canRetry: boolean }
/** Getting hold of a token, then asking Mergify whose it is; under way until there is a `failure`. */
export type ConnectAttempt = { means: 'cli' | 'token'; step: 'credential' | 'account'; failure: ConnectFailure | null }
/**
 * `login` is null when it is not known who is signed in; `watching` names the other repositories with a merge queue.
 * `repository` is that of the focused workspace: 'none' without a GitHub repository in focus, 'unknown' until it is found.
 */
export type Snapshot =
  | { status: 'disconnected'; notes: string[]; attempt: ConnectAttempt | null }
  | { status: 'connected'; notes: string[]; login: string | null; watching: string[]; settings: PluginSettings; repository: RepositoryView | 'none' | 'unknown' }
export type MergedPullRequest = { repository: string; number: number }
export type FixRequest =
  | { kind: 'test'; repository: string; testName: string; testId: string | null; projectId: string | null }
  | { kind: 'check'; pullRequest: string; checkName: string; projectId: string | null }

declare module 'orca' {
  interface PluginRequests {
    'state.get': { output: Snapshot }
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
