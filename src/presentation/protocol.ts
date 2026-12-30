// The panel <-> worker contract, declared once: panel.tsx and worker.ts both read it.
export type ActionResult = { ok: true } | { ok: false; message: string }
/** `agentStarted` is false when Orca made the workspace but could not start the agent in it. */
export type FixState = { key: string; workspaceId: string; agentStarted: boolean } | null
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
    /** Queue and Requeue. */
    'queue.add': { input: { pullRequest: string }; output: ActionResult }
    'queue.remove': { input: { pullRequest: string }; output: ActionResult }
    'departure.dismiss': { input: { pullRequest: string }; output: ActionResult }
    'backlog.select': { input: { repository: string }; output: ActionResult }
    'test.quarantine': { input: { repository: string; testName: string }; output: ActionResult }
    'fix.dispatch': { input: FixRequest; output: ActionResult }
    'fix.clear': { input: { key: string }; output: ActionResult }
    'fix.open': { input: { workspaceId: string }; output: ActionResult }
    'refresh': { output: ActionResult }
  }
  interface PluginPanelEvents {
    'state.changed': Snapshot
  }
}
