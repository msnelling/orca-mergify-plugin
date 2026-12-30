import type { QueueStanding } from '../domain/queue.ts'
import { fakeClock, fakeCredentials, fakeLocator, fakeMergeQueue, fakeNotifier, fakeStore, fakeTestHealth, fakeWorkspaces } from './fakes.ts'
import { EMPTY_TRACKING, type LocalProject, type LocalWorkspace, type LocatedPullRequest, ok, type RefusalCode, refuse, type TrackedPullRequest, type TrackingState } from './ports.ts'
import { createQueueWatch } from './watch-queue.ts'

const repository = { owner: 'acme', name: 'api' }
const project: LocalProject = { id: 'p-api', name: 'api', path: '/work/api' }

function workspace(number: number, path: string, branch: string): LocalWorkspace {
  return { id: `identity:ws-${number}`, projectId: project.id, name: path.slice('/work/'.length), path, branch }
}

export const ws412 = workspace(412, '/work/api-cache', 'fix/cache-eviction')
export const ws418 = workspace(418, '/work/api-deps', 'chore/bump-deps')
/** Its path is not a GitHub repository. */
export const wsNotGitHub = workspace(1, '/work/notes', 'main')
/** `gh` is not logged in for its pull request lookup. */
export const wsGhFails = workspace(409, '/work/api-login', 'fix/login-timeout')

function openPullRequest(number: number, branch: string): LocatedPullRequest {
  return { number, state: 'open', headBranch: branch, baseBranch: 'main', url: `https://github.com/acme/api/pull/${number}` }
}

function row(number: number, branch: string, standing: QueueStanding): TrackedPullRequest {
  const { url, state } = openPullRequest(number, branch)
  return { ref: { repository, number }, workspaceId: `identity:ws-${number}`, projectId: project.id, branch, url, state, standing, failedTests: [] }
}

function tracking(...rows: TrackedPullRequest[]): TrackingState {
  return { ...EMPTY_TRACKING, pullRequests: Object.fromEntries(rows.map((r) => [`acme/api#${r.ref.number}`, r])) }
}

const left412 = row(412, 'fix/cache-eviction', { kind: 'left', at: 1_699_999_000_000, code: 'CHECKS_FAILED', reason: 'checks failed', batchId: null, failedChecks: ['ci'], seen: false })
const queued415 = row(415, 'feat/export-csv', { kind: 'queued', entry: { number: 415, position: 1, ahead: 0, checks: null, estimatedMergeAt: null } })

export const stored412 = tracking(row(412, 'fix/cache-eviction', { kind: 'not-queued' }))
export const stored412Left = tracking(left412)
export const stored412LeftAnd415Queued = tracking(left412, queued415)

type Overrides = {
  token?: string | null
  tracking?: TrackingState
  workspaces?: LocalWorkspace[]
  /** Makes every `gh` lookup refuse with this code. */
  locatorRefusal?: RefusalCode
  /** Per branch; null is a branch without a pull request. */
  pullRequests?: Record<string, LocatedPullRequest | null>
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
    ...over.pullRequests
  }
  workspaces.local = async () => over.workspaces ?? [ws412, ws418]
  workspaces.projects = async () => [project]
  locator.repository = async (path) => {
    if (over.locatorRefusal) return refuse(over.locatorRefusal)
    return ok(path === wsNotGitHub.path ? null : { repository, defaultBranch: 'main' })
  }
  locator.pullRequest = async (path, branch) => {
    if (over.locatorRefusal) return refuse(over.locatorRefusal)
    return path === wsGhFails.path ? refuse('cli-not-logged-in') : ok(pullRequests[branch] ?? null)
  }

  const watch = createQueueWatch({
    credentials,
    mergeQueue,
    testHealth,
    locator,
    workspaces,
    store,
    notifier,
    clock,
    intervals: async () => ({ activeMs: 30_000, idleMs: 300_000 }),
    credentialRejected: async () => {}
  })
  return { watch, credentials, store, workspaces, locator, mergeQueue, testHealth, notifier, clock }
}
