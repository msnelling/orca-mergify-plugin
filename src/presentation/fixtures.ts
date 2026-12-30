// Snapshots for the panel's tests.
import { DEFAULT_SETTINGS } from '../application/settings.ts'
import type { ConnectAttempt, RepositoryView, Snapshot, TestRow } from './protocol.ts'

export const disconnected: Snapshot = { status: 'disconnected', notes: [], attempt: null }

export const rejected: Snapshot = { status: 'disconnected', notes: ['Mergify rejected the token.'], attempt: null }

export function connecting(attempt: ConnectAttempt): Snapshot {
  return { status: 'disconnected', notes: [], attempt }
}

/** The connected snapshot that shows this repository. */
export function connectedTo(repository: RepositoryView, watching: string[] = ['acme/web']): Snapshot {
  return { status: 'connected', notes: [], login: 'octo-dev', watching, settings: DEFAULT_SETTINGS, repository }
}

/** The views of a repository; `connectedTo` makes the snapshots. */
export const emptyView: RepositoryView = {
  name: 'acme/api',
  defaultBranch: 'main',
  queue: [],
  ready: [],
  placeholder: 'nothing',
  tests: { note: null, rows: [] },
  unseenDepartures: 0
}

export const queuedView: RepositoryView = {
  ...emptyView,
  queue: [
    {
      key: 'acme/api#412',
      number: 412,
      branch: 'fix/cache-eviction',
      url: 'https://github.com/acme/api/pull/412',
      projectId: 'p-api',
      kind: 'queued',
      progress: { position: 1, checks: { passed: 45, total: 67 }, estimatedMergeAt: 1_798_625_520_000 },
      reason: null,
      tests: [],
      checks: []
    },
    {
      key: 'acme/api#415',
      number: 415,
      branch: 'feat/export-csv',
      url: 'https://github.com/acme/api/pull/415',
      projectId: 'p-api',
      kind: 'queued',
      progress: { position: 4, checks: null, estimatedMergeAt: null },
      reason: null,
      tests: [],
      checks: []
    }
  ],
  ready: [{ key: 'acme/api#418', number: 418, branch: 'chore/bump-deps', url: 'https://github.com/acme/api/pull/418' }],
  placeholder: null
}

const loginTimeout: TestRow = {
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

export const failedView: RepositoryView = {
  ...queuedView,
  queue: [
    ...queuedView.queue,
    {
      key: 'acme/api#409',
      number: 409,
      branch: 'fix/login-timeout',
      url: 'https://github.com/acme/api/pull/409',
      projectId: 'p-api',
      kind: 'left',
      progress: null,
      reason: 'checks failed',
      tests: [loginTimeout],
      checks: [{ key: 'check:acme/api#409:build / lint', name: 'build / lint', canFix: false, fix: null }]
    }
  ],
  unseenDepartures: 1
}

export const backlogView: RepositoryView = {
  ...queuedView,
  tests: {
   
    note: null,
    rows: [
      { ...loginTimeout, quarantined: true, canQuarantine: false, canFix: false, fix: { workspaceId: 'identity:ws-fix', agentStarted: true } },
      { ...loginTimeout, key: 'test:acme/api:test_export_pagination', testName: 'test_export_pagination', testId: 't-2', impact: 'medium' },
      { ...loginTimeout, key: 'test:acme/api:test_invoice_totals', testName: 'test_invoice_totals', testId: 't-3', health: 'broken', impact: null }
    ]
  }
}

export const empty = connectedTo(emptyView)
export const queued = connectedTo(queuedView)
export const failed = connectedTo(failedView)
export const backlog = connectedTo(backlogView)
export const featureAbsent = connectedTo({
  ...emptyView,
  tests: { note: "Test Engine quarantine is not part of this organisation's Mergify plan.", rows: [] }
})
export const noQueue = connectedTo({ ...emptyView, name: 'acme/docs', placeholder: 'no-queue', tests: null }, ['acme/api', 'acme/web'])
export const noRepository: Snapshot = { status: 'connected', notes: [], login: 'octo-dev', watching: ['acme/api'], settings: DEFAULT_SETTINGS, repository: 'none' }
export const scanning: Snapshot = { status: 'connected', notes: [], login: 'octo-dev', watching: [], settings: DEFAULT_SETTINGS, repository: 'unknown' }
