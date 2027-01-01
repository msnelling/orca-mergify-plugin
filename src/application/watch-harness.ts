import { type BranchPullRequest, type FixDispatch, type FixTarget, fixTargetKey } from '../domain/fix-dispatch.ts'
import type { DepartureEvent, PullRequestState, QueueEntry, QueueMerge, QueueStanding, RepositoryRef } from '../domain/queue.ts'
import type { TestVerdict } from '../domain/test-health.ts'
import { createPullRequestDiscovery } from './discover-pull-requests.ts'
import { createFixLookout } from './follow-fixes.ts'
import { fakeClock, fakeCredentials, fakeLocator, fakeMergeQueue, fakeNotifier, fakeStore, fakeTestHealth, fakeWorkspaces } from './fakes.ts'
import { EMPTY_TRACKING, type LocalProject, type LocalWorkspace, type LocatedPullRequest, ok, type PollIntervals, type QueueReading, type RefusalCode, type Result, refuse, type TrackedPullRequest, type TrackingState } from './ports.ts'
import { createQueueWatch } from './watch-queue.ts'

export const repo = { owner: 'acme', name: 'api' }
export const webRepo = { owner: 'acme', name: 'web' }
export const ref409 = { repository: repo, number: 409 }
export const ref412 = { repository: repo, number: 412 }
export const ref418 = { repository: repo, number: 418 }
export const project: LocalProject = { id: 'p-api', path: '/work/api' }
export const webProject: LocalProject = { id: 'p-web', path: '/work/web' }

function workspace(number: number, path: string, branch: string): LocalWorkspace {
  return { id: `identity:ws-${number}`, projectId: project.id, path, branch }
}

export const ws412 = workspace(412, '/work/api-cache', 'fix/cache-eviction')
export const ws418 = workspace(418, '/work/api-deps', 'chore/bump-deps')
/** The workspace of the stored #409 rows, whose pull request lookup answers. */
export const ws409 = workspace(409, '/work/api-timeout', 'fix/login-timeout')
/** Its path is not a GitHub repository, and no project holds it. */
export const wsNotGitHub: LocalWorkspace = { ...workspace(1, '/work/notes', 'main'), projectId: null }
/** `gh` is not logged in for its pull request lookup. */
export const wsGhFails = workspace(409, '/work/api-login', 'fix/login-timeout')

export function openPullRequest(number: number, branch: string): LocatedPullRequest {
  return { number, state: 'open', headBranch: branch, url: `https://github.com/acme/api/pull/${number}`, title: `Change ${number}`, updatedAt: 1_699_999_000_000, checks: { passed: 3, failed: 0, running: 1 }, base: 'main' }
}

function row(number: number, branch: string, standing: QueueStanding): TrackedPullRequest {
  const { headBranch, number: _, ...told } = openPullRequest(number, branch)
  return { ref: { repository: repo, number }, workspaceId: `identity:ws-${number}`, projectId: project.id, branch: headBranch, ...told, standing, readiness: null, failedTests: [] }
}

function tracking(...rows: TrackedPullRequest[]): TrackingState {
  return { ...EMPTY_TRACKING, pullRequests: Object.fromEntries(rows.map((r) => [`acme/api#${r.ref.number}`, r])) }
}

function left(number: number, branch: string, check: string): TrackedPullRequest {
  return row(number, branch, { kind: 'left', at: 1_699_999_000_000, checksFailed: true, reason: 'checks failed', batchId: null, failedChecks: [check], seen: false })
}

export const entry412: QueueEntry = { number: 412, position: 1, checks: { passed: 45, total: 67 }, estimatedMergeAt: 2000 }
export const merge405: QueueMerge = { number: 405, title: 'Change 405', url: 'https://github.com/acme/api/pull/405', author: 'octo-dev', at: 1_699_999_000_000 }

/** A reading of a queue that holds these, each waiting by itself. */
export function readingOf(...entries: QueueEntry[]): QueueReading {
  const places = entries.map((entry) => ({ entry, title: `Change ${entry.number}`, url: `https://github.com/acme/api/pull/${entry.number}`, author: 'octo-dev' }))
  return { places, batches: [], forming: [], pause: null }
}

export const leave409: DepartureEvent = { number: 409, at: 1_699_999_990_000, merged: false, checksFailed: true, reason: 'checks failed', batchId: 'b-1', failedChecks: ['ci / test'] }
export const flakyLogin: TestVerdict = { testId: 't-login', name: 'test_login_timeout', health: 'flaky', impact: 'high', quarantined: false }

const fixLogin: FixTarget = { kind: 'test', repository: repo, testName: flakyLogin.name, testId: flakyLogin.testId }
const fixCi: FixTarget = { kind: 'check', pullRequest: ref412, checkName: 'ci' }
/** Its workspace is in none of the lists above, but was once. */
export const dispatchLogin: FixDispatch = { key: fixTargetKey(fixLogin), target: fixLogin, workspaceId: 'identity:ws-fix', branch: 'fix/flaky-test-login-timeout', agentStarted: true, workspace: 'listed', at: 1_699_990_000_000, pullRequest: null }

/** At a check, which nothing but its workspace and its pull request tell of. */
export const dispatchCi: FixDispatch = { ...dispatchLogin, key: fixTargetKey(fixCi), target: fixCi, branch: 'fix/flaky-ci' }

const left409 = left(409, 'fix/login-timeout', 'ci / test')
const left412 = left(412, 'fix/cache-eviction', 'ci')
const queued409 = row(409, 'fix/login-timeout', { kind: 'queued', entry: { number: 409, position: 2, checks: null, estimatedMergeAt: null } })
const requested409 = row(409, 'fix/login-timeout', { kind: 'requested', at: 1_699_999_999_000 })
const queued412 = row(412, 'fix/cache-eviction', { kind: 'queued', entry: entry412 })
const queued415 = row(415, 'feat/export-csv', { kind: 'queued', entry: { number: 415, position: 1, checks: null, estimatedMergeAt: null } })

export const stored412 = tracking(row(412, 'fix/cache-eviction', { kind: 'not-queued' }))
export const stored412Queued = tracking(queued412)
export const stored418Ready = tracking(row(418, 'chore/bump-deps', { kind: 'not-queued' }))
export const stored412Left = tracking(left412)
export const stored412LeftAnd415Queued = tracking(left412, queued415)
export const stored409Requested = tracking(requested409)
export const stored409Queued = tracking(queued409)
export const stored409Left = tracking(left409)
export const stored409LeftWithFlakyLogin = tracking({ ...left409, failedTests: [flakyLogin] })
export const stored409LeftAnd412Queued = tracking(left409, queued412)

type Overrides = {
  token?: string | null
  tracking?: TrackingState
  workspaces?: LocalWorkspace[]
  projects?: LocalProject[]
  /** Makes the listing of workspaces, or of projects, refuse with this code. */
  localRefusal?: RefusalCode
  projectsRefusal?: RefusalCode
  /** Makes every `gh` lookup refuse with this code. */
  locatorRefusal?: RefusalCode
  /** Per branch; null is a branch without a pull request. */
  pullRequests?: Record<string, LocatedPullRequest | null>
  /** Per branch an agent worked on, the pull request it has; none by default. */
  fixPullRequests?: Record<string, BranchPullRequest>
  /** The open pull requests of the user, checked out or not. */
  mine?: LocatedPullRequest[]
  /** The open pull requests of others, which are listed only when these are given; looked at on each listing. */
  others?: LocatedPullRequest[]
  departures?: Result<DepartureEvent[]>
  failedTests?: Result<string[]>
  verdicts?: Result<TestVerdict[]>
  /** Per branch, the state a fresh lookup finds, where the cached one is out of date. */
  freshState?: Record<string, PullRequestState>
  /** What the queue read answers; an empty queue by default. */
  read?: Result<QueueReading>
  /** The repository on show; none by default. */
  shown?: RepositoryRef
  intervals?: () => Promise<PollIntervals>
  credentialRejected?: () => Promise<void>
}

export function harness(over: Overrides = {}) {
  const credentials = fakeCredentials(over.token === undefined ? 'mut_test_0000' : over.token)
  const store = fakeStore(over.tracking)
  const workspaces = fakeWorkspaces()
  const locator = fakeLocator()
  const mergeQueue = fakeMergeQueue()
  const testHealth = fakeTestHealth()
  const notifier = fakeNotifier()
  const clock = fakeClock()

  const pullRequests: Record<string, LocatedPullRequest | null> = {
    'fix/cache-eviction': openPullRequest(412, 'fix/cache-eviction'),
    'chore/bump-deps': openPullRequest(418, 'chore/bump-deps'),
    'fix/login-timeout': openPullRequest(409, 'fix/login-timeout'),
    ...over.pullRequests
  }
  const holds409 = over.tracking?.pullRequests['acme/api#409'] !== undefined
  workspaces.local = async () => (over.localRefusal ? refuse(over.localRefusal) : ok(over.workspaces ?? (holds409 ? [ws412, ws418, ws409] : [ws412, ws418])))
  workspaces.projects = async () => (over.projectsRefusal ? refuse(over.projectsRefusal) : ok(over.projects ?? [project]))
  locator.repository = async (path) => {
    if (over.locatorRefusal) return refuse(over.locatorRefusal)
    return ok(path === wsNotGitHub.path ? null : { repository: repo, defaultBranch: 'main' })
  }
  locator.pullRequest = async (path, branch) => {
    if (over.locatorRefusal) return refuse(over.locatorRefusal)
    if (path === wsGhFails.path) return refuse('cli-not-logged-in')
    return ok(pullRequests[branch] ?? null)
  }
  locator.pullRequestByNumber = async ({ number }, options) => {
    if (over.locatorRefusal) return refuse(over.locatorRefusal)
    const [branch, found] = Object.entries(pullRequests).find(([, pullRequest]) => pullRequest?.number === number) ?? ['', null]
    const state = options?.maxAgeMs === 0 ? over.freshState?.[branch] : undefined
    return ok(found && state ? { ...found, state } : found)
  }
  locator.branchPullRequest = async (_, branch) => (over.locatorRefusal ? refuse(over.locatorRefusal) : ok(over.fixPullRequests?.[branch] ?? null))
  locator.openPullRequests = async (_, { from }) => (over.locatorRefusal ? refuse(over.locatorRefusal) : ok((from === 'me' ? over.mine : over.others) ?? []))
  mergeQueue.read = async () => over.read ?? ok(readingOf())
  mergeQueue.departuresSince = async () => over.departures ?? ok([])
  testHealth.failedTests = async () => over.failedTests ?? ok([])
  testHealth.verdicts = async () => over.verdicts ?? ok([])

  const watch = createQueueWatch({
    credentials,
    mergeQueue,
    testHealth,
    discovery: createPullRequestDiscovery({ locator, workspaces, shown: () => over.shown ?? null, includesOthers: async () => over.others !== undefined }),
    lookout: createFixLookout({ locator }),
    store,
    notifier,
    clock,
    intervals: over.intervals ?? (async () => ({ activeMs: 30_000, idleMs: 300_000 })),
    credentialRejected: over.credentialRejected ?? (async () => {})
  })
  return { watch, credentials, store, workspaces, locator, mergeQueue, testHealth, notifier, clock }
}
