import { type FixDispatch, hasEnded } from '../domain/fix-dispatch.ts'
import {
  type DepartureEvent,
  diffQueue,
  nextStanding,
  type PullRequestState,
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
  ok,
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
  /** Reads the credentials and the stored tracking: no network, no CLI. Tracking that cannot be read shows as empty until a refresh loads it. */
  restore(): Promise<void>
  /**
   * Never overlaps itself. A plain refresh reads only the repositories that are due, and `repository`
   * unless it is backing off; a full one reads them all and forgets the lookups. After a failed run
   * the next one still reads the repositories named for it.
   */
  refresh(options?: { full?: boolean; repository?: RepositoryRef }): Promise<void>
  state(): WatchState
  markSeen(): Promise<void>
  dismiss(key: string): Promise<void>
  nextDelayMs(): number
  subscribe(listener: (state: WatchState) => void): () => void
}

type Rows = TrackingState['pullRequests']
/** The first refusal of each code, so a failure shared by many lookups is reported once. */
type Problems = Map<RefusalCode, Refusal>
/** Null is a path that is not a GitHub repository; undefined, one whose lookup was refused. */
type RepositoriesByPath = Map<string, LocatedRepository | null | undefined>
/** By workspace id, the checked-out branch whose pull request could not be looked up. */
type UnansweredBranches = Map<string, string>
/** By repository key, the queues this refresh could read, each with the time it was asked. */
type Readings = Map<string, QueueReading & { repository: RepositoryRef; readAt: number }>
/** By pull request number, the latest departure of each. */
type Departures = Map<number, DepartureEvent>
type Resolution = {
  pullRequests: Rows
  /** By repository key, how far its departures have now been read. */
  departuresReadTo: TrackingState['lastSeenAt']
  /** By pull request key, what to tell once its new standing is saved. */
  notices: Map<string, Notice>
  /** By repository key, why its departures could not be read. */
  departureRefusals: Map<string, Refusal>
}
type RefreshResults = Resolution & { endedDispatches: FixDispatch[] }
/** How reading a repository last went, and when to read it again. */
type Poll = Pick<WatchedRepository, 'status' | 'failures' | 'dueAt'> & { refusal: Refusal | null }
type Polls = Map<string, Poll>
/** A repository as one refresh found it, before it is known how its read went. */
type Covered = Pick<WatchedRepository, 'ref' | 'defaultBranch' | 'projectIds'>

/** What callers ask of one run; `repositories` holds the keys of those to read though not yet due. */
type Demand = { full: boolean; repositories: ReadonlySet<string> }

/** How one run ended. A failed one saved nothing after the failure; `thrown` is set when it did not end by itself. */
type Outcome = { kind: 'completed' } | { kind: 'credential-rejected' } | { kind: 'failed'; thrown: { error: unknown } | null }
/** The runs that have failed in a row, and the last of them. */
type Failure = { runs: number; at: number; refusal: Refusal }

/** How far back departures are asked for before any have been read. */
const FIRST_DEPARTURES_WINDOW_MS = 86_400_000
const MAX_POLL_DELAY_MS = 1_800_000
const MIN_SCHEDULE_DELAY_MS = 1_000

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

/** Whether the path is known to hold the repository with this key. */
function isCheckoutOf(located: RepositoriesByPath, path: string, key: string): boolean {
  const own = located.get(path)
  return own != null && repositoryKey(own.repository) === key
}

/** A repository without a queue, or out of the token's reach, stays so until a full refresh asks again. */
function isPolled({ status }: Pick<WatchedRepository, 'status'>): boolean {
  return status === 'ok' || status === 'failing'
}

function statusAfter(refusal: Refusal | null): RepositoryStatus {
  if (refusal === null) return 'ok'
  if (refusal.code === 'no-merge-queue') return 'no-queue'
  return refusal.code === 'repository-inaccessible' ? 'inaccessible' : 'failing'
}

function pollAfter(refusal: Refusal | null, previous: Poll | undefined, baseMs: number, now: number): Poll {
  const failures = refusal ? (previous?.failures ?? 0) + 1 : 0
  return { status: statusAfter(refusal), failures, dueAt: now + pollDelayMs({ baseMs, failures, retryAfterMs: refusal?.retryAfterMs }), refusal }
}

/** A repository acted on is read at once, unless it is backing off. */
function isDue(poll: Poll, named: boolean, now: number): boolean {
  return isPolled(poll) && (now >= poll.dueAt || (named && poll.status === 'ok'))
}

/** What one run has to do to answer both. */
function combined(first: Demand, second: Demand): Demand {
  return { full: first.full || second.full, repositories: new Set([...first.repositories, ...second.repositories]) }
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

/** Compares by value, as the store hands out copies; an absent standing equals only another absent one. */
function sameStanding(a: QueueStanding | undefined, b: QueueStanding | undefined): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/**
 * Applies what a refresh learnt to the latest state. A row whose standing is no longer the one the
 * refresh loaded was changed meanwhile, and that change wins: the refresh judged a standing that is gone.
 */
function applyRefresh(loaded: TrackingState, latest: TrackingState, results: RefreshResults): { tracking: TrackingState; notices: Notice[] } {
  const pullRequests: Rows = {}
  const notices: Notice[] = []
  const changedMeanwhile = new Set<string>()
  for (const [key, { ref }] of Object.entries({ ...latest.pullRequests, ...results.pullRequests })) {
    const stored = latest.pullRequests[key]
    const refreshed = results.pullRequests[key]
    if (sameStanding(stored?.standing, loaded.pullRequests[key]?.standing)) {
      const notice = results.notices.get(key)
      if (refreshed) pullRequests[key] = refreshed
      if (notice) notices.push(notice)
    } else {
      changedMeanwhile.add(repositoryKey(ref.repository))
      if (stored) pullRequests[key] = { ...stored, ...refreshed, standing: stored.standing, failedTests: stored.failedTests }
    }
  }
  // A departure that was not applied has to be read again, so its repository's last-seen time stays put.
  const departuresApplied = Object.entries(results.departuresReadTo).filter(([repository]) => !changedMeanwhile.has(repository))
  // By workspace, not by key: the same target may have been dispatched again since.
  const ended = new Set(results.endedDispatches.map(({ workspaceId }) => workspaceId))
  return {
    tracking: {
      pullRequests,
      lastSeenAt: { ...latest.lastSeenAt, ...Object.fromEntries(departuresApplied) },
      dispatches: latest.dispatches.filter(({ workspaceId }) => !ended.has(workspaceId))
    },
    notices
  }
}

export function pollDelayMs({ baseMs, failures, retryAfterMs = 0 }: { baseMs: number; failures: number; retryAfterMs?: number }): number {
  return Math.max(Math.min(baseMs * 2 ** failures, MAX_POLL_DELAY_MS), retryAfterMs)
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
  /** What the last published refresh learnt about each repository, and the token it asked with. */
  let polled: { token: string | null; polls: Polls } = { token: null, polls: new Map() }
  /** As of the last refresh, since the schedule is asked for synchronously. Until one has read them, the shortest delay. */
  let intervals: PollIntervals = { activeMs: MIN_SCHEDULE_DELAY_MS, idleMs: MIN_SCHEDULE_DELAY_MS }
  /** Null once a run completes. */
  let failure: Failure | null = null
  let flight: Promise<void> | null = null
  /** What the callers who arrived during a run ask of the run that follows it. */
  let waiting: Demand | null = null
  /** By key, the repositories named for runs that have not completed since. */
  let owed: Demand['repositories'] = new Set()

  function publish(next: WatchState): void {
    current = next
    for (const listener of listeners) listener(next)
  }

  /** What a completed run found. No failure stands any more, which subscribers who ask for the schedule must already see. */
  function publishCompleted(next: WatchState): void {
    failure = null
    publish(next)
  }

  /** Asked once per project: its workspaces are checkouts of the same repository. A workspace that no listed project holds is asked about by itself. */
  async function locateRepositories(projects: LocalProject[], local: LocalWorkspace[], problems: Problems): Promise<RepositoriesByPath> {
    const projectPaths = new Map(projects.map(({ id, path }) => [id, path]))
    /** By path, the path whose lookup answers for it. */
    const askedAt = new Map(projects.map(({ path }) => [path, path]))
    for (const { path, projectId } of local) {
      const projectPath = projectId === null ? undefined : projectPaths.get(projectId)
      if (!askedAt.has(path)) askedAt.set(path, projectPath ?? path)
    }
    const asked = await Promise.all([...new Set(askedAt.values())].map(async (path) => ({ path, lookup: await locator.repository(path) })))
    const answers: RepositoriesByPath = new Map()
    for (const { path, lookup } of asked) {
      const repository = valueFrom(lookup, problems)
      answers.set(path, lookup.ok ? repository : undefined)
    }
    return new Map([...askedAt].map(([path, source]) => [path, answers.get(source)]))
  }

  /** A row already tracked keeps what has been learnt about its stay in the queue. */
  async function locatePullRequests(local: LocalWorkspace[], located: RepositoriesByPath, tracked: Rows, problems: Problems): Promise<{ found: Rows; unanswered: UnansweredBranches }> {
    const found: Rows = {}
    const unanswered: UnansweredBranches = new Map()
    const answerable = local.flatMap(({ id, projectId, path, branch }) => {
      const own = located.get(path)
      if (branch === null || own === null) return []
      if (own === undefined) {
        unanswered.set(id, branch)
        return []
      }
      return [{ id, projectId, path, branch, own }]
    })
    const asked = await Promise.all(answerable.map(async (workspace) => ({ ...workspace, lookup: await locator.pullRequest(workspace.path, workspace.branch) })))
    // In list order, whichever answered first: of two workspaces on one pull request, the last has its row.
    for (const { id, projectId, branch, own, lookup } of asked) {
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
   * The rows that outlast a refresh which may not find them again: a stay in the queue is followed to
   * its end, and a departure stays on show, whatever became of the workspace; any other row lasts only
   * while the lookup for its branch could not answer.
   */
  function carriedOver(rows: Rows, unanswered: UnansweredBranches): Rows {
    return Object.fromEntries(
      Object.entries(rows).filter(([, { standing, workspaceId, branch }]) => awaitsDeparture(standing) || standing.kind === 'left' || unanswered.get(workspaceId) === branch)
    )
  }

  /** The repositories checked out here, and those of rows still to leave the queue, whose fate only their queue can tell. */
  function coveredRepositories(projects: LocalProject[], located: RepositoriesByPath, rows: Rows): Map<string, Covered> {
    const awaited: LocatedRepository[] = Object.values(rows).flatMap(({ ref, standing }) => (awaitsDeparture(standing) ? [{ repository: ref.repository, defaultBranch: '' }] : []))
    const checkedOut = [...located.values()].flatMap((repository) => repository ?? [])
    const distinct = new Map<string, LocatedRepository>()
    // Checkouts first, as they also know the default branch.
    for (const candidate of [...checkedOut, ...awaited]) {
      const key = repositoryKey(candidate.repository)
      if (!distinct.has(key)) distinct.set(key, candidate)
    }
    return new Map(
      [...distinct].map(([key, { repository, defaultBranch }]) => {
        const projectIds = projects.filter(({ path }) => isCheckoutOf(located, path, key)).map(({ id }) => id)
        return [key, { ref: repository, defaultBranch, projectIds }]
      })
    )
  }

  /** Reads the queues that are due. A queue left unread keeps its last refusal on show. */
  async function readQueues(covered: Map<string, Covered>, previous: Polls, named: ReadonlySet<string>, problems: Problems): Promise<{ readings: Readings; asked: Map<string, Refusal | null> }> {
    const readings: Readings = new Map()
    const asked = new Map<string, Refusal | null>()
    for (const [key, { ref }] of covered) {
      const last = previous.get(key)
      if (last && !isDue(last, named.has(key), clock.now())) {
        if (last.refusal) valueFrom({ ok: false, refusal: last.refusal }, problems)
        continue
      }
      const readAt = clock.now()
      const result = await mergeQueue.read(ref)
      const reading = valueFrom(result, problems)
      if (reading) readings.set(key, { ...reading, repository: ref, readAt })
      asked.set(key, result.ok ? null : result.refusal)
    }
    return { readings, asked }
  }

  /**
   * What GitHub says of a pull request now, asked from its own workspace or else from any checkout of
   * its repository. Its last known state when there is nowhere to ask or the answer is about another
   * pull request; null when a lookup was refused, so that a later refresh can ask again.
   */
  async function freshState({ ref, workspaceId, branch, state }: TrackedPullRequest, local: LocalWorkspace[], located: RepositoriesByPath, problems: Problems): Promise<PullRequestState | null> {
    const own = local.filter(({ id }) => id === workspaceId).map(({ path }) => path)
    const checkout = [...own, ...located.keys()].find((path) => isCheckoutOf(located, path, repositoryKey(ref.repository)))
    // A path whose repository is unknown might have been the one to ask.
    if (checkout === undefined) return [...located.values()].includes(undefined) ? null : state
    const lookup = await locator.pullRequest(checkout, branch, { fresh: true })
    const found = valueFrom(lookup, problems)
    if (!lookup.ok) return null
    return found?.number === ref.number ? found.state : state
  }

  /** A row whose fate cannot be learnt keeps its standing until a later refresh can. */
  async function resolveRow(row: TrackedPullRequest, entry: QueueEntry | null, departures: Departures | null, askGitHub: () => Promise<PullRequestState | null>): Promise<TrackedPullRequest> {
    const missing = entry === null && awaitsDeparture(row.standing)
    if (missing && departures === null) return row
    const departure = missing ? (departures?.get(row.ref.number) ?? null) : null
    let { state } = row
    // Gone from the queue with nothing to say why: the cached state may predate a merge or a close.
    if (missing && departure === null && row.standing.kind === 'queued') {
      const fresh = await askGitHub()
      if (fresh === null) return row
      state = fresh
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

  async function resolveStandings(rows: Rows, readings: Readings, local: LocalWorkspace[], located: RepositoriesByPath, lastSeenAt: TrackingState['lastSeenAt'], problems: Problems): Promise<Resolution> {
    const resolution: Resolution = { pullRequests: { ...rows }, departuresReadTo: {}, notices: new Map(), departureRefusals: new Map() }
    for (const [key, { repository, entries, readAt }] of readings) {
      const own = Object.entries(rows).filter(([, row]) => repositoryKey(row.ref.repository) === key)
      const queued = new Map(entries.map((entry) => [entry.number, entry]))
      let departures: Departures | null = new Map()
      if (own.some(([, row]) => awaitsDeparture(row.standing) && !queued.has(row.ref.number))) {
        const result = await mergeQueue.departuresSince(repository, lastSeenAt[key] ?? readAt - FIRST_DEPARTURES_WINDOW_MS)
        if (!result.ok) resolution.departureRefusals.set(key, result.refusal)
        const events = valueFrom(result, problems)
        departures = events && latestByNumber(events)
        // From the reading, not from now: a pull request it still listed may have left since.
        if (events) resolution.departuresReadTo[key] = readAt
      }
      const resolved: Rows = {}
      for (const [rowKey, row] of own) {
        resolved[rowKey] = await resolveRow(row, queued.get(row.ref.number) ?? null, departures, () => freshState(row, local, located, problems))
      }
      const transitions = new Map(diffQueue(standingsOf(Object.fromEntries(own)), standingsOf(resolved)).map((transition) => [transition.key, transition]))
      for (const [rowKey, row] of Object.entries(resolved)) {
        const transition = transitions.get(rowKey)
        resolution.pullRequests[rowKey] = { ...row, failedTests: await failedTestsOf(row, transition?.kind === 'left') }
        if (transition) resolution.notices.set(rowKey, noticeFor(transition, row))
      }
    }
    return resolution
  }

  /** Applies a change to the stored rows, telling subscribers only when there is one. */
  async function changeRows(change: (key: string, row: TrackedPullRequest) => TrackedPullRequest): Promise<void> {
    let changed = false
    const tracking = await store.update((latest) => {
      const pullRequests = Object.fromEntries(
        Object.entries(latest.pullRequests).map(([key, row]) => {
          const next = change(key, row)
          changed ||= next !== row
          return [key, next]
        })
      )
      return changed ? { ...latest, pullRequests } : latest
    })
    if (changed) publish({ ...current, tracking })
  }

  /** One pass over everything. Refused, with nothing saved, when Orca did not list what to watch or Mergify rejected the token that is still the stored one. */
  async function run(token: string, { full, repositories: named }: Demand): Promise<Result<void>> {
    const loaded = await store.load()
    if (full) locator.forget()
    const listed = await workspaces.local()
    if (!listed.ok) return listed
    const listedProjects = await workspaces.projects()
    if (!listedProjects.ok) return listedProjects
    const local = listed.value
    const projects = listedProjects.value
    const problems: Problems = new Map()
    const located = await locateRepositories(projects, local, problems)
    const { found, unanswered } = await locatePullRequests(local, located, loaded.pullRequests, problems)
    const rows = { ...carriedOver(loaded.pullRequests, unanswered), ...found }
    const covered = coveredRepositories(projects, located, rows)
    const previous: Polls = full || polled.token !== token ? new Map() : polled.polls
    const { readings, asked } = await readQueues(covered, previous, named, problems)
    const resolution = await resolveStandings(rows, readings, local, located, loaded.lastSeenAt, problems)
    const open = new Set(local.map(({ id }) => id))
    const endedDispatches = loaded.dispatches.filter((dispatch) => hasEnded(dispatch, { workspaceExists: open.has(dispatch.workspaceId), health: null }))
    // Another account's results. A reset that follows this check is queued behind the update below.
    if ((await credentials.token()) !== token) return ok(undefined)
    const rejection = problems.get('credential-rejected')
    if (rejection) return { ok: false, refusal: rejection }
    let notices: Notice[] = []
    const tracking = await store.update((latest) => {
      const applied = applyRefresh(loaded, latest, { ...resolution, endedDispatches })
      notices = applied.notices
      return applied.tracking
    })
    const now = clock.now()
    const busy = new Set(Object.values(tracking.pullRequests).flatMap((row) => (awaitsDeparture(row.standing) ? [repositoryKey(row.ref.repository)] : [])))
    const polls: Polls = new Map()
    const repositories = [...covered].map(([key, repository]): WatchedRepository => {
      const last = previous.get(key)
      const refusal = asked.get(key) ?? resolution.departureRefusals.get(key) ?? null
      const poll = !asked.has(key) && last ? last : pollAfter(refusal, last, busy.has(key) ? intervals.activeMs : intervals.idleMs, now)
      polls.set(key, poll)
      return { ...repository, status: poll.status, failures: poll.failures, dueAt: poll.dueAt }
    })
    polled = { token, polls }
    publishCompleted({ connected: true, repositories, tracking, refreshedAt: now, problems: [...problems.values()] })
    // Only after saving, so no later refresh can report the same departure again.
    for (const notice of notices) await notifier.notify(notice)
    return ok(undefined)
  }

  /** Counts a failed run on top of the `previous` ones and shows its reason on the state already there, unless that is now another account's. */
  async function recordFailure(refusal: Refusal, token: string | null, previous: Failure | null): Promise<void> {
    failure = { runs: (previous?.runs ?? 0) + 1, at: clock.now(), refusal }
    if ((await credentials.token()) !== token) return
    // The reason of the previous failed run gives way; what the last completed one found still stands.
    const standing = current.problems.filter((problem) => problem !== previous?.refusal && problem.code !== refusal.code)
    publish({ ...current, connected: token !== null, problems: [...standing, refusal] })
  }

  async function attempt(demand: Demand): Promise<Outcome> {
    const previous = failure
    let token: string | null = null
    try {
      token = await credentials.token()
      intervals = await deps.intervals()
      if (token === null) publishCompleted(DISCONNECTED)
      const result = token === null ? ok(undefined) : await run(token, demand)
      if (!result.ok && result.refusal.code !== 'credential-rejected') {
        await recordFailure(result.refusal, token, previous)
        return { kind: 'failed', thrown: null }
      }
      failure = null
      return { kind: result.ok ? 'completed' : 'credential-rejected' }
    } catch (error) {
      await recordFailure({ code: 'unknown', detail: null }, token, previous)
      return { kind: 'failed', thrown: { error } }
    }
  }

  /**
   * Runs, then once more for whoever asked meanwhile, even when the first run failed; how the last one
   * went is the answer to all. The flight is over before a rejection is reported, as handling it refreshes.
   */
  async function fly(first: Demand): Promise<void> {
    let outcome: Outcome
    try {
      let next: Demand | null = first
      do {
        const asked: Demand = combined({ full: false, repositories: owed }, next)
        outcome = await attempt(asked)
        const failed = outcome.kind === 'failed'
        owed = failed ? asked.repositories : new Set()
        // The next run also answers whoever asked for the failed one, so it is no less full.
        next = waiting && { ...waiting, full: waiting.full || (failed && asked.full) }
        waiting = null
      } while (next && outcome.kind !== 'credential-rejected')
    } finally {
      flight = null
      waiting = null
    }
    if (outcome.kind === 'credential-rejected') {
      publish(DISCONNECTED)
      await deps.credentialRejected()
    }
    if (outcome.kind === 'failed' && outcome.thrown) throw outcome.thrown.error
  }

  return {
    restore: async () => {
      if ((await credentials.token()) === null) return
      current = { ...current, connected: true, tracking: await store.load().catch(() => EMPTY_TRACKING) }
    },
    refresh: (options) => {
      const repository = options?.repository
      const demand: Demand = { full: options?.full ?? false, repositories: new Set(repository ? [repositoryKey(repository)] : []) }
      if (flight) {
        waiting = waiting ? combined(waiting, demand) : demand
        return flight
      }
      flight = fly(demand)
      return flight
    },
    state: () => current,
    nextDelayMs: () => {
      // The whole run is what has to be repeated, whenever its repositories are due.
      if (failure) return Math.max(MIN_SCHEDULE_DELAY_MS, failure.at + pollDelayMs({ baseMs: intervals.activeMs, failures: failure.runs }) - clock.now())
      // A disconnected state has no repositories.
      const due = current.repositories.filter(isPolled).map(({ dueAt }) => dueAt)
      return Math.max(MIN_SCHEDULE_DELAY_MS, due.length === 0 ? intervals.idleMs : Math.min(...due) - clock.now())
    },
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
