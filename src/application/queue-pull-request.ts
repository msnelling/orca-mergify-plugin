import { pullRequestKey, type PullRequestRef, type RepositoryRef } from '../domain/queue.ts'
import { type Clock, type Credentials, type MergeQueue, ok, type Result, refuse, type TrackedPullRequest, type TrackingStore, type Workspaces } from './ports.ts'

export type QueueActions = {
  /** Also requeues: a row that left the queue is asked for again. */
  queue(key: string): Promise<Result<void>>
  dequeue(key: string): Promise<Result<void>>
  /** Both act on the pull request of the focused workspace, and answer which it was. */
  queueFocused(): Promise<Result<PullRequestRef>>
  dequeueFocused(): Promise<Result<PullRequestRef>>
}

/**
 * Of the rows tracked for one branch, its current pull request: one that has not left the queue over a
 * departed one, which stays on show after being replaced, and otherwise the newest.
 */
function currentPullRequest(rows: TrackedPullRequest[]): TrackedPullRequest | undefined {
  const departed = ({ standing }: TrackedPullRequest) => Number(standing.kind === 'left')
  return [...rows].sort((a, b) => departed(a) - departed(b) || b.ref.number - a.ref.number)[0]
}

/** Whether both were read and are one account's; what could not be read may be another's. */
function isSameAccount(before: Result<string | null>, now: Result<string | null>): boolean {
  return before.ok && now.ok && before.value === now.value
}

export function createQueueActions(deps: {
  credentials: Credentials
  mergeQueue: MergeQueue
  workspaces: Workspaces
  store: TrackingStore
  clock: Clock
  refresh: (repository: RepositoryRef) => Promise<void>
}): QueueActions {
  const { credentials, mergeQueue, workspaces, store, clock, refresh } = deps

  /** Asks Mergify about a tracked pull request, then reads back what became of it, whatever the answer. */
  async function ask(key: string, command: (row: TrackedPullRequest) => Promise<Result<void>>): Promise<Result<void>> {
    const row = (await store.load()).pullRequests[key]
    if (!row) return refuse('no-pull-request')
    const result = await command(row)
    await refresh(row.ref.repository)
    return result
  }

  /**
   * An accepted request is tracked to its end, so `asked`, the row it was made for, is put back when it was
   * dismissed meanwhile. Not when the account may have changed since `token` was read: it would be carried into another one.
   */
  async function recordRequest(key: string, asked: TrackedPullRequest, token: Result<string | null>): Promise<void> {
    const at = clock.now()
    const dismissed = isSameAccount(token, await credentials.token()) ? asked : undefined
    // A reset that follows this check is queued behind the update.
    await store.update((latest) => {
      const row = latest.pullRequests[key] ?? dismissed
      if (!row) return latest
      return { ...latest, pullRequests: { ...latest.pullRequests, [key]: { ...row, standing: { kind: 'requested', at } } } }
    })
  }

  async function queue(key: string): Promise<Result<void>> {
    // Before the row is loaded, so that the row is never from an earlier account than the token.
    const token = await credentials.token()
    return ask(key, async (row) => {
      const result = await mergeQueue.queue(row.ref)
      // Before the refresh, which would otherwise not know the pull request is expected in the queue.
      if (result.ok) await recordRequest(key, row, token)
      return result
    })
  }

  function dequeue(key: string): Promise<Result<void>> {
    return ask(key, ({ ref }) => mergeQueue.dequeue(ref))
  }

  async function actOnFocused(act: (key: string) => Promise<Result<void>>): Promise<Result<PullRequestRef>> {
    const focused = await workspaces.focused()
    if (!focused.ok) return focused
    const workspace = focused.value
    if (!workspace) return refuse('no-workspace')
    // By branch too: a departure stays on show after its workspace has moved to another branch.
    const rows = Object.values((await store.load()).pullRequests)
    const row = currentPullRequest(rows.filter((r) => r.workspaceId === workspace.id && r.branch === workspace.branch))
    if (!row) return refuse('no-pull-request')
    const result = await act(pullRequestKey(row.ref))
    return result.ok ? ok(row.ref) : result
  }

  return {
    queue,
    dequeue,
    queueFocused: () => actOnFocused(queue),
    dequeueFocused: () => actOnFocused(dequeue)
  }
}
