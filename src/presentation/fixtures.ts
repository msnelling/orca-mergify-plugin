// Snapshots shared by the panel's tests and its check scenarios.
import type { RepositoryView, Snapshot, TestRow } from './protocol.ts'

export const disconnected: Snapshot = { status: 'disconnected', notes: [] }

export const rejected: Snapshot = { status: 'disconnected', notes: ['Mergify rejected the token.'] }

/** The connected snapshot that shows this repository. */
export function connectedTo(repository: RepositoryView): Snapshot {
  return { status: 'connected', notes: [], repository }
}

/** The views of a repository; `connectedTo` makes the snapshots. */
export const emptyView: RepositoryView = {
  name: 'acme/api',
  queue: [],
  ready: [],
  placeholder: 'nothing',
  tests: { offersLoad: true, note: null, rows: [] },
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
      summary: '1st · CI 45/67 · ~12 min',
      progress: { position: 1, checks: { passed: 45, total: 67 }, estimatedMergeAt: 1_798_625_520_000, waitingFor: null },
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
      summary: '2nd · waiting for #412',
      progress: { position: 2, checks: null, estimatedMergeAt: null, waitingFor: 412 },
      reason: null,
      tests: [],
      checks: []
    }
  ],
  ready: [{ key: 'acme/api#418', number: 418, branch: 'chore/bump-deps' }],
  placeholder: null
}

const loginTimeout: TestRow = {
  key: 'test:acme/api:test_login_timeout',
  repository: 'acme/api',
  testName: 'test_login_timeout',
  testId: 't-1',
  verdict: 'flaky · high impact',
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
      summary: 'Left queue: checks failed',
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
    offersLoad: false,
    note: null,
    rows: [
      { ...loginTimeout, quarantined: true, canQuarantine: false, canFix: false, fix: { workspaceId: 'identity:ws-fix', agentStarted: true } },
      { ...loginTimeout, key: 'test:acme/api:test_export_pagination', testName: 'test_export_pagination', testId: 't-2', verdict: 'flaky · medium impact', impact: 'medium' },
      { ...loginTimeout, key: 'test:acme/api:test_invoice_totals', testName: 'test_invoice_totals', testId: 't-3', verdict: 'broken', health: 'broken', impact: null }
    ]
  }
}

export const empty = connectedTo(emptyView)
export const queued = connectedTo(queuedView)
export const failed = connectedTo(failedView)
export const backlog = connectedTo(backlogView)
export const featureAbsent = connectedTo({
  ...emptyView,
  tests: { offersLoad: false, note: "Test Engine quarantine is not part of this organisation's Mergify plan.", rows: [] }
})
export const noQueue = connectedTo({ ...emptyView, name: 'acme/web', placeholder: 'no-queue', tests: null })
export const noRepository: Snapshot = { status: 'connected', notes: [], repository: 'none' }
