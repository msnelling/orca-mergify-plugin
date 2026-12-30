// Snapshots shared by the panel's tests and its check scenarios.
import type { Snapshot, TestRow } from './protocol.ts'

export const disconnected: Snapshot = { status: 'disconnected' }

export const empty = {
  status: 'connected',
  queue: [],
  ready: [],
  notes: [],
  unseenDepartures: 0,
  tests: { repositories: [], selected: null, note: null, rows: [] }
} satisfies Snapshot

export const queued = {
  status: 'connected',
  queue: [
    {
      key: 'acme/api#412',
      number: 412,
      branch: 'fix/cache-eviction',
      url: 'https://github.com/acme/api/pull/412',
      projectId: 'p-api',
      kind: 'queued',
      summary: '1st · CI 45/67 · ~12 min',
      canDequeue: true,
      canRequeue: false,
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
      canDequeue: true,
      canRequeue: false,
      tests: [],
      checks: []
    }
  ],
  ready: [{ key: 'acme/api#418', number: 418, branch: 'chore/bump-deps' }],
  notes: [],
  unseenDepartures: 0,
  tests: { repositories: ['acme/api'], selected: null, note: null, rows: [] }
} satisfies Snapshot

const loginTimeout: TestRow = {
  key: 'test:acme/api:test_login_timeout',
  repository: 'acme/api',
  testName: 'test_login_timeout',
  testId: 't-1',
  verdict: 'flaky · high impact',
  quarantined: false,
  canQuarantine: true,
  canFix: true,
  fix: null
}

export const failed = {
  ...queued,
  queue: [
    ...queued.queue,
    {
      key: 'acme/api#409',
      number: 409,
      branch: 'fix/login-timeout',
      url: 'https://github.com/acme/api/pull/409',
      projectId: 'p-api',
      kind: 'left',
      summary: 'Left queue: checks failed',
      canDequeue: false,
      canRequeue: true,
      tests: [loginTimeout],
      checks: [{ key: 'check:acme/api#409:build / lint', name: 'build / lint', canFix: false, fix: null }]
    }
  ],
  unseenDepartures: 1
} satisfies Snapshot

export const backlog = {
  ...queued,
  tests: {
    repositories: ['acme/api'],
    selected: 'acme/api',
    note: null,
    rows: [
      { ...loginTimeout, quarantined: true, canQuarantine: false, canFix: false, fix: { key: loginTimeout.key, workspaceId: 'identity:ws-fix', agentStarted: true } },
      { ...loginTimeout, key: 'test:acme/api:test_export_pagination', testName: 'test_export_pagination', testId: 't-2', verdict: 'flaky · medium impact' },
      { ...loginTimeout, key: 'test:acme/api:test_invoice_totals', testName: 'test_invoice_totals', testId: 't-3', verdict: 'broken' }
    ]
  }
} satisfies Snapshot

export const featureAbsent: Snapshot = {
  ...empty,
  tests: { repositories: ['acme/api'], selected: 'acme/api', note: "Test Engine quarantine is not part of this organisation's Mergify plan.", rows: [] }
}
