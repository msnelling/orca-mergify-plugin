import { hasEnded } from '../domain/fix-dispatch.ts'
import {
  awaitsDeparture,
  type DepartureEvent,
  diffQueue,
  hasStay,
  isMoving,
  nextStanding,
  phaseOf,
  type PullRequestState,
  pullRequestKey,
  type QueueEntry,
  type QueueReadiness,
  type QueueStanding,
  type QueueTransition,
  type RepositoryRef,
  repositoryKey
} from '../domain/queue.ts'
import type { TestVerdict } from '../domain/test-health.ts'
import { lookupPath } from './current-repository.ts'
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
  refuse,
  type Result,
  type TestHealth,
  type TrackedPullRequest,
  type TrackingState,
  type TrackingStore,
  type Workspaces
} from './ports.ts'
import { isEmptyState } from './test-backlog.ts'
import { pullRequestOf } from './workspace-pull-request.ts'

export type RepositoryStatus = 'ok' | 'no-queue' | 'inaccessible' | 'failing'
/** A repository, when it was last read and how that went (`refusal` is why it failed), and when to read it again. */
export type WatchedRepository = {
  ref: RepositoryRef
  status: RepositoryStatus
  readAt: number
  dueAt: number
  failures: number
  refusal: Refusal | null
  /** The whole queue of the default branch as last read. Null until it has been, and when there is none or it is out of reach. */
  queue: QueueReading | null
}
/** Without a `repository`, the problem is of none in particular. */
export type Problem = Refusal & { repository?: RepositoryRef }
/** While disconnected, `problems` says why, if there is a reason. */
export type WatchState = { connected: boolean; repositories: WatchedRepository[]; tracking: TrackingState; problems: Problem[] }
export type QueueWatch = {
  /**
   * Reads the credentials and the stored tracking: no network, no CLI. Tracking that cannot be read
   * shows as empty until a refresh loads it; a token that cannot be read counts as connected.
   */
  restore(): Promise<void>
  /**
   * Never overlaps itself. A plain refresh reads only the repositories that are due, and `repository`
   * unless it is backing off; a full one reads them all and forgets the lookups. After a failed run
   * the next one still reads the repositories named for it.
   */
  refresh(options?: { full?: boolean; repository?: RepositoryRef }): Promise<void>
  state(): WatchState
  /**
   * For when the user has connected or disconnected: nothing of the account before, nor why its token was
   * rejected, is held any longer. The refresh that has to follow tells subscribers.
   */
  accountChanged(connected: boolean): void
  /** Marks this repository's departures as seen. */
  markSeen(repository: RepositoryRef): Promise<void>
  /** Removes a row that left the queue, then refreshes, as its branch may still be checked out. Refused when nothing is tracked under the key. */
  dismiss(key: string): Promise<Result<void>>
  nextDelayMs(): number
  subscribe(listener: (state: WatchState) => void): () => void
}

type Rows = TrackingState['pullRequests']
/** By repository and code, the first refusal of each, so a failure shared by many lookups is reported once. */
type Problems = Map<string, Problem>
/** Null is a path that is not a GitHub repository; undefined, one whose lookup was refused. */
type RepositoriesByPath = Map<string, LocatedRepository | null | undefined>
/** By workspace id, the checked-out branch whose pull request could not be looked up. */
type UnansweredBranches = Map<string, string>
/** What the queues of a repository hold: the one on show, and by number the entries of all that were read. */
type RepositoryReading = { queue: QueueReading; entries: ReadonlyMap<number, QueueEntry> }
/** By repository key, what this refresh could read, each with the time it was asked. */
type Readings = Map<string, RepositoryReading & { repository: RepositoryRef; readAt: number }>
/** By pull request number, the latest departure of each. */
type Departures = Map<number, DepartureEvent>
/** What is answered when a pull request can no longer be asked about: no checkout of its repository is left. */
type FreshState = PullRequestState | 'out-of-reach' | null
type Resolution = {
  pullRequests: Rows
  /** By repository key, how far its departures have now been read. */
  departuresReadTo: TrackingState['lastSeenAt']
  /** By pull request key, what to tell once its new standing is saved. */
  notices: Map<string, Notice>
  /** By repository key, why its departures could not be read. */
  departureRefusals: Map<string, Refusal>
}
type RefreshResults = Resolution & { listedWorkspaces: ReadonlySet<string> }
/** By repository key. */
type Repositories = Map<string, WatchedRepository>

/** What callers ask of one run; `repositories` holds the keys of those to read though not yet due. */
type Demand = { full: boolean; repositories: ReadonlySet<string> }

/** How one run ended. A failed one saved nothing after the failure; `thrown` is set when it did not end by itself. */
type Outcome = { kind: 'completed' } | { kind: 'credential-rejected'; refusal: Refusal } | { kind: 'failed'; thrown: { error: unknown } | null }
/** The runs that have failed in a row, and the last of them. */
type Failure = { runs: number; at: number; refusal: Refusal }

/** How far back departures are asked for before any have been read. */
const FIRST_DEPARTURES_WINDOW_MS = 86_400_000
const MAX_POLL_DELAY_MS = 1_800_000
const MIN_SCHEDULE_DELAY_MS = 1_000
/** Each answer costs a run of `gh`, so what is on show may lag GitHub by this much. */
const SHOWN_FACTS_MAX_AGE_MS = 60_000

const DISCONNECTED: WatchState = { connected: false, repositories: [], tracking: EMPTY_TRACKING, problems: [] }

function record(refusal: Refusal, problems: Problems, repository?: RepositoryRef): void {
  const key = `${repository ? repositoryKey(repository) : ''}:${refusal.code}`
  if (!problems.has(key)) problems.set(key, repository ? { ...refusal, repository } : refusal)
}

/** Why no answer of the run can be trusted, whichever repository Mergify was asked about when the token failed. */
function tokenRefusalIn(problems: Problems): Result<never> | null {
  const codes = new Set([...problems.values()].map(({ code }) => code))
  const code = (['credential-rejected', 'secrets-unavailable'] as const).find((candidate) => codes.has(candidate))
  return code ? refuse(code) : null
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

type ReadAttempt = { ref: RepositoryRef; refusal: Refusal | null; queue: QueueReading | null }

function afterReading({ ref, refusal, queue }: ReadAttempt, previous: WatchedRepository | undefined, now: number): Omit<WatchedRepository, 'dueAt'> {
  const failures = refusal ? (previous?.failures ?? 0) + 1 : 0
  const watched = { ref, status: statusAfter(refusal), failures, readAt: now, refusal }
  return { ...watched, queue: isPolled(watched) ? queue : null }
}

/** From when it was last read, so that an interval that has changed since counts from then too. */
function scheduled(repository: Omit<WatchedRepository, 'dueAt'>, baseMs: number): WatchedRepository {
  const { readAt, failures, refusal } = repository
  return { ...repository, dueAt: readAt + pollDelayMs({ baseMs, failures, retryAfterMs: refusal?.retryAfterMs }) }
}

/** A repository acted on is read at once, unless it is backing off. */
function isDue(repository: WatchedRepository, named: boolean, now: number): boolean {
  return isPolled(repository) && (now >= repository.dueAt || (named && repository.status === 'ok'))
}

/** What one run has to do to answer both. */
function combined(first: Demand, second: Demand): Demand {
  return { full: first.full || second.full, repositories: new Set([...first.repositories, ...second.repositories]) }
}

/** The branches these are to merge into, as far as they are known. */
function basesOf(rows: readonly TrackedPullRequest[]): Set<string> {
  return new Set(rows.flatMap(({ base }) => (base === null ? [] : [base])))
}

/**
 * The branches whose queues are to be read: the default one, whose queue is on show, or null when it is not known,
 * then those that pull requests still open are to merge into.
 */
function branchesToRead(repository: string, located: RepositoriesByPath, rows: Rows): (string | null)[] {
  const own = [...located.values()].find((candidate) => candidate && repositoryKey(candidate.repository) === repository)
  const open = Object.values(rows).filter(({ ref, state, standing }) => repositoryKey(ref.repository) === repository && phaseOf(state, standing) !== null)
  return [...new Set([own?.defaultBranch || null, ...basesOf(open)])]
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
  const isListed = (workspaceId: string) => results.listedWorkspaces.has(workspaceId)
  return {
    tracking: {
      pullRequests,
      lastSeenAt: { ...latest.lastSeenAt, ...Object.fromEntries(departuresApplied) },
      dispatches: latest.dispatches
        .filter((dispatch) => !hasEnded(dispatch, { workspaceListed: isListed(dispatch.workspaceId) }))
        .map((dispatch) => ({ ...dispatch, workspaceSeen: dispatch.workspaceSeen || isListed(dispatch.workspaceId) }))
    },
    notices
  }
}

/** The limit is on how far failures draw it out, not on the interval that was chosen. */
export function pollDelayMs({ baseMs, failures, retryAfterMs = 0 }: { baseMs: number; failures: number; retryAfterMs?: number }): number {
  return Math.max(baseMs, Math.min(baseMs * 2 ** failures, MAX_POLL_DELAY_MS), retryAfterMs)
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
  /** The repository on show, if one is. */
  focused: () => RepositoryRef | null
  intervals: () => Promise<PollIntervals>
  credentialRejected: () => Promise<void>
}): QueueWatch {
  const { credentials, mergeQueue, testHealth, locator, workspaces, store, notifier, clock } = deps
  const listeners = new Set<(state: WatchState) => void>()
  let current = DISCONNECTED
  /** The repositories of the last completed refresh, and the token it asked with: they outlast a state without them, for when that token is back. */
  let watched: { token: string | null; repositories: Repositories } = { token: null, repositories: new Map() }
  /** As of the last refresh, since the schedule is asked for synchronously. Until one has read them, the shortest delay. */
  let intervals: PollIntervals = { activeMs: MIN_SCHEDULE_DELAY_MS, idleMs: MIN_SCHEDULE_DELAY_MS }
  /** Null from the start of a run until it fails. */
  let failure: Failure | null = null
  /** Why Mergify rejected the stored token. Until the account changes the plugin is disconnected, even if that token could not be deleted. */
  let rejection: Refusal | null = null
  let flight: Promise<void> | null = null
  /** What the callers who arrived during a run ask of the run that follows it. */
  let waiting: Demand | null = null
  /** By key, the repositories named for runs that have not completed since. */
  let owed: Demand['repositories'] = new Set()

  function publish(next: WatchState): void {
    current = next
    for (const listener of listeners) listener(next)
  }

  function publishDisconnected(): void {
    publish(rejection ? { ...DISCONNECTED, problems: [rejection] } : DISCONNECTED)
  }

  /** Asked once per path that `lookupPath` answers, so once per project. */
  async function locateRepositories(projects: LocalProject[], local: LocalWorkspace[], problems: Problems): Promise<RepositoriesByPath> {
    /** By path, the path whose lookup answers for it. */
    const askedAt = new Map(projects.map(({ path }) => [path, path]))
    for (const workspace of local) {
      if (!askedAt.has(workspace.path)) askedAt.set(workspace.path, lookupPath(workspace, projects))
    }
    const asked = await Promise.all([...new Set(askedAt.values())].map(async (path) => ({ path, lookup: await locator.repository(path) })))
    const answers: RepositoriesByPath = new Map()
    for (const { path, lookup } of asked) {
      if (!lookup.ok) record(lookup.refusal, problems)
      answers.set(path, lookup.ok ? lookup.value : undefined)
    }
    return new Map([...askedAt].map(([path, source]) => [path, answers.get(source)]))
  }

  /**
   * How old an answer about the workspace's pull request may be. Checks move on by themselves, so those of the open
   * pull requests on show are kept up to date; anything else is asked about again by a full refresh only.
   */
  function maxAgeOf(workspace: Pick<LocalWorkspace, 'id' | 'branch'>, repository: RepositoryRef, tracked: Rows): number | undefined {
    const shown = deps.focused()
    if (!shown || repositoryKey(shown) !== repositoryKey(repository)) return undefined
    const row = pullRequestOf(workspace, Object.values(tracked))
    return row?.state === 'open' || row?.state === 'draft' ? SHOWN_FACTS_MAX_AGE_MS : undefined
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
    const asked = await Promise.all(answerable.map(async (workspace) => ({ ...workspace, lookup: await locator.pullRequest(workspace.path, workspace.branch, { maxAgeMs: maxAgeOf(workspace, workspace.own.repository, tracked) }) })))
    // In list order, whichever answered first: of two workspaces on one pull request, the last has its row.
    for (const { id, projectId, branch, own, lookup } of asked) {
      if (!lookup.ok) {
        unanswered.set(id, branch)
        record(lookup.refusal, problems)
        continue
      }
      const pullRequest = lookup.value
      if (pullRequest === null) continue
      const { number, headBranch: _, ...told } = pullRequest
      const ref = { repository: own.repository, number }
      const key = pullRequestKey(ref)
      const { standing, readiness, failedTests }: Pick<TrackedPullRequest, 'standing' | 'readiness' | 'failedTests'> = tracked[key] ?? { standing: { kind: 'not-queued' }, readiness: null, failedTests: [] }
      found[key] = { ref, workspaceId: id, projectId, branch, ...told, standing, readiness, failedTests }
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
      Object.entries(rows).filter(([, { standing, workspaceId, branch }]) => hasStay(standing) || unanswered.get(workspaceId) === branch)
    )
  }

  /** The repositories checked out here, and those of rows still to leave the queue, whose fate only their queue can tell. */
  function coveredRepositories(located: RepositoriesByPath, rows: Rows): Map<string, RepositoryRef> {
    const checkedOut = [...located.values()].flatMap((own) => (own ? [own.repository] : []))
    const awaited = Object.values(rows).flatMap(({ ref, standing }) => (awaitsDeparture(standing) ? [ref.repository] : []))
    return new Map([...checkedOut, ...awaited].map((repository) => [repositoryKey(repository), repository]))
  }

  /** The queue of the first branch is the one on show. All or nothing: a pull request missing from a partial answer would pass for one that left. */
  async function readRepository(repository: RepositoryRef, branches: readonly (string | null)[]): Promise<Result<RepositoryReading>> {
    const queues: QueueReading[] = []
    for (const branch of branches) {
      const answer = await mergeQueue.read(repository, branch)
      if (!answer.ok) return answer
      queues.push(answer.value)
    }
    const places = queues.flatMap((queue) => queue.places)
    return ok({ queue: queues[0], entries: new Map(places.map(({ entry }) => [entry.number, entry])) })
  }

  /** Reads the repositories that are due. One left unread keeps its last refusal on show. */
  async function readQueues(covered: Map<string, RepositoryRef>, branchesOf: (repository: string) => readonly (string | null)[], previous: Repositories, named: ReadonlySet<string>, problems: Problems): Promise<{ readings: Readings; asked: Map<string, Refusal | null> }> {
    const readings: Readings = new Map()
    const asked = new Map<string, Refusal | null>()
    for (const [key, repository] of covered) {
      const last = previous.get(key)
      if (last && !isDue(last, named.has(key), clock.now())) {
        if (last.refusal) record(last.refusal, problems, repository)
        continue
      }
      const readAt = clock.now()
      const result = await readRepository(repository, branchesOf(key))
      if (!result.ok) {
        asked.set(key, result.refusal)
        record(result.refusal, problems, repository)
        continue
      }
      asked.set(key, null)
      readings.set(key, { ...result.value, repository, readAt })
    }
    return { readings, asked }
  }

  /**
   * What GitHub says of a pull request now, asked from its own workspace or else from any checkout of
   * its repository. Its last known state when the answer is about another
   * pull request; null when a lookup was refused, so that a later refresh can ask again.
   */
  async function freshState({ ref, workspaceId, branch, state }: TrackedPullRequest, local: LocalWorkspace[], located: RepositoriesByPath, problems: Problems): Promise<FreshState> {
    const own = local.filter(({ id }) => id === workspaceId).map(({ path }) => path)
    const checkout = [...own, ...located.keys()].find((path) => isCheckoutOf(located, path, repositoryKey(ref.repository)))
    // A path whose repository is unknown might have been the one to ask.
    if (checkout === undefined) return [...located.values()].includes(undefined) ? null : 'out-of-reach'
    const lookup = await locator.pullRequest(checkout, branch, { maxAgeMs: 0 })
    if (!lookup.ok) {
      record(lookup.refusal, problems)
      return null
    }
    return lookup.value?.number === ref.number ? lookup.value.state : state
  }

  /**
   * How the pull requests that are not in the queue stand with it: null for one that Mergify does not list as unqueued,
   * or that it could not be asked about. It costs a request for each branch they are to merge into, and none without any. A
   * refusal is no problem to report: the queue itself was read.
   */
  async function readUnqueued(repository: RepositoryRef, rows: readonly TrackedPullRequest[]): Promise<(row: TrackedPullRequest) => QueueReadiness | null> {
    const asks = rows.filter(({ state, standing }) => state === 'open' || standing.kind === 'requested')
    const lists = new Map<string, ReadonlyMap<number, QueueReadiness>>()
    for (const base of basesOf(asks)) {
      const answer = await mergeQueue.unqueued(repository, base)
      if (answer.ok) lists.set(base, answer.value)
    }
    return ({ ref, base }) => (base === null ? null : (lists.get(base)?.get(ref.number) ?? null))
  }

  /** A row whose fate cannot be learnt keeps its standing until a later refresh can. */
  async function resolveRow(row: TrackedPullRequest, entry: QueueEntry | null, departures: Departures | null, readiness: QueueReadiness | null, askGitHub: () => Promise<FreshState>): Promise<TrackedPullRequest> {
    const missing = entry === null && awaitsDeparture(row.standing)
    if (missing && departures === null) return row
    const departure = missing ? (departures?.get(row.ref.number) ?? null) : null
    const now = clock.now()
    let { state } = row
    // Gone from the queue, or long on its way there, with nothing to say why: the cached state may predate a merge or a close.
    if (missing && departure === null && (row.standing.kind === 'queued' || (readiness === null && !isMoving(row.standing, now)))) {
      const fresh = await askGitHub()
      if (fresh === null) return row
      // Nothing is left here that a request could be followed for, or its end be told by.
      if (fresh === 'out-of-reach' && row.standing.kind === 'requested') return { ...row, standing: { kind: 'not-queued' }, readiness: null }
      if (fresh !== 'out-of-reach') state = fresh
    }
    const standing = nextStanding(row.standing, { entry, departure, state, isUnqueued: readiness !== null, now })
    return { ...row, state, standing, readiness: standing.kind === 'not-queued' ? readiness : null }
  }

  async function lookUpFailedTests(repository: RepositoryRef, batchId: string | null): Promise<Result<TestVerdict[]>> {
    if (batchId === null) return ok([])
    const names = await testHealth.failedTests(repository, batchId)
    if (!names.ok) return names
    return names.value.length === 0 ? ok([]) : testHealth.verdicts(repository, names.value)
  }

  /** Looked up until Mergify answers; from then on only their verdicts are re-read, as those change. */
  async function failedTestsOf({ ref, standing, failedTests }: TrackedPullRequest, justLeft: boolean, problems: Problems): Promise<TestVerdict[] | null> {
    if (standing.kind !== 'left') return []
    const known = justLeft ? null : failedTests
    if (known === null) {
      const found = await lookUpFailedTests(ref.repository, standing.batchId)
      if (found.ok) return found.value
      const { code } = found.refusal
      if (!isEmptyState(code)) record(found.refusal, problems, ref.repository)
      // Only these can pass: any other refusal would be given again, and would withhold the check fix for good.
      return code === 'unavailable' || code === 'rate-limited' ? null : []
    }
    if (known.length === 0) return known
    const verdicts = await testHealth.verdicts(ref.repository, known.map((test) => test.name))
    return verdicts.ok ? verdicts.value : known
  }

  async function resolveStandings(rows: Rows, readings: Readings, local: LocalWorkspace[], located: RepositoriesByPath, lastSeenAt: TrackingState['lastSeenAt'], problems: Problems): Promise<Resolution> {
    const resolution: Resolution = { pullRequests: { ...rows }, departuresReadTo: {}, notices: new Map(), departureRefusals: new Map() }
    for (const [key, { repository, entries, readAt }] of readings) {
      const own = Object.entries(rows).filter(([, row]) => repositoryKey(row.ref.repository) === key)
      let departures: Departures | null = new Map()
      if (own.some(([, row]) => awaitsDeparture(row.standing) && !entries.has(row.ref.number))) {
        const result = await mergeQueue.departuresSince(repository, lastSeenAt[key] ?? readAt - FIRST_DEPARTURES_WINDOW_MS)
        if (result.ok) {
          departures = latestByNumber(result.value)
          // From the reading, not from now: a pull request it still listed may have left since.
          resolution.departuresReadTo[key] = readAt
        } else {
          departures = null
          resolution.departureRefusals.set(key, result.refusal)
          record(result.refusal, problems, repository)
        }
      }
      const readinessOf = await readUnqueued(repository, own.flatMap(([, row]) => (entries.has(row.ref.number) ? [] : [row])))
      const resolved: Rows = {}
      for (const [rowKey, row] of own) {
        resolved[rowKey] = await resolveRow(row, entries.get(row.ref.number) ?? null, departures, readinessOf(row), () => freshState(row, local, located, problems))
      }
      const transitions = new Map(diffQueue(standingsOf(Object.fromEntries(own)), standingsOf(resolved)).map((transition) => [transition.key, transition]))
      for (const [rowKey, row] of Object.entries(resolved)) {
        const transition = transitions.get(rowKey)
        resolution.pullRequests[rowKey] = { ...row, failedTests: await failedTestsOf(row, transition?.kind === 'left', problems) }
        if (transition) resolution.notices.set(rowKey, noticeFor(transition, row))
      }
    }
    return resolution
  }

  /** Applies a change to the stored rows, telling subscribers only when there is one; null removes the row. Answers what is now stored. */
  async function changeRows(change: (key: string, row: TrackedPullRequest) => TrackedPullRequest | null): Promise<{ changed: boolean; tracking: TrackingState }> {
    let changed = false
    const tracking = await store.update((latest) => {
      const pullRequests = Object.fromEntries(
        Object.entries(latest.pullRequests).flatMap(([key, row]) => {
          const next = change(key, row)
          changed ||= next !== row
          return next ? [[key, next]] : []
        })
      )
      return changed ? { ...latest, pullRequests } : latest
    })
    if (changed) publish({ ...current, tracking })
    return { changed, tracking }
  }

  /**
   * One pass over everything. Refused, with nothing saved, when Orca did not list what to watch, the
   * token could not be read, or Mergify rejected the token that is still the stored one.
   */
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
    const covered = coveredRepositories(located, rows)
    const held: Repositories = watched.token === token ? watched.repositories : new Map()
    // Whether each could be read, and how often it could not, is found out anew by a full refresh.
    const previous: Repositories = full ? new Map() : held
    const { readings, asked } = await readQueues(covered, (key) => branchesToRead(key, located, rows), previous, named, problems)
    const resolution = await resolveStandings(rows, readings, local, located, loaded.lastSeenAt, problems)
    const listedWorkspaces = new Set(local.map(({ id }) => id))
    // Another account's results. A reset that follows this check is queued behind the update below.
    const stored = await credentials.token()
    if (!stored.ok) return stored
    if (stored.value !== token) return ok(undefined)
    const tokenRefusal = tokenRefusalIn(problems)
    if (tokenRefusal) return tokenRefusal
    let notices: Notice[] = []
    const tracking = await store.update((latest) => {
      const applied = applyRefresh(loaded, latest, { ...resolution, listedWorkspaces })
      notices = applied.notices
      return applied.tracking
    })
    const now = clock.now()
    const busy = new Set(Object.values(tracking.pullRequests).flatMap((row) => (isMoving(row.standing, now) ? [repositoryKey(row.ref.repository)] : [])))
    const repositories: Repositories = new Map()
    for (const [key, ref] of covered) {
      const last = previous.get(key)
      const refusal = asked.get(key) ?? resolution.departureRefusals.get(key) ?? null
      const queue = readings.get(key)?.queue ?? held.get(key)?.queue ?? null
      const latest = last && !asked.has(key) ? last : afterReading({ ref, refusal, queue }, last, now)
      repositories.set(key, scheduled(latest, busy.has(key) ? intervals.activeMs : intervals.idleMs))
    }
    watched = { token, repositories }
    publish({ connected: true, repositories: [...repositories.values()], tracking, problems: [...problems.values()] })
    // Only after saving, so no later refresh can report the same departure again.
    for (const notice of notices) await notifier.notify(notice)
    return ok(undefined)
  }

  /**
   * Counts a failed run on top of the `previous` ones and shows its reason on the state already there,
   * unless that is now another account's. `used` is the token the run had, or why it had none.
   */
  async function recordFailure(refusal: Refusal, used: Result<string | null>, previous: Failure | null): Promise<void> {
    failure = { runs: (previous?.runs ?? 0) + 1, at: clock.now(), refusal }
    const stored = await credentials.token()
    // Only two tokens that were read can be compared; otherwise what is held is the last that is known of the account.
    const compared = used.ok && stored.ok
    if (compared && stored.value !== used.value) return
    const connected = compared ? stored.value !== null : current.connected
    // The reason of the previous failed run gives way; what the last completed one found still stands.
    const standing = current.problems.filter((problem) => problem !== previous?.refusal && problem.code !== refusal.code)
    publish({ ...current, connected, problems: [...standing, refusal] })
  }

  async function runWith(token: string | null, demand: Demand): Promise<Result<void>> {
    if (token !== null) return run(token, demand)
    publishDisconnected()
    return ok(undefined)
  }

  async function attempt(demand: Demand): Promise<Outcome> {
    const previous = failure
    // Before anything is published: subscribers who ask for the schedule must not see a failure this run makes good.
    failure = null
    const stored = rejection ? ok(null) : await credentials.token()
    try {
      intervals = await deps.intervals()
      const result = stored.ok ? await runWith(stored.value, demand) : stored
      if (result.ok) return { kind: 'completed' }
      if (result.refusal.code === 'credential-rejected') return { kind: 'credential-rejected', refusal: result.refusal }
      await recordFailure(result.refusal, stored, previous)
      return { kind: 'failed', thrown: null }
    } catch (error) {
      await recordFailure({ code: 'unknown', detail: null }, stored, previous)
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
      rejection = outcome.refusal
      publishDisconnected()
      // Together: a token connected while the notification is awaited must not be the one that is dropped.
      await Promise.all([deps.credentialRejected(), notifier.notify({ kind: 'disconnected', refusal: outcome.refusal })])
    }
    if (outcome.kind === 'failed' && outcome.thrown) throw outcome.thrown.error
  }

  function refresh(options?: { full?: boolean; repository?: RepositoryRef }): Promise<void> {
    const repository = options?.repository
    const demand: Demand = { full: options?.full ?? false, repositories: new Set(repository ? [repositoryKey(repository)] : []) }
    if (flight) {
      waiting = waiting ? combined(waiting, demand) : demand
      return flight
    }
    flight = fly(demand)
    return flight
  }

  return {
    restore: async () => {
      const stored = await credentials.token()
      if (stored.ok && stored.value === null) return
      // Not a failed run, but its reason gives way to the first run as that of one would.
      if (!stored.ok) failure = { runs: 0, at: clock.now(), refusal: stored.refusal }
      current = { ...current, connected: true, tracking: await store.load().catch(() => EMPTY_TRACKING), problems: stored.ok ? [] : [stored.refusal] }
    },
    refresh,
    state: () => current,
    accountChanged: (connected) => {
      rejection = null
      current = { ...DISCONNECTED, connected }
    },
    nextDelayMs: () => {
      // The whole run is what has to be repeated, whenever its repositories are due.
      if (failure) return Math.max(MIN_SCHEDULE_DELAY_MS, failure.at + pollDelayMs({ baseMs: intervals.activeMs, failures: failure.runs }) - clock.now())
      // A disconnected state has no repositories.
      const due = current.repositories.filter(isPolled).map(({ dueAt }) => dueAt)
      return Math.max(MIN_SCHEDULE_DELAY_MS, due.length === 0 ? intervals.idleMs : Math.min(...due) - clock.now())
    },
    markSeen: async (repository) => {
      const shown = repositoryKey(repository)
      await changeRows((_, row) => {
        const { ref, standing } = row
        return standing.kind === 'left' && !standing.seen && repositoryKey(ref.repository) === shown ? { ...row, standing: { ...standing, seen: true } } : row
      })
    },
    dismiss: async (dismissed) => {
      const { changed, tracking } = await changeRows((key, row) => (key === dismissed && row.standing.kind === 'left' ? null : row))
      if (!changed) return tracking.pullRequests[dismissed] ? ok(undefined) : refuse('no-pull-request')
      await refresh()
      return ok(undefined)
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
}
