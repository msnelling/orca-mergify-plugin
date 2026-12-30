import { type FixDispatch, type FixTarget, fixTargetKey } from '../domain/fix-dispatch.ts'
import type { DepartureEvent, PullRequestState, QueueEntry, QueueStanding } from '../domain/queue.ts'
import type { TestVerdict } from '../domain/test-health.ts'
import { fakeClock, fakeCredentials, fakeLocator, fakeMergeQueue, fakeNotifier, fakeStore, fakeTestHealth, fakeWorkspaces } from './fakes.ts'
import { EMPTY_TRACKING, type LocalProject, type LocalWorkspace, type LocatedPullRequest, ok, type PollIntervals, type QueueReading, type RefusalCode, type Result, refuse, type TrackedPullRequest, type TrackingState } from './ports.ts'
import { createQueueWatch } from './watch-queue.ts'

export const repo = { owner: 'acme', name: 'api' }
export const ref409 = { repository: repo, number: 409 }
export const ref412 = { repository: repo, number: 412 }
export const ref418 = { repository: repo, number: 418 }
export const project: LocalProject = { id: 'p-api', name: 'api', path: '/work/api' }

function workspace(number: number, path: string, branch: string): LocalWorkspace {
  return { id: `identity:ws-${number}`, projectId: project.id, name: path.slice('/work/'.length), path, branch }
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
  return { number, state: 'open', headBranch: branch, baseBranch: 'main', url: `https://github.com/acme/api/pull/${number}` }
}

function row(number: number, branch: string, standing: QueueStanding): TrackedPullRequest {
  const { url, state } = openPullRequest(number, branch)
  return { ref: { repository: repo, number }, workspaceId: `identity:ws-${number}`, projectId: project.id, branch, url, state, standing, failedTests: [] }
}

function tracking(...rows: TrackedPullRequest[]): TrackingState {
  return { ...EMPTY_TRACKING, pullRequests: Object.fromEntries(rows.map((r) => [`acme/api#${r.ref.number}`, r])) }
}

function left(number: number, branch: string, check: string): TrackedPullRequest {
  return row(number, branch, { kind: 'left', at: 1_699_999_000_000, code: 'CHECKS_FAILED', reason: 'checks failed', batchId: null, failedChecks: [check], seen: false })
}

export const entry412: QueueEntry = { number: 412, position: 1, ahead: null, checks: { passed: 45, total: 67 }, estimatedMergeAt: 2000 }
export const leave409: DepartureEvent = { number: 409, at: 1_699_999_990_000, merged: false, code: 'CHECKS_FAILED', reason: 'checks failed', batchId: 'b-1', failedChecks: ['ci / test'] }
export const flakyLogin: TestVerdict = { testId: 't-login', name: 'test_login_timeout', health: 'flaky', impact: 'high', quarantined: false }

const fixLogin: FixTarget = { kind: 'test', repository: repo, testName: flakyLogin.name, testId: flakyLogin.testId }
export const dispatchLogin: FixDispatch = { key: fixTargetKey(fixLogin), target: fixLogin, workspaceId: 'identity:ws-fix', branch: 'fix/flaky-test-login-timeout', startedAt: 1_699_999_000_000, agentStarted: true }

const left409 = left(409, 'fix/login-timeout', 'ci / test')
const left412 = left(412, 'fix/cache-eviction', 'ci')
const queued409 = row(409, 'fix/login-timeout', { kind: 'queued', entry: { number: 409, position: 2, ahead: 1, checks: null, estimatedMergeAt: null } })
const requested409 = row(409, 'fix/login-timeout', { kind: 'requested', at: 1_699_999_999_000 })
const queued412 = row(412, 'fix/cache-eviction', { kind: 'queued', entry: entry412 })
const queued415 = row(415, 'feat/export-csv', { kind: 'queued', entry: { number: 415, position: 1, ahead: 0, checks: null, estimatedMergeAt: null } })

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
  reading?: QueueReading
  departures?: Result<DepartureEvent[]>
  failedTests?: Result<string[]>
  verdicts?: Result<TestVerdict[]>
  /** Per branch, the state a fresh lookup finds, where the cached one is out of date. */
  freshState?: Record<string, PullRequestState>
  /** What the queue read answers, in place of `reading`. */
  read?: Result<QueueReading>
  /** Holds every queue read until `release` is called. */
  slowRead?: boolean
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
  locator.pullRequest = async (path, branch, options) => {
    if (over.locatorRefusal) return refuse(over.locatorRefusal)
    if (path === wsGhFails.path) return refuse('cli-not-logged-in')
    const found = pullRequests[branch] ?? null
    const state = options?.fresh ? over.freshState?.[branch] : undefined
    return ok(found && state ? { ...found, state } : found)
  }
  let release = () => {}
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  mergeQueue.read = async () => {
    if (over.slowRead) await released
    return over.read ?? ok(over.reading ?? { entries: [], paused: false })
  }
  mergeQueue.departuresSince = async () => over.departures ?? ok([])
  testHealth.failedTests = async () => over.failedTests ?? ok([])
  testHealth.verdicts = async () => over.verdicts ?? ok([])

  const watch = createQueueWatch({
    credentials,
    mergeQueue,
    testHealth,
    locator,
    workspaces,
    store,
    notifier,
    clock,
    intervals: over.intervals ?? (async () => ({ activeMs: 30_000, idleMs: 300_000 })),
    credentialRejected: over.credentialRejected ?? (async () => {})
  })
  return { watch, credentials, store, workspaces, locator, mergeQueue, testHealth, notifier, clock, release }
}
