// Snapshots for the panel's tests.
import { DEFAULT_SETTINGS } from '../application/settings.ts'
import type { BatchRow, ConnectAttempt, PullRequestRow, QueuePlace, RepositoryView, Snapshot, TestRow, WatchedSummary } from './protocol.ts'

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

export const tests: TestRow[] = [
  { ...test1, quarantined: true, canQuarantine: false, canFix: false, fix: { workspaceId: 'identity:ws-fix', agentStarted: true } },
  { ...test1, key: 'test:acme/api:test_export_pagination', testName: 'test_export_pagination', testId: 't-2', impact: 'medium' },
  { ...test1, key: 'test:acme/api:test_invoice_totals', testName: 'test_invoice_totals', testId: 't-3', health: 'broken', impact: null }
]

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
  tests: { isLoaded: false, note: null, rows: [] },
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
  tests: { isLoaded: true, note: null, rows: tests }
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
