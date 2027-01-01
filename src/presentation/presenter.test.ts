import { assert, test } from 'orca/testing'
import { type Notice, ok, type RefusalCode, refuse, STATUS_TEXT_LIMIT, type TrackedPullRequest } from '../application/ports.ts'
import type { ConnectionState } from '../application/connection.ts'
import type { CurrentRepository, FocusedRepository } from '../application/current-repository.ts'
import { DEFAULT_SETTINGS } from '../application/settings.ts'
import type { BacklogView } from '../application/test-backlog.ts'
import { quarantined, testReading } from '../domain/fixtures.ts'
import { trackedTests } from '../domain/tracked-test.ts'
import { dispatchLogin, flakyLogin, merge405, readingOf, ref409, ref412, ref418, repo, webRepo } from '../application/watch-harness.ts'
import type { RepositoryStatus, WatchedRepository, WatchState } from '../application/watch-queue.ts'
import type { FixDispatch } from '../domain/fix-dispatch.ts'
import { type ChecksProgress, parseRepositoryKey, type PullRequestState, pullRequestKey, type QueueMerge, type QueueStanding, type RepositoryRef } from '../domain/queue.ts'
import type { TestFacts } from '../domain/test-facts.ts'
import type { TestAvailability, TestVerdict } from '../domain/test-health.ts'
import { describeRefusal, present, presentNotice, presentStatusBar, toActionResult } from './presenter.ts'
import type { PullRequestRow, RepositoryView, Snapshot } from './protocol.ts'

const now = Date.parse('2026-12-30T10:00:00Z')
const BRANCHES: Record<number, string> = { 409: 'fix/login-timeout', 412: 'fix/cache-eviction', 415: 'feat/export-csv', 418: 'chore/bump-deps' }

function row(number: number, standing: QueueStanding, prState: PullRequestState = 'open', repository: RepositoryRef = repo): TrackedPullRequest {
  return {
    ref: { repository, number },
    workspaceId: `identity:ws-${number}`,
    projectId: 'p-api',
    branch: BRANCHES[number] ?? `chore/task-${number}`,
    url: `https://github.com/acme/api/pull/${number}`,
    state: prState,
    title: `Change ${number}`,
    updatedAt: now - number,
    checks: { passed: 3, failed: 0, running: 1 },
    base: 'main',
    standing,
    readiness: null,
    failedTests: []
  }
}

const queued = (number: number, position: number, checks: ChecksProgress | null, estimatedMergeAt: number | null) =>
  row(number, { kind: 'queued', entry: { number, position, checks, estimatedMergeAt } })
const requested = (number: number) => row(number, { kind: 'requested', at: now - 1000 })
const open = (number: number) => row(number, { kind: 'not-queued' })
const draft = (number: number) => row(number, { kind: 'not-queued' }, 'draft')

function departed(number: number, repository: RepositoryRef = repo) {
  const standing = { kind: 'left' as const, at: now - 60_000, checksFailed: true, reason: 'checks failed', batchId: null, failedChecks: ['ci / test'], seen: false }
  return { ...row(number, standing, 'open', repository), standing }
}
const left409 = departed(409)
const left409b = departed(410)

const brokenInvoice: TestVerdict = { testId: 't-invoice', name: 'test_invoice_totals', health: 'broken', impact: null, quarantined: false }

/** One that was read holds an empty queue unless told otherwise. */
function repoStatus(key: string, status: RepositoryStatus, queue: WatchedRepository['queue'] = status === 'ok' ? readingOf() : null): WatchedRepository {
  const ref = parseRepositoryKey(key)
  assert.ok(ref)
  return { ref, status, readAt: now, dueAt: now, failures: 0, refusal: null, queue }
}

type Over = { rows?: TrackedPullRequest[]; others?: TrackedPullRequest[]; repositories?: WatchedRepository[]; dispatches?: FixDispatch[]; problems?: WatchState['problems'] }

const byKey = (rows: TrackedPullRequest[]) => Object.fromEntries(rows.map((r) => [pullRequestKey(r.ref), r]))
function state({ rows = [], others = [], repositories = [repoStatus('acme/api', 'ok')], dispatches = [], problems = [] }: Over = {}): WatchState {
  return { connected: true, repositories, tracking: { pullRequests: byKey(rows), lastSeenAt: {}, dispatches }, others: byKey(others), problems }
}

type Connected = Extract<Snapshot, { status: 'connected' }>

const connection: ConnectionState = { login: 'octo-dev', attempt: null }
/** In focus is, unless told otherwise, a workspace without a pull request. */
const located = (repository: RepositoryRef, workspace: FocusedRepository['workspace'] = { id: 'identity:ws-main', branch: 'main' }): FocusedRepository => ({ repository, defaultBranch: 'main', workspace })

function snapshotOf(watch: WatchState, { backlog = null, current = located(repo), merged = [] }: { backlog?: BacklogView | null; current?: CurrentRepository; merged?: QueueMerge[] } = {}): Connected {
  const snapshot = present({ watch, connection, settings: DEFAULT_SETTINGS, current, backlog, merged })
  assert.ok(snapshot.status === 'connected')
  return snapshot
}

/** What is shown of `current`, which has to be a repository. */
function shown(watch: WatchState, backlog: BacklogView | null = null, current: FocusedRepository = located(repo), merged: QueueMerge[] = []): RepositoryView {
  const { repository } = snapshotOf(watch, { backlog, current, merged })
  assert.ok(typeof repository === 'object')
  return repository
}

function testsOf(watch: WatchState, backlog: BacklogView | null = null) {
  const { tests } = shown(watch, backlog)
  assert.ok(tests)
  return tests
}

function view(availability: TestAvailability, over: Partial<BacklogView> = {}): BacklogView {
  return { repository: repo, availability, tests: [], truncated: { unhealthy: false, dormant: false, quarantined: false }, healthy: null, quarantineProblem: null, facts: new Map(), problem: null, ...over }
}

test('disconnected, the snapshot is that and why, if there is a reason', () => {
  const disconnected = (problems: WatchState['problems']) => present({ watch: { ...state({ repositories: [], problems }), connected: false }, connection: { login: null, attempt: null }, settings: DEFAULT_SETTINGS, current: undefined, backlog: null, merged: [] })
  assert.deepEqual(disconnected([]), { status: 'disconnected', notes: [], attempt: null })
  assert.deepEqual(disconnected([{ code: 'credential-rejected', detail: null }]), { status: 'disconnected', notes: ['Mergify rejected the token.'], attempt: null })
})

const kinds = (rows: PullRequestRow[]) => rows.map(({ number, kind }) => [number, kind])
const everyKind = [draft(422), draft(421), open(418), open(417), requested(420), queued(412, 2, null, null), queued(415, 1, null, null), left409b, left409, row(400, { kind: 'merged' }, 'merged'), row(401, { kind: 'not-queued' }, 'closed')]

test('pull requests come as those that left, are queued by position, requested, open and draft, then by number; one merged or closed is not shown', () => {
  assert.deepEqual(kinds(shown(state({ rows: everyKind })).pullRequests), [
    [409, 'left'],
    [410, 'left'],
    [415, 'queued'],
    [412, 'queued'],
    [420, 'requested'],
    [417, 'open'],
    [418, 'open'],
    [421, 'draft'],
    [422, 'draft']
  ])
})

test('the pull requests of others are shown apart, of the repository on show and only where there is a queue', () => {
  const others = [draft(431), open(430), queued(429, 3, null, null), row(428, { kind: 'merged' }), row(432, { kind: 'not-queued' }, 'open', webRepo)]
  const view = shown(state({ rows: [open(418)], others }))
  assert.deepEqual([kinds(view.pullRequests), kinds(view.others)], [[[418, 'open']], [[429, 'queued'], [430, 'open'], [431, 'draft']]])
  assert.deepEqual(shown(state({ others, repositories: [repoStatus('acme/api', 'no-queue')] })).others, [])
})

test('a place in the queue is not the user’s own for being listed among those of others', () => {
  const inQueue = readingOf({ number: 429, position: 1, checks: null, estimatedMergeAt: null })
  const { line } = shown(state({ others: [queued(429, 1, null, null)], repositories: [repoStatus('acme/api', 'ok', inQueue)] }))
  assert.deepEqual(line.map(({ isOwn }) => isOwn), [false])
})

const focusOn = (number: number, branch: string | null = BRANCHES[number] ?? `chore/task-${number}`) => located(repo, { id: `identity:ws-${number}`, branch })

test('the pull request of the focused workspace comes first, whatever its kind', () => {
  const { pullRequests } = shown(state({ rows: everyKind }), null, focusOn(421))
  assert.deepEqual(pullRequests.map(({ number }) => number), [421, 409, 410, 415, 412, 420, 417, 418, 422])
  assert.deepEqual(pullRequests.filter(({ isFocused }) => isFocused).map(({ number }) => number), [421])
})

test('a pull request that left does not count as focused once its workspace has moved on to another', () => {
  const next = { ...open(430), workspaceId: left409.workspaceId, branch: 'fix/other' }
  const focused = (branch: string) => shown(state({ rows: [left409, next] }), null, focusOn(409, branch)).pullRequests.flatMap(({ number, isFocused }) => (isFocused ? [number] : []))
  assert.deepEqual([focused('fix/other'), focused('fix/login-timeout'), focused('main')], [[430], [409], []])
})

test('a row tells what GitHub knows of the pull request, and leaves unknown what is not known', () => {
  const unknown = { ...open(417), title: '', updatedAt: null, checks: null }
  const [first, second] = shown(state({ rows: [{ ...open(418), readiness: 'waiting' }, unknown] })).pullRequests
  assert.deepEqual([first.title, first.updatedAt, first.checks], ['', null, null])
  assert.deepEqual(second, {
    key: 'acme/api#418',
    number: 418,
    title: 'Change 418',
    branch: 'chore/bump-deps',
    url: 'https://github.com/acme/api/pull/418',
    projectId: 'p-api',
    isFocused: false,
    kind: 'open',
    readiness: 'waiting',
    updatedAt: now - 418,
    checks: { passed: 3, failed: 0, running: 1 },
    progress: null,
    reason: null,
    tests: [],
    failedChecks: []
  })
})

test('a queued row holds its progress, one that left the reason', () => {
  const inFlight = queued(412, 1, { passed: 45, total: 67 }, now + 60_000)
  const { pullRequests } = shown(state({ rows: [inFlight, queued(415, 2, null, null), requested(420), departed(409), { ...left409b, standing: { ...left409b.standing, reason: null } }] }))
  assert.deepEqual(pullRequests.map((r) => [r.number, r.progress, r.reason]), [
    [409, null, 'checks failed'],
    [410, null, null],
    [412, { position: 1, checks: { passed: 45, total: 67 }, estimatedMergeAt: now + 60_000 }, null],
    [415, { position: 2, checks: null, estimatedMergeAt: null }, null],
    [420, null, null]
  ])
})

test('the reason a row holds is flattened but not cut', () => {
  const reason = `The check \`ci / test\`\nfailed ${'r'.repeat(200)}`
  assert.equal(shown(state({ rows: [{ ...left409, standing: { ...left409.standing, reason } }] })).pullRequests[0].reason, `The check ci / test failed ${'r'.repeat(200)}`)
})

test('a test holds its health and impact', () => {
  const { tests } = shown(state({ rows: [{ ...left409, failedTests: [flakyLogin, brokenInvoice] }] })).pullRequests[0]
  assert.deepEqual(tests.map(({ health, impact }) => [health, impact]), [['flaky', 'high'], ['broken', null]])
})

test('a failed row lists its tests, and offers Fix for flaky ones only', () => {
  const [left] = shown(state({ rows: [{ ...left409, failedTests: [flakyLogin, brokenInvoice, { ...flakyLogin, name: 'test_q', testId: 't-9', quarantined: true }] }] })).pullRequests
  assert.deepEqual(left.tests.map((t) => [t.testName, t.quarantined, t.canQuarantine, t.canFix]), [
    ['test_login_timeout', false, true, true],
    ['test_invoice_totals', false, true, false],
    ['test_q', true, false, true]
  ])
  // Tests are listed, so checks carry no action.
  assert.deepEqual(left.failedChecks.map((c) => [c.name, c.canFix]), [['ci / test', false]])
})

test('with no failed tests, a checks-failed row offers Fix per check; any other departure offers Requeue only', () => {
  const checks = (checksFailed: boolean) => shown(state({ rows: [{ ...left409, standing: { ...left409.standing, checksFailed } }] })).pullRequests[0].failedChecks
  assert.deepEqual(checks(true).map((c) => [c.key, c.canFix]), [['check:acme/api#409:ci / test', true]])
  assert.deepEqual(checks(false).map((c) => c.canFix), [false])
})

test('a failed row whose tests are not learnt yet lists none, and offers no Fix for its checks', () => {
  const [left] = shown(state({ rows: [{ ...left409, failedTests: null }] })).pullRequests
  assert.deepEqual([left.tests, left.failedChecks.map((c) => c.canFix)], [[], [false]])
})

const failedLogin = { ...left409, failedTests: [flakyLogin] }
const fixOf = (dispatch: FixDispatch, backlog: BacklogView | null = null) => shown(state({ rows: [failedLogin], dispatches: [dispatch] }), backlog).pullRequests[0].tests[0]
const mergedFix: FixDispatch = { ...dispatchLogin, workspace: 'gone', pullRequest: { number: 431, state: 'merged', mergedAt: 5000 } }
const failedAt = (lastFailureAt: number | null): TestFacts => ({
  profile: { failureRate: 0.1, successRate: 0.9, lastFailureAt, lastSuccessAt: null, file: null, functionName: null, framework: null, frameworkVersion: null, language: null },
  changes: [],
  failures: []
})

test('a target with an agent at work shows the attempt in place of the Fix offer', () => {
  const t = fixOf(dispatchLogin)
  assert.deepEqual([t.key, t.canFix, t.fix], ['test:acme/api:test_login_timeout', false, { stage: 'working', workspaceId: 'identity:ws-fix', at: dispatchLogin.at, pullRequest: null }])
})

test('a workspace whose agent did not start is not passed off as an agent at work', () => {
  assert.equal(fixOf({ ...dispatchLogin, agentStarted: false }).fix?.stage, 'not-started')
})

test('an attempt tells of its pull request, and no longer of a workspace that is gone', () => {
  const t = fixOf({ ...dispatchLogin, workspace: 'gone', pullRequest: { number: 431, state: 'open', mergedAt: null } })
  assert.deepEqual([t.canFix, t.fix], [false, { stage: 'open', workspaceId: null, at: dispatchLogin.at, pullRequest: { key: 'acme/api#431', number: 431, url: 'https://github.com/acme/api/pull/431', state: 'open', mergedAt: null } }])
})

test('another agent is offered once the attempt was given up, with what became of it', () => {
  const t = fixOf({ ...dispatchLogin, workspace: 'gone' })
  assert.deepEqual([t.canFix, t.fix?.stage], [true, 'abandoned'])
})

test('no other agent is offered for what is not offered a fix, though the attempt at it was given up', () => {
  const broken = { ...flakyLogin, health: 'broken' as const }
  const [t] = shown(state({ rows: [{ ...left409, failedTests: [broken] }], dispatches: [{ ...dispatchLogin, workspace: 'gone' }] })).pullRequests[0].tests
  assert.deepEqual([t.canFix, t.fix?.stage], [false, 'abandoned'])
})

test('a fix that merged is judged by when its test last failed, as the facts held for the repository tell', () => {
  const held = (facts: BacklogView['facts']) => view('available', { facts })
  const judged = (backlog: BacklogView | null) => {
    const { canFix, fix } = fixOf(mergedFix, backlog)
    return [fix?.stage, canFix]
  }
  assert.deepEqual(judged(held(new Map([['t-login', failedAt(5001)]]))), ['failed-again', true])
  assert.deepEqual(judged(held(new Map([['t-login', failedAt(5000)]]))), ['merged', false])
  assert.deepEqual(judged(held(new Map([['t-login', failedAt(null)]]))), ['merged', false])
  assert.deepEqual(judged(held(new Map([['t-login', 'unreadable']]))), ['merged', false])
  assert.deepEqual(judged(null), ['merged', false])
  assert.deepEqual(judged({ ...held(new Map([['t-login', failedAt(5001)]])), repository: webRepo }), ['merged', false])
})

test('in the list of tests too, another agent is offered once the test has failed after its fix merged', () => {
  const rows = (lastFailureAt: number) => testsOf(state({ dispatches: [mergedFix] }), view('available', { tests: [trackedLogin], facts: new Map([['t-login', failedAt(lastFailureAt)]]) })).rows
  assert.deepEqual(rows(5001).map(({ canFix, fix }) => [canFix, fix?.stage]), [[true, 'failed-again']])
  assert.deepEqual(rows(4000).map(({ canFix, fix }) => [canFix, fix?.stage]), [[false, 'merged']])
})

test('only the focused repository is shown, under its name', () => {
  const rows = [queued(412, 1, null, null), departed(409), row(77, { kind: 'queued', entry: { number: 77, position: 1, checks: null, estimatedMergeAt: null } }, 'open', webRepo), row(78, { kind: 'not-queued' }, 'open', webRepo)]
  const watch = state({ rows, repositories: [repoStatus('acme/api', 'ok'), repoStatus('acme/web', 'ok')] })
  const numbers = ({ name, pullRequests, unseenDepartures }: RepositoryView) => [name, pullRequests.map((r) => r.number), unseenDepartures]
  assert.deepEqual(numbers(shown(watch)), ['acme/api', [409, 412], 1])
  assert.deepEqual(numbers(shown(watch, null, located(webRepo))), ['acme/web', [77, 78], 0])
})

test('the view names the default branch, and the snapshot the other repositories with a queue', () => {
  const watch = state({ repositories: [repoStatus('acme/api', 'ok'), repoStatus('acme/web', 'ok'), repoStatus('acme/ops', 'no-queue')] })
  const snapshot = snapshotOf(watch)
  assert.deepEqual([shown(watch).defaultBranch, snapshot.login, snapshot.watching.map(({ name }) => name)], ['main', 'octo-dev', ['acme/web']])
  assert.deepEqual(snapshotOf(watch, { current: null }).watching.map(({ name }) => name), ['acme/api', 'acme/web'])
})

const attemptOf = (attempt: ConnectionState['attempt']) => {
  const snapshot = present({ watch: { ...state({ repositories: [] }), connected: false }, connection: { login: null, attempt }, settings: DEFAULT_SETTINGS, current: undefined, backlog: null, merged: [] })
  assert.ok(snapshot.status === 'disconnected')
  return snapshot.attempt
}

test('a connection under way is told by its step', () => {
  assert.deepEqual(attemptOf({ means: 'cli', step: 'account', refusal: null }), { means: 'cli', step: 'account', failure: null })
})

for (const [means, code, program, title, remedy, canRetry] of [
  ['cli', 'cli-not-logged-in', 'mergify', 'The mergify CLI is not logged in.', 'Run `mergify auth login` in a terminal, then try again.', true],
  ['cli', 'cli-missing', 'mergify', 'The mergify CLI was not found.', 'Install it and log in, or paste a token.', true],
  ['cli', 'credential-rejected', undefined, 'Mergify rejected the token.', 'Run `mergify auth login` in a terminal to log in again.', true],
  ['token', 'credential-rejected', undefined, 'Mergify rejected the token.', 'It may have expired or been revoked. Nothing was saved.', false],
  ['token', 'invalid-token', undefined, 'This is not a Mergify user token.', 'Personal tokens start with `mut_`.', false],
  ['token', 'unavailable', undefined, 'Mergify is not answering.', 'Nothing was saved.', true]
] as const) {
  test(`a connection by ${means} that stopped at ${code} says what to do`, () => {
    assert.deepEqual(attemptOf({ means, step: 'account', refusal: { code, detail: null, program } })?.failure, { title, remedy, canRetry })
  })
}

test('of the repositories that are not on show it tells their queue, and which pull requests are the user\'s', () => {
  const watch = state({ rows: [queued(412, 1, null, null), open(418)] })
  const [api] = snapshotOf(watch, { current: null }).watching
  assert.deepEqual([api.name, api.pullRequests.map(({ number, kind, isFocused }) => [number, kind, isFocused])], ['acme/api', [[412, 'queued', false], [418, 'open', false]]])
})

test('without a GitHub repository in focus, or while that is not known, no repository is shown', () => {
  const watch = state({ rows: [left409] })
  assert.deepEqual(snapshotOf(watch, { current: null }).repository, 'none')
  assert.deepEqual(present({ watch, connection, settings: DEFAULT_SETTINGS, current: undefined, backlog: null, merged: [] }), { status: 'connected', notes: [], login: 'octo-dev', watching: snapshotOf(watch, { current: null }).watching, settings: DEFAULT_SETTINGS, repository: 'unknown' })
})

test('a repository without a Mergify queue is no warning, and has neither pull requests to queue nor tests', () => {
  const problems = [{ code: 'no-merge-queue', detail: null, repository: repo } as const]
  const watch = state({ rows: [open(418)], repositories: [repoStatus('acme/api', 'no-queue')], problems })
  const { placeholder, pullRequests, line, pause, merged, tests } = shown(watch, view('available'), located(repo), [merge405])
  assert.deepEqual([snapshotOf(watch).notes, placeholder, pullRequests, line, pause, merged, tests], [[], 'no-queue', [], [], null, [], null])
})

test('a pull request that left stays on show though its repository has no Mergify queue any longer', () => {
  const { placeholder, pullRequests } = shown(state({ rows: [left409], repositories: [repoStatus('acme/api', 'no-queue')] }))
  assert.deepEqual([placeholder, pullRequests.map((r) => r.number)], ['no-queue', [409]])
})

test('a pull request is not said to be queued where there is no queue any longer', () => {
  const watch = state({ rows: [queued(412, 1, null, null)], repositories: [repoStatus('acme/api', 'no-queue')] })
  assert.deepEqual([shown(watch).pullRequests, presentStatusBar({ watch, current: located(repo) }).text], [[], 'No queue'])
})

test('a queue is only said to be empty once it has been read, whatever pull requests or problems are on show', () => {
  assert.deepEqual([shown(state()).placeholder, shown(state()).line], [null, []])
  const unread = state({ rows: [open(418)], repositories: [], problems: [{ code: 'host-unavailable', detail: null }] })
  assert.deepEqual([shown(unread).placeholder, shown(unread).tests], ['loading', null])
  for (const status of ['inaccessible', 'failing'] as const) assert.equal(shown(state({ repositories: [repoStatus('acme/api', status)] })).placeholder, 'unreadable')
})

const inLine = { entry: { number: 412, position: 1, checks: { passed: 45, total: 67 }, estimatedMergeAt: now + 60_000 }, title: 'Evict stale cache entries', url: 'https://github.com/acme/api/pull/412', author: 'octo-dev' }
const waitingInLine = { entry: { number: 700, position: 2, checks: null, estimatedMergeAt: null }, title: 'Export to CSV', url: 'https://github.com/acme/api/pull/700', author: 'hubot' }

test('the line holds the whole queue in order, and tells which places are of the user', () => {
  const repositories = [repoStatus('acme/api', 'ok', { places: [inLine, waitingInLine], batches: [], forming: [], pause: null })]
  const { line, pause, placeholder } = shown(state({ rows: [queued(412, 1, null, null)], repositories }))
  assert.deepEqual([pause, placeholder], [null, null])
  assert.deepEqual(line, [
    { key: 'acme/api#412', number: 412, title: 'Evict stale cache entries', url: 'https://github.com/acme/api/pull/412', author: 'octo-dev', isOwn: true, position: 1, estimatedMergeAt: now + 60_000 },
    { key: 'acme/api#700', number: 700, title: 'Export to CSV', url: 'https://github.com/acme/api/pull/700', author: 'hubot', isOwn: false, position: 2, estimatedMergeAt: null }
  ])
})

test('batches name their pull requests by key, down to the parts of a split one', () => {
  const checks = { passed: 1, total: 4, failed: 0 }
  const part = { stage: 'testing' as const, checks, pullRequests: [412], parts: [] }
  const reading = { places: [inLine, waitingInLine], batches: [{ ...part, stage: 'splitting' as const, parts: [part] }], forming: [{ pullRequests: [700], target: 5, startsBy: now }], pause: null }
  const { batches, forming } = shown(state({ repositories: [repoStatus('acme/api', 'ok', reading)] }))
  const row = { ...part, pullRequests: ['acme/api#412'] }
  assert.deepEqual([batches, forming], [[{ ...row, stage: 'splitting', parts: [row] }], [{ pullRequests: ['acme/api#700'], target: 5, startsBy: now }]])
})

test('a queue that cannot be read for now is shown as last read, with the note that says so', () => {
  const watch = state({ repositories: [repoStatus('acme/api', 'failing', { places: [inLine], batches: [], forming: [], pause: null })] })
  assert.deepEqual([shown(watch).line.length, shown(watch).placeholder, snapshotOf(watch).notes], [1, null, ['Mergify is not answering; retrying.']])
})

test('a paused queue says why, on one line, when there is a reason', () => {
  const pauseFor = (reason: string | null) => shown(state({ repositories: [repoStatus('acme/api', 'ok', { places: [], batches: [], forming: [], pause: { reason } })] })).pause
  assert.deepEqual([pauseFor('Release `1.2`\nin progress'), pauseFor(null), pauseFor(' ')], [{ reason: 'Release 1.2 in progress' }, { reason: null }, { reason: null }])
})

test('the latest merges are shown as held', () => {
  assert.deepEqual(shown(state(), null, located(repo), [merge405]).merged, [merge405])
})

test('notes tell of the focused repository and of problems of none in particular, each once, never of another repository', () => {
  const repositories = [repoStatus('acme/web', 'inaccessible'), repoStatus('acme/ops', 'no-queue'), repoStatus('acme/api', 'failing')]
  const problems: WatchState['problems'] = [
    { code: 'cli-missing', detail: null, program: 'gh' },
    { code: 'repository-inaccessible', detail: 'Not Found', repository: webRepo },
    { code: 'rate-limited', detail: null, repository: repo },
    { code: 'configuration-invalid', detail: null, repository: webRepo }
  ]
  const watch = state({ repositories, problems })
  const gh = 'The gh CLI was not found, so your pull requests cannot be found.'
  assert.deepEqual(snapshotOf(watch).notes, ['Mergify is not answering; retrying.', gh])
  assert.deepEqual(snapshotOf(watch, { current: located(webRepo) }).notes, ['This repository is not accessible with this token.', gh, 'The Mergify configuration of this repository is invalid.'])
  assert.deepEqual(snapshotOf(watch, { current: null }).notes, [gh])
})

test('a refusal from gh is shown though the note of the focused repository has the same code', () => {
  const watch = state({ repositories: [repoStatus('acme/api', 'failing')], problems: [{ code: 'unavailable', detail: null, program: 'gh' }] })
  assert.deepEqual(snapshotOf(watch).notes, ['Mergify is not answering; retrying.', 'The gh CLI did not answer as expected.'])
})

test('a host that does not answer is a note, and what is held stays on show', () => {
  const watch = state({ rows: [left409], problems: [{ code: 'host-unavailable', detail: null }] })
  assert.deepEqual([snapshotOf(watch).notes, shown(watch).pullRequests.length], [['Orca is not answering; retrying.'], 1])
})

const [trackedLogin] = trackedTests([testReading()], [])
const [trackedInvoice] = trackedTests([testReading({ testId: 't-invoice', name: 'test_invoice_totals', health: 'broken', impact: null })], [])

const NOT_LOADED = { isLoaded: false, note: null, figures: null, rows: [] }

test('the tests are offered until they are loaded, and one held for another repository is not shown', () => {
  assert.deepEqual(testsOf(state()), NOT_LOADED)
  assert.deepEqual(testsOf(state(), view('available', { repository: webRepo, tests: [trackedLogin] })), NOT_LOADED)
})

test('the backlog held for the focused repository is shown', () => {
  const tests = testsOf(state(), view('available', { tests: [trackedLogin, trackedInvoice], truncated: { unhealthy: true, dormant: false, quarantined: false } }))
  assert.deepEqual([tests.isLoaded, tests.note, tests.figures?.broken], [true, null, { count: 1, isMore: true }])
  assert.deepEqual(tests.rows.map((t) => [t.key, t.canQuarantine, t.canFix]), [
    ['test:acme/api:test_login_timeout', true, true],
    ['test:acme/api:test_invoice_totals', true, true]
  ])
})

test('a backlog without tests has figures, and no note', () => {
  const tests = testsOf(state(), view('available', { healthy: 1284 }))
  assert.deepEqual([tests.isLoaded, tests.note, tests.figures?.healthy, tests.rows], [true, null, 1284, []])
})

test('dormant tests, and healthy ones that are quarantined, are among the rows', () => {
  const tests = trackedTests([testReading({ health: 'dormant' })], [quarantined({ testId: 't-hook', name: 'test_webhook', health: 'healthy' })])
  assert.deepEqual(testsOf(state(), view('available', { tests })).rows.map(({ testName, canFix, canLift }) => [testName, canFix, canLift]), [['test_webhook', false, true], ['test_login_timeout', false, false]])
})

test('a backlog that could not be loaded says why, and has no rows', () => {
  const problem = { code: 'rate-limited', detail: null } as const
  assert.deepEqual(testsOf(state(), view('available', { problem })), { ...NOT_LOADED, note: describeRefusal(problem) })
})

for (const [availability, note] of [
  ['quarantine-not-in-plan', "Test Engine quarantine is not part of this organisation's Mergify plan."],
  ['test-engine-not-set-up', 'Test Engine is not set up for this repository.'],
  ['branch-not-tracked', "Mergify does not track tests on this repository's default branch."]
] as const) {
  test(`${availability} replaces the rows with one note`, () => {
    assert.deepEqual(testsOf(state(), view(availability)), { isLoaded: true, note, figures: null, rows: [] })
  })
}

test('quarantines that could not be read are told of, with the tests that were', () => {
  const inPlan = testsOf(state(), view('available', { tests: [trackedLogin], quarantineProblem: { code: 'write-role-required', detail: null } }))
  assert.deepEqual([inPlan.note, inPlan.rows[0].canQuarantine], [describeRefusal({ code: 'write-role-required', detail: null }), true])
  const notInPlan = testsOf(state(), view('available', { tests: [trackedLogin], quarantineProblem: { code: 'quarantine-not-in-plan', detail: 'Plan.' } }))
  assert.deepEqual([notInPlan.note, notInPlan.rows[0].canQuarantine, notInPlan.rows[0].canFix], ["Test Engine quarantine is not part of this organisation's Mergify plan.", false, true])
})

test("a 402 also hides Quarantine on that repository's failed rows, and on no other's", () => {
  const canQuarantine = (repository: RepositoryRef) => shown(state({ rows: [{ ...left409, failedTests: [flakyLogin] }] }), view('quarantine-not-in-plan', { repository })).pullRequests[0].tests[0].canQuarantine
  assert.deepEqual([canQuarantine(repo), canQuarantine(webRepo)], [false, true])
  const refused = view('available', { quarantineProblem: { code: 'quarantine-not-in-plan', detail: null } })
  assert.equal(shown(state({ rows: [{ ...left409, failedTests: [flakyLogin] }] }), refused).pullRequests[0].tests[0].canQuarantine, false)
})

test("a backlog's problem that a note already tells is not said again", () => {
  const told = [
    ['inaccessible', 'repository-inaccessible'],
    ['failing', 'rate-limited'],
    ['failing', 'unavailable']
  ] as const
  for (const [status, code] of told) {
    const tests = testsOf(state({ repositories: [repoStatus('acme/api', status)] }), view('available', { problem: { code, detail: null } }))
    assert.deepEqual(tests, NOT_LOADED)
  }
  const problem = { code: 'secrets-unavailable', detail: null } as const
  assert.deepEqual(testsOf(state({ problems: [problem] }), view('available', { problem })), NOT_LOADED)
})

test('tests that could not be read are told of before a plan without quarantine', () => {
  const problem = { code: 'secrets-unavailable', detail: null } as const
  assert.equal(testsOf(state(), view('available', { problem, quarantineProblem: { code: 'quarantine-not-in-plan', detail: null } })).note, describeRefusal(problem))
})

test('quarantines that could not be read for a reason that is already told are not told of again', () => {
  const quarantineProblem = { code: 'rate-limited', detail: null } as const
  assert.equal(testsOf(state({ repositories: [repoStatus('acme/api', 'failing')] }), view('available', { quarantineProblem })).note, null)
})

test("another repository's trouble, or a note that tells something else, leaves the backlog's problem in place", () => {
  const problem = { code: 'repository-inaccessible', detail: null } as const
  const watch = state({ repositories: [repoStatus('acme/ops', 'inaccessible'), repoStatus('acme/api', 'failing')] })
  assert.equal(testsOf(watch, view('available', { problem })).note, describeRefusal(problem))
})

const bar = (watch: WatchState, current: RepositoryRef | null = repo) => presentStatusBar({ watch, current: current && located(current) })
const TOOLTIP = 'Mergify: press to refresh'

test('the status bar shows the queue of the focused repository', () => {
  const inWeb = row(77, { kind: 'queued', entry: { number: 77, position: 3, checks: null, estimatedMergeAt: null } }, 'open', webRepo)
  const watch = state({ rows: [queued(415, 2, null, null), queued(412, 1, null, null), inWeb] })
  assert.deepEqual(bar(watch), { text: 'Queue 2 · #412 1st', tone: 'neutral', tooltip: TOOLTIP })
  assert.equal(bar(watch, webRepo).text, 'Queue 1 · #77 3rd')
  assert.equal(bar(state()).text, 'Queue 0')
})

test('the status bar says when there is no queue to show, and claims nothing of one that was not read', () => {
  assert.deepEqual(bar({ ...state(), connected: false }), { text: 'Not connected', tone: 'neutral', tooltip: 'Mergify: open the panel to connect' })
  assert.equal(bar(state(), null).text, 'No queue')
  assert.equal(bar(state({ repositories: [repoStatus('acme/api', 'no-queue')] })).text, 'No queue')
  assert.equal(presentStatusBar({ watch: state(), current: undefined }).text, 'Mergify')
  assert.equal(bar(state({ repositories: [] })).text, 'Mergify')
  assert.equal(bar(state({ repositories: [repoStatus('acme/api', 'failing')] })).text, 'Mergify')
})

test('an unseen departure comes first in the status bar, with its repository when that is not the focused one', () => {
  const queuedToo = queued(412, 1, null, null)
  assert.deepEqual(bar(state({ rows: [queuedToo, left409] })), { text: '#409 left the queue', tone: 'danger', tooltip: TOOLTIP })
  assert.equal(bar(state({ rows: [queuedToo, left409] }), webRepo).text, 'api#409 left the queue')
  assert.equal(bar(state({ rows: [left409] }), null).text, 'api#409 left the queue')
  assert.equal(bar(state({ rows: [{ ...left409, standing: { ...left409.standing, seen: true } }] })).tone, 'neutral')
})

test('several departures are counted, with their repositories unless all are of the focused one', () => {
  const rows = [left409, left409b]
  assert.equal(bar(state({ rows })).text, '2 left the queue')
  assert.equal(bar(state({ rows }), webRepo).text, '2 left the queue: api')
  assert.equal(bar(state({ rows: [...rows, departed(77, webRepo)] })).text, '3 left the queue: api, web')
})

test('a long repository name is cut so that the status bar still says what happened', () => {
  const long = { owner: 'acme', name: 'r'.repeat(100) }
  const one = bar(state({ rows: [departed(409, long)] })).text
  assert.equal(one.length, STATUS_TEXT_LIMIT)
  assert.ok(one.endsWith('r…#409 left the queue'))
  const several = bar(state({ rows: [departed(409, long), departed(410, long)] })).text
  assert.equal(several.length, STATUS_TEXT_LIMIT)
  assert.ok(several.startsWith('2 left the queue: r') && several.endsWith('…'))
})

test('notices', () => {
  assert.deepEqual(presentNotice({ kind: 'merged', pullRequest: ref412, branch: 'fix/cache-eviction' }), { title: '#412 merged', body: 'acme/api · fix/cache-eviction' })
  const left = (reason: string | null): Notice => ({ kind: 'left', pullRequest: ref409, branch: 'fix/login-timeout', reason })
  assert.deepEqual(presentNotice(left('The check `ci / test` failed')), { title: '#409 left the merge queue', body: 'The check ci / test failed' })
  assert.deepEqual(presentNotice(left(null)), { title: '#409 left the merge queue' })
  assert.deepEqual(presentNotice({ kind: 'cancelled', pullRequest: ref418, branch: 'chore/bump-deps' }), { title: 'Queue request for #418 was cancelled', body: 'Queue it again if it should still merge.' })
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
    'not-queued': true, 'draft-pull-request': true, 'pull-request-not-found': true, 'command-restricted': true, 'write-role-required': true, 'configuration-invalid': true,
    'quarantine-not-in-plan': true, 'test-engine-not-set-up': true, 'branch-not-tracked': true, 'already-quarantined': true, 'not-quarantined': true, 'ambiguous-test-name': true,
    'rate-limited': true, 'unavailable': true, 'unexpected-response': true, 'no-pull-request': true, 'no-workspace': true, 'no-project': true,
    'no-default-branch': true, 'duplicate-dispatch': true, 'setup-failed': true, 'brief-too-long': true, 'host-unavailable': true, 'unknown': true
  }
  const codes = Object.keys(every) as RefusalCode[]
  const sentences = codes.map((code) => describeRefusal({ code, detail: null }))
  assert.equal(new Set(sentences).size, codes.length)
  for (const s of sentences) assert.ok(s.length > 0 && s.endsWith('.'))
  assert.equal(describeRefusal({ code: 'not-queueable', detail: 'The pull request is closed.' }), 'Mergify cannot queue this pull request. The pull request is closed.')
  assert.deepEqual(toActionResult(ok(1)), { ok: true })
  assert.deepEqual(toActionResult(refuse('duplicate-dispatch')), { ok: false, message: 'This has already been sent to an agent.' })
})

test('a refusal from a command line tool names the tool', () => {
  assert.equal(describeRefusal({ code: 'cli-missing', detail: null, program: 'mergify' }), 'The mergify CLI was not found.')
  assert.equal(describeRefusal({ code: 'cli-not-logged-in', detail: null, program: 'gh' }), 'The gh CLI is not logged in.')
  assert.equal(describeRefusal({ code: 'unavailable', detail: null, program: 'gh' }), 'The gh CLI did not answer as expected.')
})

test('another repository that cannot be read for now stays, with what was read of it before if there is any', () => {
  const held = { places: [inLine], batches: [], forming: [], pause: null }
  const watch = state({ repositories: [repoStatus('acme/api', 'failing', held), repoStatus('acme/web', 'failing'), repoStatus('acme/ops', 'ok'), repoStatus('acme/docs', 'inaccessible')] })
  assert.deepEqual(snapshotOf(watch, { current: null }).watching.map(({ name, reading, line }) => [name, reading, line.length]), [['acme/api', 'outdated', 1], ['acme/web', 'none', 0], ['acme/ops', 'latest', 0]])
})
