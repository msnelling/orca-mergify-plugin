import { pullRequestKey, type PullRequestRef, type RepositoryRef } from '../domain/queue.ts'
import { type Clock, type Credentials, type MergeQueue, ok, type PullRequestLocator, type Result, refuse, type TrackedPullRequest, type TrackingStore, type Workspaces } from './ports.ts'
import { pullRequestOf } from './workspace-pull-request.ts'

export type QueueActions = {
  /** Also requeues: a row that left the queue is asked for again. A draft is refused. */
  queue(key: string): Promise<Result<void>>
  dequeue(key: string): Promise<Result<void>>
  /** Both act on the pull request of the focused workspace, and answer which it was. */
  queueFocused(): Promise<Result<PullRequestRef>>
  dequeueFocused(): Promise<Result<PullRequestRef>>
}

/** Whether both were read and are one account's; what could not be read may be another's. */
function isSameAccount(before: Result<string | null>, now: Result<string | null>): boolean {
  return before.ok && now.ok && before.value === now.value
}

export function createQueueActions(deps: {
  credentials: Credentials
  mergeQueue: MergeQueue
  workspaces: Workspaces
  locator: PullRequestLocator
  store: TrackingStore
  clock: Clock
  /** One of the open pull requests of others that are on show, which are not tracked. */
  otherPullRequest: (key: string) => TrackedPullRequest | undefined
  refresh: (repository: RepositoryRef) => Promise<void>
}): QueueActions {
  const { credentials, mergeQueue, workspaces, locator, store, clock, otherPullRequest, refresh } = deps

  /** What is held may be from before it was marked ready for review, so a draft is asked about again. */
  async function isNoDraft({ ref, state }: TrackedPullRequest): Promise<Result<void>> {
    if (state !== 'draft') return ok(undefined)
    const now = await locator.pullRequestByNumber(ref, { maxAgeMs: 0 })
    if (!now.ok) return now
    return now.value?.state === 'draft' ? refuse('draft-pull-request') : ok(undefined)
  }

  /** Asks Mergify about a pull request on show, then reads back what became of it, whatever the answer. */
  async function ask(key: string, command: (row: TrackedPullRequest) => Promise<Result<void>>): Promise<Result<void>> {
    const row = (await store.load()).pullRequests[key] ?? otherPullRequest(key)
    if (!row) return refuse('no-pull-request')
    const result = await command(row)
    await refresh(row.ref.repository)
    return result
  }

  /**
   * An accepted request is tracked to its end, so `asked`, the row it was made for, is stored when it was not tracked, or
   * was dismissed meanwhile. Not when the account may have changed since `token` was read: it would be carried into another one.
   */
  async function recordRequest(key: string, asked: TrackedPullRequest, token: Result<string | null>): Promise<void> {
    const at = clock.now()
    const missing = isSameAccount(token, await credentials.token()) ? asked : undefined
    // A reset that follows this check is queued behind the update.
    await store.update((latest) => {
      const row = latest.pullRequests[key] ?? missing
      if (!row) return latest
      return { ...latest, pullRequests: { ...latest.pullRequests, [key]: { ...row, standing: { kind: 'requested', at } } } }
    })
  }

  /** Mergify reports no departure of what has yet to join, so a request that was taken back ends here. */
  async function withdrawRequest(key: string): Promise<void> {
    await store.update((latest) => {
      const row = latest.pullRequests[key]
      if (row?.standing.kind !== 'requested') return latest
      return { ...latest, pullRequests: { ...latest.pullRequests, [key]: { ...row, standing: { kind: 'not-queued' } } } }
    })
  }

  async function queue(key: string): Promise<Result<void>> {
    // Before the row is loaded, so that a tracked one is never from an earlier account than the token. What GitHub lists of others is of no account.
    const token = await credentials.token()
    return ask(key, async (row) => {
      const allowed = await isNoDraft(row)
      if (!allowed.ok) return allowed
      const result = await mergeQueue.queue(row.ref)
      // Before the refresh, which would otherwise not know the pull request is expected in the queue.
      if (result.ok) await recordRequest(key, row, token)
      return result
    })
  }

  /** Mergify cancels a waiting request by itself, as on a push. One it no longer knows of, and that has not left the queue since, is as good as taken back. */
  async function isCancelled({ repository, number }: PullRequestRef, requestedAt: number): Promise<boolean> {
    const departures = await mergeQueue.departuresSince(repository, requestedAt)
    return departures.ok && !departures.value.some((departure) => departure.number === number)
  }

  function dequeue(key: string): Promise<Result<void>> {
    return ask(key, async ({ ref, standing }) => {
      const answer = await mergeQueue.dequeue(ref)
      const isMoot = !answer.ok && answer.refusal.code === 'not-queued' && standing.kind === 'requested' && (await isCancelled(ref, standing.at))
      const result = isMoot ? ok(undefined) : answer
      if (result.ok) await withdrawRequest(key)
      return result
    })
  }

  async function actOnFocused(act: (key: string) => Promise<Result<void>>): Promise<Result<PullRequestRef>> {
    const focused = await workspaces.focused()
    if (!focused.ok) return focused
    const workspace = focused.value
    if (!workspace) return refuse('no-workspace')
    const row = pullRequestOf(workspace, Object.values((await store.load()).pullRequests))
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
