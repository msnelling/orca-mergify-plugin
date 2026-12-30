import { pullRequestKey, type PullRequestRef, type RepositoryRef } from '../domain/queue.ts'
import { type Clock, type MergeQueue, ok, type Result, refuse, type TrackedPullRequest, type TrackingStore, type Workspaces } from './ports.ts'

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

export function createQueueActions(deps: {
  mergeQueue: MergeQueue
  workspaces: Workspaces
  store: TrackingStore
  clock: Clock
  refresh: (repository: RepositoryRef) => Promise<void>
}): QueueActions {
  const { mergeQueue, workspaces, store, clock, refresh } = deps

  /** Asks Mergify about a tracked pull request, then reads back what became of it, whatever the answer. */
  async function ask(key: string, command: (pullRequest: PullRequestRef) => Promise<Result<void>>): Promise<Result<void>> {
    const row = (await store.load()).pullRequests[key]
    if (!row) return refuse('no-pull-request')
    const result = await command(row.ref)
    await refresh(row.ref.repository)
    return result
  }

  async function recordRequest(key: string): Promise<void> {
    const at = clock.now()
    await store.update((latest) => {
      const row = latest.pullRequests[key]
      if (!row) return latest
      return { ...latest, pullRequests: { ...latest.pullRequests, [key]: { ...row, standing: { kind: 'requested', at } } } }
    })
  }

  function queue(key: string): Promise<Result<void>> {
    return ask(key, async (pullRequest) => {
      const result = await mergeQueue.queue(pullRequest)
      // Before the refresh, which would otherwise not know the pull request is expected in the queue.
      if (result.ok) await recordRequest(key)
      return result
    })
  }

  function dequeue(key: string): Promise<Result<void>> {
    return ask(key, (pullRequest) => mergeQueue.dequeue(pullRequest))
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
