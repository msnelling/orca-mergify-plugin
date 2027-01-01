// Snapshots for the panel's tests.
import { DEFAULT_SETTINGS } from '../application/settings.ts'
import type { FixStage } from '../domain/fix-dispatch.ts'
import type { BatchRow, ConnectAttempt, FixAttempt, PullRequestRow, QueuePlace, RepositoryView, Snapshot, TestRow, TestsSection, TrackedTestRow, WatchedSummary } from './protocol.ts'

export const NOW = 1_798_625_520_000
const MINUTE = 60_000

export const disconnected: Snapshot = { status: 'disconnected', notes: [], attempt: null }

export const rejected: Snapshot = { status: 'disconnected', notes: ['Mergify rejected the token.'], attempt: null }

export function connecting(attempt: ConnectAttempt): Snapshot {
  return { status: 'disconnected', notes: [], attempt }
}

export function watched(name: string, over: Partial<WatchedSummary> = {}): WatchedSummary {
  return { name, reading: 'latest', line: [], batches: [], forming: [], pause: null, pullRequests: [], ...over }
}

/** The connected snapshot that shows this repository. */
export function connectedTo(repository: RepositoryView, watching: WatchedSummary[] = [watched('acme/web')]): Snapshot {
  return { status: 'connected', notes: [], login: 'octo-dev', watching, settings: DEFAULT_SETTINGS, repository }
}

const urlOf = (number: number) => `https://github.com/acme/api/pull/${number}`

/** A pull request of the user's, ready to queue unless told otherwise. */
export function own(number: number, title: string, over: Partial<PullRequestRow> = {}): PullRequestRow {
  return {
    key: `acme/api#${number}`, number, title, branch: `feat/task-${number}`, url: urlOf(number), projectId: 'p-api', isFocused: false, kind: 'open', readiness: 'ready',
    updatedAt: NOW - 10 * MINUTE, checks: { passed: 22, failed: 0, running: 0 }, progress: null, reason: null, tests: [], failedChecks: [], ...over
  }
}

export function place(position: number, number: number, title: string, over: Partial<QueuePlace> = {}): QueuePlace {
  return { key: `acme/api#${number}`, number, title, url: urlOf(number), author: 'mona', isOwn: false, position, estimatedMergeAt: null, ...over }
}

export function batch(numbers: number[], over: Partial<BatchRow> = {}): BatchRow {
  return { stage: 'testing', checks: { passed: 0, total: 0, failed: 0 }, pullRequests: numbers.map((number) => `acme/api#${number}`), parts: [], ...over }
}

export const test1: TestRow = {
  key: 'test:acme/api:test_login_timeout',
  repository: 'acme/api',
  testName: 'test_login_timeout',
  testId: 't-1',
  health: 'flaky',
  impact: 'high',
  quarantined: false,
  canQuarantine: true,
  canFix: true,
  fix: null
}

const DAY = 24 * 60 * MINUTE
/** The pull request of an agent, which merged two days ago unless told otherwise. */
export const fixPullRequest = { key: 'acme/api#431', number: 431, url: urlOf(431), state: 'merged', mergedAt: NOW - 2 * DAY } as const
/** An attempt of three days ago whose workspace is still there, and which has no pull request unless one is given. */
export function fix(stage: FixStage, over: Partial<FixAttempt> = {}): FixAttempt {
  return { stage, workspaceId: 'identity:ws-fix', at: NOW - 3 * DAY, pullRequest: null, ...over }
}
/** A flaky test of the repository, that nothing has been done about and nobody has asked about yet. */
export function tracked(testId: string, shortName: string, file: string | null, over: Partial<TrackedTestRow> = {}): TrackedTestRow {
  const testName = file === null ? shortName : `tests/${file} > ${shortName}`
  return {
    key: `test:acme/api:${testName}`, repository: 'acme/api', testName, testId, shortName, file, group: null, health: 'flaky', impact: 'high', since: NOW - 6 * DAY,
    places: ['CI, unit'], state: 'active', quarantines: [], canQuarantine: true, canLift: false, canFix: true, fix: null, facts: null, ...over
  }
}
const heldRow = { state: 'quarantined', canQuarantine: false, canLift: true } as const

/** Known in full. */
export const knownTest = tracked('t-4', 'opens the details of that row', 'audit-log.spec.ts', {
  group: 'Audit-log row activation', impact: 'low', since: NOW - 9 * 60 * MINUTE, places: ['Nightly, e2e-flaky-detection'],
  facts: {
    failureRate: 0.006, lastFailureAt: NOW - 9 * 60 * MINUTE, lastSuccessAt: NOW - 20 * MINUTE, since: { key: 'acme/api#580', number: 580, title: 'Regenerate the release notes', url: urlOf(580) },
    changes: [{ at: NOW - 71 * DAY, health: 'healthy' }, { at: NOW - 9 * 60 * MINUTE, health: 'flaky' }],
    failure: { type: 'Error', message: 'expect(locator).toHaveText(expected) failed\nExpected: "d2"\nReceived: "d1"', count: 1 }, otherFailures: 0
  }
})
export const quarantinedTest = tracked('t-2', 'expires after the login timeout', 'login.spec.ts', {
  ...heldRow, since: NOW - 12 * DAY, quarantines: [{ byHand: false, at: NOW - 12 * DAY, reason: 'Flaky', endsWhenHealthy: true, covers: null }]
})
/** In the order the worker sends them. */
export const tests: TrackedTestRow[] = [
  tracked('t-5', 'retries a failed webhook', 'webhook.test.ts', { ...heldRow, health: 'healthy', impact: null, since: null, canFix: false, quarantines: [{ byHand: true, at: NOW - 11 * DAY, reason: 'Times out', endsWhenHealthy: false, covers: null }] }),
  tracked('t-1', 'totals include the late fee', 'invoice-totals.test.ts', { health: 'broken', since: NOW - 2 * DAY }),
  quarantinedTest,
  tracked('t-3', 'paginates past the last page', 'export.spec.ts', { canFix: false, fix: fix('working', { at: NOW - 3 * 60 * MINUTE }) }),
  knownTest,
  tracked('t-6', 'imports a legacy report', 'legacy-import.test.ts', { health: 'dormant', impact: null, since: NOW - 21 * DAY, canQuarantine: false, canFix: false })
]
const figure = (count: number) => ({ count, isMore: false })
export const testsLoaded: TestsSection = { isLoaded: true, note: null, figures: { broken: figure(1), flaky: figure(3), quarantined: figure(2), dormant: figure(1), healthy: 1284 }, rows: tests }

/** Nothing queued, and no pull request of the user's. */
export const emptyView: RepositoryView = {
  name: 'acme/api',
  defaultBranch: 'main',
  pullRequests: [],
  others: [],
  line: [],
  batches: [],
  forming: [],
  pause: null,
  merged: [],
  placeholder: null,
  tests: { isLoaded: false, note: null, figures: null, rows: [] },
  unseenDepartures: 0
}

const merged = [
  { number: 408, title: 'Cache the invoice totals', url: urlOf(408), author: 'octo-dev', at: NOW - 12 * MINUTE },
  { number: 404, title: 'Bump the base image', url: urlOf(404), author: 'mona', at: NOW - 95 * MINUTE },
  { number: 401, title: 'Retry webhooks with a backoff', url: urlOf(401), author: 'hubot', at: NOW - 26 * 60 * MINUTE }
]

export const readyView: RepositoryView = {
  ...emptyView,
  pullRequests: [own(418, 'Drop the unused queue settings', { isFocused: true }), own(421, 'Paginate the export', { readiness: 'waiting', checks: { passed: 9, failed: 2, running: 1 } }), own(422, 'Try the new parser', { kind: 'draft' })],
  merged,
  tests: testsLoaded
}

const checks = { passed: 45, total: 67, failed: 0 }
export const queuedView: RepositoryView = {
  ...readyView,
  pullRequests: [
    own(412, 'Evict cache entries by age', { isFocused: true, kind: 'queued', progress: { position: 1, checks, estimatedMergeAt: NOW + 12 * MINUTE } }),
    own(415, 'Export reports as CSV', { kind: 'queued', progress: { position: 4, checks: null, estimatedMergeAt: null } }),
    own(418, 'Drop the unused queue settings')
  ],
  line: [
    place(1, 412, 'Evict cache entries by age', { isOwn: true, author: 'octo-dev', estimatedMergeAt: NOW + 12 * MINUTE }),
    place(2, 414, 'Show who invited a member', { estimatedMergeAt: NOW + 12 * MINUTE }),
    place(3, 416, 'Move the billing jobs to a worker', { author: 'hubot', estimatedMergeAt: NOW + 31 * MINUTE }),
    place(4, 415, 'Export reports as CSV', { isOwn: true, author: 'octo-dev' })
  ],
  batches: [batch([412, 414], { checks }), batch([416], { checks: { passed: 3, total: 67, failed: 1 } })]
}

export const left409 = own(409, 'Time out slow logins', {
  isFocused: true,
  kind: 'left',
  reason: 'checks failed',
  checks: null,
  tests: [test1],
  failedChecks: [{ key: 'check:acme/api#409:build / lint', name: 'build / lint', canFix: false, fix: null }]
})
export const failedView: RepositoryView = { ...queuedView, pullRequests: [left409, ...queuedView.pullRequests.map((row) => ({ ...row, isFocused: false }))], unseenDepartures: 1 }

export const empty = connectedTo(emptyView)
export const ready = connectedTo(readyView)
export const queued = connectedTo(queuedView)
export const failed = connectedTo(failedView)
export const noQueue = connectedTo({ ...emptyView, name: 'acme/docs', pullRequests: [], placeholder: 'no-queue', tests: null }, [watched('acme/api'), watched('acme/web')])
/** None in focus: what is going on in all of them. */
export const noRepository: Snapshot = {
  status: 'connected', notes: [], login: 'octo-dev',
  watching: [watched('acme/api', { line: queuedView.line, batches: queuedView.batches, pullRequests: [left409, ...queuedView.pullRequests].map((row) => ({ ...row, isFocused: false })) }), watched('acme/web')],
  settings: DEFAULT_SETTINGS, repository: 'none'
}
export const scanning: Snapshot = { status: 'connected', notes: [], login: 'octo-dev', watching: [], settings: DEFAULT_SETTINGS, repository: 'unknown' }

/** One batch split in two after it failed, one that is held, one that is filling, and one pull request by itself. */
const busy: [number, string, string][] = [
  [431, 'Sort the audit log', 'mona'], [432, 'Rename the export job', 'hubot'], [433, 'Cache the avatars', 'octo-dev'],
  [434, 'Drop a stale index', 'mona'], [435, 'Log slow queries', 'hubot'], [436, 'Tidy the settings page', 'mona'], [437, 'Bump the linter', 'hubot']
]
export const splitView: RepositoryView = {
  ...emptyView,
  line: busy.map(([number, title, author], index) => place(index + 1, number, title, { author, isOwn: author === 'octo-dev' })),
  batches: [
    batch([431, 432, 433], {
      stage: 'splitting',
      checks: { passed: 60, total: 67, failed: 2 },
      parts: [batch([431], { stage: 'passed', checks: { passed: 67, total: 67, failed: 0 } }), batch([432, 433], { checks: { passed: 20, total: 67, failed: 0 } })]
    }),
    batch([434], { stage: 'behind' })
  ],
  forming: [{ pullRequests: ['acme/api#435', 'acme/api#436'], target: 5, startsBy: NOW + 4 * MINUTE }]
}
export const split = connectedTo(splitView)
