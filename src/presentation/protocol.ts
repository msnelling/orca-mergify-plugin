// The panel <-> worker contract, declared once: panel.tsx and worker.ts both read it.
export type ActionResult = { ok: true } | { ok: false; message: string }
/** `agentStarted` is false when Orca made the workspace but could not start the agent in it. */
export type FixState = { workspaceId: string; agentStarted: boolean } | null
/** `verdict` is `health` and `impact` in words. */
export type TestRow = {
  key: string
  repository: string
  testName: string
  testId: string | null
  verdict: string
  health: 'healthy' | 'flaky' | 'broken' | 'dormant'
  impact: 'low' | 'medium' | 'high' | null
  quarantined: boolean
  canQuarantine: boolean
  canFix: boolean
  fix: FixState
}
export type CheckRow = { key: string; name: string; canFix: boolean; fix: FixState }
/** `estimatedMergeAt` is in epoch milliseconds, and may have passed; `waitingFor` is the number of the pull request ahead. */
export type QueueProgress = { position: number; checks: { passed: number; total: number } | null; estimatedMergeAt: number | null; waitingFor: number | null }
/** `summary` is `progress`, which only a queued row has, or `reason`, why Mergify says a row left, in words. */
export type QueueRow = {
  key: string
  number: number
  branch: string
  url: string
  projectId: string | null
  kind: 'requested' | 'queued' | 'left'
  summary: string
  progress: QueueProgress | null
  reason: string | null
  tests: TestRow[]
  checks: CheckRow[]
}
export type ReadyRow = { key: string; number: number; branch: string }
/** `offersLoad` until the tests have been loaded: they never are without a press. */
export type TestsSection = { offersLoad: boolean; note: string | null; rows: TestRow[] }
/** `placeholder` is what to say of a queue that has nothing to show; `tests` is null when there is no queue to go with them. */
export type RepositoryView = {
  name: string
  queue: QueueRow[]
  ready: ReadyRow[]
  placeholder: 'loading' | 'nothing' | 'no-queue' | null
  tests: TestsSection | null
  unseenDepartures: number
}
/** `repository` is that of the focused workspace: 'none' without a GitHub repository in focus, 'unknown' until it is found. */
export type Snapshot =
  | { status: 'disconnected'; notes: string[] }
  | { status: 'connected'; notes: string[]; repository: RepositoryView | 'none' | 'unknown' }
export type FixRequest =
  | { kind: 'test'; repository: string; testName: string; testId: string | null; projectId: string | null }
  | { kind: 'check'; pullRequest: string; checkName: string; projectId: string | null }

declare module 'orca' {
  interface PluginRequests {
    'state.get': { output: Snapshot }
    'connection.useCli': { output: ActionResult }
    'connection.saveToken': { input: { token: string }; output: ActionResult }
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
  }
}
