import { hasEnded } from '../domain/fix-dispatch.ts'
import {
  type DepartureEvent,
  diffQueue,
  nextStanding,
  pullRequestKey,
  type QueueEntry,
  type QueueStanding,
  type QueueTransition,
  type RepositoryRef,
  repositoryKey
} from '../domain/queue.ts'
import type { TestVerdict } from '../domain/test-health.ts'
import {
  type Clock,
  type Credentials,
  EMPTY_TRACKING,
  type LocalProject,
  type LocalWorkspace,
  type LocatedRepository,
  type MergeQueue,
  type Notice,
  type Notifier,
  type PollIntervals,
  type PullRequestLocator,
  type QueueReading,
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
  markSeen(): Promise<void>
  dismiss(key: string): Promise<void>
  subscribe(listener: (state: WatchState) => void): () => void
}

type Rows = TrackingState['pullRequests']
/** The first refusal of each code, so a failure shared by many lookups is reported once. */
type Problems = Map<RefusalCode, Refusal>
/** Null is a path that is not a GitHub repository; a path whose lookup was refused is absent. */
type RepositoriesByPath = Map<string, LocatedRepository | null>
/** By workspace id, the checked-out branch whose pull request could not be looked up. */
type UnansweredBranches = Map<string, string>
/** By repository key, the queues this refresh could read, each with the time it was asked. */
type Readings = Map<string, QueueReading & { repository: RepositoryRef; readAt: number }>
/** By pull request number, the latest departure of each. */
type Departures = Map<number, DepartureEvent>
type Resolution = { pullRequests: Rows; lastSeenAt: TrackingState['lastSeenAt']; notices: Notice[] }

/** How far back departures are asked for before any have been read. */
const FIRST_DEPARTURES_WINDOW_MS = 86_400_000

const DISCONNECTED: WatchState = { connected: false, repositories: [], tracking: EMPTY_TRACKING, refreshedAt: null, problems: [] }

function valueFrom<T>(result: Result<T>, problems: Problems): T | null {
  if (result.ok) return result.value
  const { code } = result.refusal
  if (!problems.has(code)) problems.set(code, result.refusal)
  return null
}

function awaitsDeparture({ kind }: QueueStanding): boolean {
  return kind === 'queued' || kind === 'requested'
}

function latestByNumber(events: DepartureEvent[]): Departures {
  return new Map([...events].sort((a, b) => a.at - b.at).map((event) => [event.number, event]))
}

function standingsOf(rows: Rows): Record<string, QueueStanding> {
  return Object.fromEntries(Object.entries(rows).map(([key, row]) => [key, row.standing]))
}

function noticeFor(transition: QueueTransition, { ref, branch }: TrackedPullRequest): Notice {
  return transition.kind === 'merged' ? { kind: 'merged', pullRequest: ref, branch } : { kind: 'left', pullRequest: ref, branch, reason: transition.reason }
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
  const { credentials, mergeQueue, testHealth, locator, workspaces, store, notifier, clock } = deps
  const listeners = new Set<(state: WatchState) => void>()
  let current = DISCONNECTED

  function publish(next: WatchState): void {
    current = next
    for (const listener of listeners) listener(next)
  }

  async function locateRepositories(paths: Iterable<string>, problems: Problems): Promise<RepositoriesByPath> {
    const located: RepositoriesByPath = new Map()
    for (const path of new Set(paths)) {
      const lookup = await locator.repository(path)
      const repository = valueFrom(lookup, problems)
      if (lookup.ok) located.set(path, repository)
    }
    return located
  }

  /** A row already tracked keeps what has been learnt about its stay in the queue. */
  async function locatePullRequests(local: LocalWorkspace[], located: RepositoriesByPath, tracked: Rows, problems: Problems): Promise<{ found: Rows; unanswered: UnansweredBranches }> {
    const found: Rows = {}
    const unanswered: UnansweredBranches = new Map()
    for (const { id, projectId, path, branch } of local) {
      const own = located.get(path)
      if (branch === null || own === null) continue
      if (own === undefined) {
        unanswered.set(id, branch)
        continue
      }
      const lookup = await locator.pullRequest(path, branch)
      if (!lookup.ok) unanswered.set(id, branch)
      const pullRequest = valueFrom(lookup, problems)
      if (!pullRequest) continue
      const ref = { repository: own.repository, number: pullRequest.number }
      const key = pullRequestKey(ref)
      const { standing, failedTests }: Pick<TrackedPullRequest, 'standing' | 'failedTests'> = tracked[key] ?? { standing: { kind: 'not-queued' }, failedTests: [] }
      found[key] = { ref, workspaceId: id, projectId, branch, url: pullRequest.url, state: pullRequest.state, standing, failedTests }
    }
    return { found, unanswered }
  }

  /**
   * The rows that outlast a refresh which may not find them again: a departure stays on show whatever
   * became of its workspace, any other row only while the lookup for its branch could not answer.
   */
  function carriedOver(rows: Rows, unanswered: UnansweredBranches): Rows {
    return Object.fromEntries(Object.entries(rows).filter(([, row]) => row.standing.kind === 'left' || unanswered.get(row.workspaceId) === row.branch))
  }

  async function readQueues(projects: LocalProject[], located: RepositoriesByPath, problems: Problems): Promise<{ repositories: WatchedRepository[]; readings: Readings }> {
    const distinct = new Map([...located.values()].flatMap((repository) => (repository ? [[repositoryKey(repository.repository), repository] as const] : [])))
    const repositories: WatchedRepository[] = []
    const readings: Readings = new Map()
    for (const [key, { repository, defaultBranch }] of distinct) {
      const readAt = clock.now()
      const reading = valueFrom(await mergeQueue.read(repository), problems)
      if (reading) readings.set(key, { ...reading, repository, readAt })
      const projectIds = projects.filter((project) => {
        const own = located.get(project.path)
        return own != null && repositoryKey(own.repository) === key
      }).map((project) => project.id)
      repositories.push({ ref: repository, defaultBranch, projectIds, status: reading ? 'ok' : 'failing', dueAt: clock.now(), failures: 0 })
    }
    return { repositories, readings }
  }

  /** A row whose fate cannot be learnt keeps its standing until a later refresh can. */
  async function resolveRow(row: TrackedPullRequest, entry: QueueEntry | null, departures: Departures | null, path: string | undefined, problems: Problems): Promise<TrackedPullRequest> {
    const missing = entry === null && awaitsDeparture(row.standing)
    if (missing && departures === null) return row
    const departure = missing ? (departures?.get(row.ref.number) ?? null) : null
    let { state } = row
    // Gone from the queue with nothing to say why: the cached state may predate a merge or a close.
    if (missing && departure === null && row.standing.kind === 'queued') {
      const fresh = path === undefined ? null : valueFrom(await locator.pullRequest(path, row.branch, { fresh: true }), problems)
      if (!fresh) return row
      state = fresh.state
    }
    return { ...row, state, standing: nextStanding(row.standing, { entry, departure, state, now: clock.now() }) }
  }

  async function failedTestNames(repository: RepositoryRef, standing: QueueStanding): Promise<string[]> {
    if (standing.kind !== 'left' || standing.batchId === null) return []
    const names = await testHealth.failedTests(repository, standing.batchId)
    return names.ok ? names.value : []
  }

  /** Names are looked up once, on departure; their verdicts on every refresh, as they change. */
  async function failedTestsOf(row: TrackedPullRequest, justLeft: boolean): Promise<TestVerdict[]> {
    if (row.standing.kind !== 'left') return []
    const lastKnown = justLeft ? [] : row.failedTests
    const names = justLeft ? await failedTestNames(row.ref.repository, row.standing) : lastKnown.map((test) => test.name)
    if (names.length === 0) return lastKnown
    const verdicts = await testHealth.verdicts(row.ref.repository, names)
    return verdicts.ok ? verdicts.value : lastKnown
  }

  async function resolveStandings(rows: Rows, readings: Readings, local: LocalWorkspace[], lastSeenAt: TrackingState['lastSeenAt'], problems: Problems): Promise<Resolution> {
    const resolution: Resolution = { pullRequests: { ...rows }, lastSeenAt: { ...lastSeenAt }, notices: [] }
    const paths = new Map(local.map(({ id, path }) => [id, path]))
    for (const [key, { repository, entries, readAt }] of readings) {
      const own = Object.entries(rows).filter(([, row]) => repositoryKey(row.ref.repository) === key)
      const queued = new Map(entries.map((entry) => [entry.number, entry]))
      let departures: Departures | null = new Map()
      if (own.some(([, row]) => awaitsDeparture(row.standing) && !queued.has(row.ref.number))) {
        const events = valueFrom(await mergeQueue.departuresSince(repository, lastSeenAt[key] ?? readAt - FIRST_DEPARTURES_WINDOW_MS), problems)
        departures = events && latestByNumber(events)
        // From the reading, not from now: a pull request it still listed may have left since.
        if (events) resolution.lastSeenAt[key] = readAt
      }
      const resolved: Rows = {}
      for (const [rowKey, row] of own) {
        resolved[rowKey] = await resolveRow(row, queued.get(row.ref.number) ?? null, departures, paths.get(row.workspaceId), problems)
      }
      const transitions = new Map(diffQueue(standingsOf(Object.fromEntries(own)), standingsOf(resolved)).map((transition) => [transition.key, transition]))
      for (const [rowKey, row] of Object.entries(resolved)) {
        const transition = transitions.get(rowKey)
        resolution.pullRequests[rowKey] = { ...row, failedTests: await failedTestsOf(row, transition?.kind === 'left') }
        if (transition) resolution.notices.push(noticeFor(transition, row))
      }
    }
    return resolution
  }

  /** Applies a change to the stored rows, saving and telling subscribers only when there is one. */
  async function changeRows(change: (key: string, row: TrackedPullRequest) => TrackedPullRequest): Promise<void> {
    const tracking = await store.load()
    let changed = false
    const pullRequests = Object.fromEntries(
      Object.entries(tracking.pullRequests).map(([key, row]) => {
        const next = change(key, row)
        changed ||= next !== row
        return [key, next]
      })
    )
    if (!changed) return
    const next = { ...tracking, pullRequests }
    await store.save(next)
    publish({ ...current, tracking: next })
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
      const { found, unanswered } = await locatePullRequests(local, located, tracking.pullRequests, problems)
      const { repositories, readings } = await readQueues(projects, located, problems)
      const rows = { ...carriedOver(tracking.pullRequests, unanswered), ...found }
      const { pullRequests, lastSeenAt, notices } = await resolveStandings(rows, readings, local, tracking.lastSeenAt, problems)
      const open = new Set(local.map(({ id }) => id))
      const dispatches = tracking.dispatches.filter((dispatch) => !hasEnded(dispatch, { workspaceExists: open.has(dispatch.workspaceId), health: null }))
      const next = { pullRequests, lastSeenAt, dispatches }
      await store.save(next)
      publish({ connected: true, repositories, tracking: next, refreshedAt: clock.now(), problems: [...problems.values()] })
      // Only after saving, so no later refresh can report the same departure again.
      for (const notice of notices) await notifier.notify(notice)
    },
    state: () => current,
    markSeen: () => changeRows((_, row) => (row.standing.kind === 'left' && !row.standing.seen ? { ...row, standing: { ...row.standing, seen: true } } : row)),
    dismiss: (dismissed) =>
      changeRows((key, row) => (key === dismissed && row.standing.kind === 'left' ? { ...row, standing: { kind: 'not-queued' }, failedTests: [] } : row)),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
}
