import { assert, test } from 'orca/testing'
import { type Notice, ok, type RefusalCode, refuse, type TrackedPullRequest } from '../application/ports.ts'
import type { BacklogView } from '../application/test-backlog.ts'
import { dispatchLogin, flakyLogin, ref409, ref412, ref418, repo } from '../application/watch-harness.ts'
import type { RepositoryStatus, WatchedRepository, WatchState } from '../application/watch-queue.ts'
import type { FixDispatch } from '../domain/fix-dispatch.ts'
import { type ChecksProgress, parseRepositoryKey, type PullRequestState, pullRequestKey, type QueueStanding } from '../domain/queue.ts'
import type { TestAvailability, TestVerdict } from '../domain/test-health.ts'
import { describeRefusal, present, presentNotice, presentStatusBar, toActionResult } from './presenter.ts'
import type { Snapshot } from './protocol.ts'

const now = Date.parse('2026-12-30T10:00:00Z')
const BRANCHES: Record<number, string> = { 409: 'fix/login-timeout', 412: 'fix/cache-eviction', 415: 'feat/export-csv', 418: 'chore/bump-deps' }

function row(number: number, standing: QueueStanding, prState: PullRequestState = 'open'): TrackedPullRequest {
  return {
    ref: { repository: repo, number },
    workspaceId: `identity:ws-${number}`,
    projectId: 'p-api',
    branch: BRANCHES[number] ?? `chore/task-${number}`,
    url: `https://github.com/acme/api/pull/${number}`,
    state: prState,
    standing,
    failedTests: []
  }
}

const queued = (number: number, position: number, ahead: number | null, checks: ChecksProgress | null, estimatedMergeAt: number | null) =>
  row(number, { kind: 'queued', entry: { number, position, ahead, checks, estimatedMergeAt } })
const requested = (number: number) => row(number, { kind: 'requested', at: now - 1000 })
const open = (number: number) => row(number, { kind: 'not-queued' })
const draft = (number: number) => row(number, { kind: 'not-queued' }, 'draft')

function departed(number: number) {
  const standing = { kind: 'left' as const, at: now - 60_000, checksFailed: true, reason: 'checks failed', batchId: null, failedChecks: ['ci / test'], seen: false }
  return { ...row(number, standing), standing }
}
const left409 = departed(409)
const left409b = departed(410)

const brokenInvoice: TestVerdict = { testId: 't-invoice', name: 'test_invoice_totals', health: 'broken', impact: null, quarantined: false }

function repoStatus(key: string, status: RepositoryStatus): WatchedRepository {
  const ref = parseRepositoryKey(key)
  assert.ok(ref)
  return { ref, status, dueAt: now, failures: 0, refusal: null }
}

type Over = { rows?: TrackedPullRequest[]; repositories?: WatchedRepository[]; dispatches?: FixDispatch[]; problems?: WatchState['problems'] }

function state({ rows = [], repositories = [repoStatus('acme/api', 'ok')], dispatches = [], problems = [] }: Over = {}): WatchState {
  const pullRequests = Object.fromEntries(rows.map((r) => [pullRequestKey(r.ref), r]))
  return { connected: true, repositories, tracking: { pullRequests, lastSeenAt: {}, dispatches }, problems }
}

function shown(watch: WatchState, backlog: BacklogView | null = null): Extract<Snapshot, { status: 'connected' }> {
  const snapshot = present({ watch, backlog, now })
  assert.ok(snapshot.status === 'connected')
  return snapshot
}

function view(availability: TestAvailability, over: Partial<BacklogView> = {}): BacklogView {
  return { repository: repo, availability, tests: [], truncated: false, problem: null, ...over }
}

test('disconnected, the snapshot is that and why, if there is a reason', () => {
  const disconnected = (problems: WatchState['problems']) => present({ watch: { ...state({ repositories: [], problems }), connected: false }, backlog: null, now })
  assert.deepEqual(disconnected([]), { status: 'disconnected', notes: [] })
  assert.deepEqual(disconnected([{ code: 'credential-rejected', detail: null }]), { status: 'disconnected', notes: ['Mergify rejected the token.'] })
})

test('queue rows read as in the design sketch, ordered by position, then requested, then left', () => {
  const s = shown(state({ rows: [left409, requested(420), queued(415, 2, 412, null, null), queued(412, 1, null, { passed: 45, total: 67 }, now + 11.2 * 60_000)] }))
  assert.deepEqual(s.queue.map((r) => [r.number, r.kind, r.summary]), [
    [412, 'queued', '1st · CI 45/67 · ~12 min'],
    [415, 'queued', '2nd · waiting for #412'],
    [420, 'requested', 'Queue requested'],
    [409, 'left', 'Left queue: checks failed']
  ])
})

test('positions are ordinals, and an estimate in the past is left out', () => {
  const s = shown(state({ rows: [3, 4, 11, 12, 13, 21, 22].map((position) => queued(400 + position, position, null, null, now - 1)) }))
  assert.deepEqual(s.queue.map((r) => r.summary), ['3rd', '4th', '11th', '12th', '13th', '21st', '22nd'])
})

test('markdown code spans and newlines in a reason are flattened; a missing reason has none; long ones are cut to 120 characters', () => {
  const summary = (reason: string | null) => shown(state({ rows: [{ ...left409, standing: { ...left409.standing, reason } }] })).queue[0].summary
  assert.equal(summary('The check `ci / test`\nfailed'), 'Left queue: The check ci / test failed')
  assert.equal(summary(null), 'Left queue')
  assert.equal(summary('r'.repeat(500)).length, 'Left queue: '.length + 120)
})

test('a failed row lists tests with verdict and impact, and offers Fix for flaky ones only', () => {
  const [left] = shown(state({ rows: [{ ...left409, failedTests: [flakyLogin, brokenInvoice, { ...flakyLogin, name: 'test_q', testId: 't-9', quarantined: true }] }] })).queue
  assert.deepEqual(left.tests.map((t) => [t.testName, t.verdict, t.quarantined, t.canQuarantine, t.canFix]), [
    ['test_login_timeout', 'flaky · high impact', false, true, true],
    ['test_invoice_totals', 'broken', false, true, false],
    ['test_q', 'flaky · high impact', true, false, true]
  ])
  // Tests are listed, so checks carry no action.
  assert.deepEqual(left.checks.map((c) => [c.name, c.canFix]), [['ci / test', false]])
})

test('with no failed tests, a checks-failed row offers Fix per check; any other departure offers Requeue only', () => {
  const checks = (checksFailed: boolean) => shown(state({ rows: [{ ...left409, standing: { ...left409.standing, checksFailed } }] })).queue[0].checks
  assert.deepEqual(checks(true).map((c) => [c.key, c.canFix]), [['check:acme/api#409:ci / test', true]])
  assert.deepEqual(checks(false).map((c) => c.canFix), [false])
})

test('a failed row whose tests are not learnt yet lists none, and offers no Fix for its checks', () => {
  const [left] = shown(state({ rows: [{ ...left409, failedTests: null }] })).queue
  assert.deepEqual([left.tests, left.checks.map((c) => c.canFix)], [[], [false]])
})

test('a target with an agent at work shows the workspace instead of the Fix offer', () => {
  const [t] = shown(state({ rows: [{ ...left409, failedTests: [flakyLogin] }], dispatches: [dispatchLogin] })).queue[0].tests
  assert.deepEqual([t.key, t.canFix, t.fix], ['test:acme/api:test_login_timeout', false, { workspaceId: 'identity:ws-fix', agentStarted: true }])
})

test('a workspace whose agent did not start is not passed off as an agent at work', () => {
  const [t] = shown(state({ rows: [{ ...left409, failedTests: [flakyLogin] }], dispatches: [{ ...dispatchLogin, agentStarted: false }] })).queue[0].tests
  assert.equal(t.fix?.agentStarted, false)
})

test('ready to queue lists open, unqueued pull requests only', () => {
  const s = shown(state({ rows: [open(418), draft(421), queued(412, 1, null, null, null)] }))
  assert.deepEqual(s.ready, [{ key: 'acme/api#418', number: 418, branch: 'chore/bump-deps' }])
})

test('unseen departures are counted; repository and CLI problems become notes, each once', () => {
  const s = shown(
    state({
      rows: [left409, { ...left409b, standing: { ...left409b.standing, seen: true } }],
      repositories: [repoStatus('acme/web', 'no-queue'), repoStatus('acme/ops', 'inaccessible'), repoStatus('acme/api', 'failing')],
      problems: [{ code: 'cli-missing', detail: null, program: 'gh' }]
    })
  )
  assert.equal(s.unseenDepartures, 1)
  assert.deepEqual(s.notes, [
    'acme/web has no Mergify queue.',
    'acme/ops is not accessible with this token.',
    'Mergify is not answering for acme/api; retrying.',
    'The gh CLI was not found, so pull requests cannot be matched to workspaces.'
  ])
})

test('a refusal a repository note already tells is not repeated, while one from gh is still shown', () => {
  const s = shown(
    state({
      repositories: [repoStatus('acme/web', 'no-queue'), repoStatus('acme/ops', 'inaccessible'), repoStatus('acme/api', 'failing')],
      problems: [
        { code: 'no-merge-queue', detail: null },
        { code: 'repository-inaccessible', detail: 'Not Found' },
        { code: 'rate-limited', detail: null },
        { code: 'unavailable', detail: null, program: 'gh' }
      ]
    })
  )
  assert.deepEqual(s.notes.slice(3), ['The gh CLI did not answer as expected.'])
})

test('a host that does not answer is a note, and what is held stays on show', () => {
  const s = shown(state({ rows: [left409], problems: [{ code: 'host-unavailable', detail: null }] }))
  assert.deepEqual([s.notes, s.queue.length], [['Orca is not answering; retrying.'], 1])
})

test('the tests section offers every covered repository and shows the selected backlog', () => {
  const s = shown(state(), view('available', { tests: [flakyLogin, brokenInvoice], truncated: true }))
  assert.deepEqual([s.tests.repositories, s.tests.selected, s.tests.note], [['acme/api'], 'acme/api', 'Not all tests are shown.'])
  assert.deepEqual(s.tests.rows.map((t) => [t.key, t.verdict, t.canQuarantine, t.canFix]), [
    ['test:acme/api:test_login_timeout', 'flaky · high impact', true, true],
    ['test:acme/api:test_invoice_totals', 'broken', true, true]
  ])
})

test('a backlog that could not be loaded says why', () => {
  const s = shown(state(), view('available', { problem: { code: 'rate-limited', detail: null } }))
  assert.equal(s.tests.note, describeRefusal({ code: 'rate-limited', detail: null }))
})

for (const [availability, note] of [
  ['quarantine-not-in-plan', "Test Engine quarantine is not part of this organisation's Mergify plan."],
  ['test-engine-not-set-up', 'Test Engine is not set up for this repository.'],
  ['branch-not-tracked', "Mergify does not track tests on this repository's default branch."]
] as const) {
  test(`${availability} replaces the rows with one note`, () => {
    const s = shown(state(), view(availability))
    assert.deepEqual([s.tests.rows, s.tests.note], [[], note])
  })
}

test("a 402 also hides Quarantine on that repository's failed rows", () => {
  const s = shown(state({ rows: [{ ...left409, failedTests: [flakyLogin] }] }), view('quarantine-not-in-plan'))
  assert.equal(s.queue[0].tests[0].canQuarantine, false)
})

test("a problem the selected repository's note already tells is not said again in the tests section", () => {
  const told = [
    ['no-queue', 'no-merge-queue'],
    ['inaccessible', 'repository-inaccessible'],
    ['failing', 'rate-limited'],
    ['failing', 'unavailable']
  ] as const
  for (const [status, code] of told) {
    const s = shown(state({ repositories: [repoStatus('acme/api', status)] }), view('available', { problem: { code, detail: null } }))
    assert.equal(s.tests.note, null)
  }
})

test("another repository's note, or one that tells something else, leaves the backlog's problem in place", () => {
  const problem = { code: 'repository-inaccessible', detail: null } as const
  const s = shown(state({ repositories: [repoStatus('acme/ops', 'inaccessible'), repoStatus('acme/api', 'failing')] }), view('available', { problem }))
  assert.equal(s.tests.note, describeRefusal(problem))
})

test("a backlog's problem that the notes already tell in the same words is not repeated", () => {
  const problem = { code: 'secrets-unavailable', detail: null } as const
  const s = shown(state({ problems: [problem] }), view('available', { problem }))
  assert.deepEqual([s.notes, s.tests.note], [[describeRefusal(problem)], null])
})

test('the status bar: disconnected, idle, queued, and a departure not yet seen', () => {
  const bar = (watch: WatchState) => presentStatusBar({ watch, backlog: null, now })
  assert.deepEqual(bar({ ...state(), connected: false }), { text: 'Not connected', tone: 'neutral', tooltip: 'Mergify: open the panel to connect' })
  assert.deepEqual(bar(state()), { text: 'Queue 0', tone: 'neutral', tooltip: 'Mergify: press to refresh' })
  assert.deepEqual(bar(state({ rows: [queued(415, 2, 412, null, null), queued(412, 1, null, null, null)] })), { text: 'Queue 2 · #412 1st', tone: 'neutral', tooltip: 'Mergify: press to refresh' })
  assert.deepEqual(bar(state({ rows: [left409] })), { text: '#409 left the queue', tone: 'danger', tooltip: 'Mergify: press to refresh' })
  assert.equal(bar(state({ rows: [left409, left409b] })).text, '2 left the queue')
  assert.equal(bar(state({ rows: [{ ...left409, standing: { ...left409.standing, seen: true } }] })).tone, 'neutral')
})

test('notices', () => {
  assert.deepEqual(presentNotice({ kind: 'merged', pullRequest: ref412, branch: 'fix/cache-eviction' }), { title: '#412 merged', body: 'acme/api · fix/cache-eviction' })
  const left = (reason: string | null): Notice => ({ kind: 'left', pullRequest: ref409, branch: 'fix/login-timeout', reason })
  assert.deepEqual(presentNotice(left('The check `ci / test` failed')), { title: '#409 left the merge queue', body: 'The check ci / test failed' })
  assert.deepEqual(presentNotice(left(null)), { title: '#409 left the merge queue' })
  assert.deepEqual(presentNotice({ kind: 'command', command: 'queue', result: ok(ref418) }), { title: 'Queue requested for #418' })
  assert.deepEqual(presentNotice({ kind: 'command', command: 'dequeue', result: ok(ref418) }), { title: 'Dequeued #418' })
  assert.deepEqual(presentNotice({ kind: 'command', command: 'queue', result: refuse('no-workspace') }), { title: 'Could not queue', body: 'No workspace is focused.' })
  assert.deepEqual(presentNotice({ kind: 'disconnected', refusal: { code: 'credential-rejected', detail: null } }), {
    title: 'Disconnected from Mergify',
    body: describeRefusal({ code: 'credential-rejected', detail: null })
  })
  assert.deepEqual(presentNotice({ kind: 'disconnect-refused', refusal: { code: 'secrets-unavailable', detail: null } }), {
    title: 'Could not disconnect',
    body: describeRefusal({ code: 'secrets-unavailable', detail: null })
  })
})

test("every refusal code has its own sentence, and Mergify's detail follows when there is one", () => {
  // A record, so that the compiler demands every code.
  const every: Record<RefusalCode, true> = {
    'not-connected': true, 'credential-rejected': true, 'secrets-unavailable': true, 'invalid-token': true, 'cli-missing': true, 'cli-not-logged-in': true,
    'repository-inaccessible': true, 'no-merge-queue': true, 'already-queued': true, 'queue-requested': true, 'leaving-queue': true, 'not-queueable': true,
    'not-queued': true, 'pull-request-not-found': true, 'command-restricted': true, 'write-role-required': true, 'configuration-invalid': true,
    'quarantine-not-in-plan': true, 'test-engine-not-set-up': true, 'branch-not-tracked': true, 'already-quarantined': true, 'ambiguous-test-name': true,
    'rate-limited': true, 'unavailable': true, 'unexpected-response': true, 'no-pull-request': true, 'no-workspace': true, 'no-project': true,
    'no-default-branch': true, 'duplicate-dispatch': true, 'setup-failed': true, 'brief-too-long': true, 'host-unavailable': true, 'unknown': true
  }
  const codes = Object.keys(every) as RefusalCode[]
  const sentences = codes.map((code) => describeRefusal({ code, detail: null }))
  assert.equal(new Set(sentences).size, codes.length)
  for (const s of sentences) assert.ok(s.length > 0 && s.endsWith('.'))
  assert.equal(describeRefusal({ code: 'not-queueable', detail: 'The pull request is closed.' }), 'Mergify cannot queue this pull request. The pull request is closed.')
  assert.deepEqual(toActionResult(ok(1)), { ok: true })
  assert.deepEqual(toActionResult(refuse('duplicate-dispatch')), { ok: false, message: 'An agent is already working on this.' })
})

test('a refusal from a command line tool names the tool', () => {
  assert.equal(describeRefusal({ code: 'cli-missing', detail: null, program: 'mergify' }), 'The mergify CLI was not found.')
  assert.equal(describeRefusal({ code: 'cli-not-logged-in', detail: null, program: 'gh' }), 'The gh CLI is not logged in.')
  assert.equal(describeRefusal({ code: 'unavailable', detail: null, program: 'gh' }), 'The gh CLI did not answer as expected.')
})
