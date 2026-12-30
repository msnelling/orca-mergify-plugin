import { pullRequestKey, type RepositoryRef, repositoryKey } from '../domain/queue.ts'
import {
  type Clock,
  type Credentials,
  EMPTY_TRACKING,
  type LocalProject,
  type LocalWorkspace,
  type LocatedRepository,
  type MergeQueue,
  type Notifier,
  type PollIntervals,
  type PullRequestLocator,
  type Refusal,
  type RefusalCode,
  type Result,
  type TestHealth,
  type TrackedPullRequest,
  type TrackingState,
  type TrackingStore,
  type Workspaces
} from './ports.ts'

export type RepositoryStatus = 'ok' | 'no-queue' | 'inaccessible' | 'failing'
export type WatchedRepository = { ref: RepositoryRef; defaultBranch: string; projectIds: string[]; status: RepositoryStatus; dueAt: number; failures: number }
export type WatchState = { connected: boolean; repositories: WatchedRepository[]; tracking: TrackingState; refreshedAt: number | null; problems: Refusal[] }
export type QueueWatch = {
  /** Reads the credentials and the stored tracking: no network, no CLI. */
  restore(): Promise<void>
  refresh(options?: { full?: boolean }): Promise<void>
  state(): WatchState
  subscribe(listener: (state: WatchState) => void): () => void
}

type Rows = TrackingState['pullRequests']
/** The first refusal of each code, so a failure shared by many lookups is reported once. */
type Problems = Map<RefusalCode, Refusal>

const DISCONNECTED: WatchState = { connected: false, repositories: [], tracking: EMPTY_TRACKING, refreshedAt: null, problems: [] }

function valueFrom<T>(result: Result<T>, problems: Problems): T | null {
  if (result.ok) return result.value
  const { code } = result.refusal
  if (!problems.has(code)) problems.set(code, result.refusal)
  return null
}

export function createQueueWatch(deps: {
  credentials: Credentials
  mergeQueue: MergeQueue
  testHealth: TestHealth
  locator: PullRequestLocator
  workspaces: Workspaces
  store: TrackingStore
  notifier: Notifier
  clock: Clock
  intervals: () => Promise<PollIntervals>
  credentialRejected: () => Promise<void>
}): QueueWatch {
  const { credentials, mergeQueue, locator, workspaces, store, clock } = deps
  const listeners = new Set<(state: WatchState) => void>()
  let current = DISCONNECTED

  function publish(next: WatchState): void {
    current = next
    for (const listener of listeners) listener(next)
  }

  async function locateRepositories(paths: Iterable<string>, problems: Problems): Promise<Map<string, LocatedRepository>> {
    const located = new Map<string, LocatedRepository>()
    for (const path of new Set(paths)) {
      const repository = valueFrom(await locator.repository(path), problems)
      if (repository) located.set(path, repository)
    }
    return located
  }

  /** A row already tracked keeps what has been learnt about its stay in the queue. */
  async function locatePullRequests(local: LocalWorkspace[], located: Map<string, LocatedRepository>, tracked: Rows, problems: Problems): Promise<Rows> {
    const found: Rows = {}
    for (const { id, projectId, path, branch } of local) {
      const repository = located.get(path)?.repository
      if (branch === null || !repository) continue
      const pullRequest = valueFrom(await locator.pullRequest(path, branch), problems)
      if (!pullRequest) continue
      const ref = { repository, number: pullRequest.number }
      const key = pullRequestKey(ref)
      const { standing, failedTests }: Pick<TrackedPullRequest, 'standing' | 'failedTests'> = tracked[key] ?? { standing: { kind: 'not-queued' }, failedTests: [] }
      found[key] = { ref, workspaceId: id, projectId, branch, url: pullRequest.url, state: pullRequest.state, standing, failedTests }
    }
    return found
  }

  /** A departure stays on show after its workspace is gone; nothing else does. */
  function stillTracked(rows: Rows, local: LocalWorkspace[]): Rows {
    const listed = new Set(local.map((workspace) => workspace.id))
    return Object.fromEntries(Object.entries(rows).filter(([, row]) => listed.has(row.workspaceId) || row.standing.kind === 'left'))
  }

  async function readQueues(projects: LocalProject[], located: Map<string, LocatedRepository>, problems: Problems): Promise<WatchedRepository[]> {
    const distinct = new Map([...located.values()].map((repository) => [repositoryKey(repository.repository), repository]))
    const watched: WatchedRepository[] = []
    for (const [key, { repository, defaultBranch }] of distinct) {
      const reading = valueFrom(await mergeQueue.read(repository), problems)
      const projectIds = projects.filter((project) => {
        const own = located.get(project.path)
        return own !== undefined && repositoryKey(own.repository) === key
      }).map((project) => project.id)
      watched.push({ ref: repository, defaultBranch, projectIds, status: reading ? 'ok' : 'failing', dueAt: clock.now(), failures: 0 })
    }
    return watched
  }

  return {
    restore: async () => {
      if ((await credentials.token()) === null) return
      current = { ...current, connected: true, tracking: await store.load() }
    },
    refresh: async (options) => {
      if ((await credentials.token()) === null) {
        publish(DISCONNECTED)
        return
      }
      const tracking = await store.load()
      if (options?.full) locator.forget()
      const local = await workspaces.local()
      const projects = await workspaces.projects()
      const problems: Problems = new Map()
      const located = await locateRepositories([...projects, ...local].map(({ path }) => path), problems)
      const found = await locatePullRequests(local, located, tracking.pullRequests, problems)
      const repositories = await readQueues(projects, located, problems)
      const next = { ...tracking, pullRequests: stillTracked({ ...tracking.pullRequests, ...found }, local) }
      await store.save(next)
      publish({ connected: true, repositories, tracking: next, refreshedAt: clock.now(), problems: [...problems.values()] })
    },
    state: () => current,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
}
