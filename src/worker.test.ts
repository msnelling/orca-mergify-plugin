// Runs the whole worker over a mock Orca host, a scripted Mergify API and scripted command line tools.
import type { JsonValue } from 'orca'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { answered, type ExecScript, fakeExec } from './adapters/fake-exec.ts'
import { type FakeRoute, type FetchCall, fakeFetch } from './adapters/fake-fetch.ts'
import type { FetchLike } from './adapters/mergify-http.ts'
import { unavailable, workspaceRow } from './adapters/orca/mount.ts'
import type { RefusalCode, TrackingState } from './application/ports.ts'
import { DEFAULT_SETTINGS } from './application/settings.ts'
import { stored409Left, stored409LeftWithFlakyLogin, webProject, webRepo } from './application/watch-harness.ts'
import { describeRefusal } from './presentation/presenter.ts'
import type { RepositoryView, Snapshot } from './presentation/protocol.ts'
import * as main from './worker.ts'

const TOKEN = 'mut_test_0000'
const POLL_ACTIVE_MS = 30_000
const POLL_IDLE_MS = 300_000

const BRANCHES: Record<string, number> = { 'fix/cache-eviction': 412, 'chore/bump-deps': 418, 'fix/login-timeout': 409 }

/** Of another repository, which has no Mergify queue. */
const WEB_WORKSPACE = { ...workspaceRow({ id: 'identity:ws-web', name: 'web-cart', branch: 'feat/cart' }), projectId: webProject.id }

const WORKSPACES = [
  workspaceRow({ id: 'identity:ws-412', name: 'api-cache', branch: 'fix/cache-eviction' }),
  workspaceRow({ id: 'identity:ws-418', name: 'api-deps', branch: 'chore/bump-deps' }),
  workspaceRow({ id: 'identity:ws-409', name: 'api-timeout', branch: 'fix/login-timeout' }),
  WEB_WORKSPACE
]

const FLAKY_LOGIN = { test_id: 't-1', test_name: 'test_login_timeout', state: null, health_status: 'flaky', failed_executions_impact: 'high', pipeline_name: 'CI', job_name: 'unit', health_status_started_at: '2023-11-14T20:00:00Z' }
const quarantineOf = (id: string, branch: string) => ({
  id, test_id: 't-1', test_name: 'test_login_timeout', health_status: 'flaky', source: 'manual', reason: 'Times out', created_at: '2023-11-14T20:00:00Z',
  unquarantine_when_healthy: false, branch_name: branch, pipeline_name: null, job_name: null
})
const FACTS_LOGIN = {
  failure_ratio: 0.082, success_ratio: 0.918, last_failure_at: '2023-11-14T22:00:00Z', last_success_at: null, test_filepath: null,
  test_function_name: null, test_framework: null, test_framework_version: null, test_programming_language: null
}

type Boot = {
  secrets?: Record<string, string>
  storage?: { tracking: TrackingState }
  settings?: Record<string, JsonValue>
  /** Host answers that replace, or add to, the ones below. */
  results?: Record<string, unknown>
  /** The list id of the focused workspace. */
  focused?: string | null
  /** The numbers in the merge queue, looked at on each reading. */
  queued?: number[]
  /** The pull requests the queue has merged, by its event log. */
  merged?: number[]
  journalAnswers?: number
  /** What the command line tools answer, in place of the below. */
  exec?: ExecScript
  /** Mergify never answers. */
  hangFetch?: boolean
  statusAnswers?: number
  userAnswers?: number
}

function manualClock() {
  let now = 1_700_000_000_000
  const scheduled: { run: () => void; delayMs: number }[] = []
  const clock = {
    scheduled,
    cancelled: 0,
    now: () => now,
    advance: (ms: number) => {
      now += ms
    },
    schedule: (run: () => void, delayMs: number) => {
      scheduled.push({ run, delayMs })
      return () => {
        clock.cancelled += 1
      }
    }
  }
  return clock
}

const JOURNAL = '/orgs/acme/repositories/api/merge-queue/merge-journal'
const journalCommit = { merged_at: '2023-11-14T22:00:00Z', origin: 'queue', pull_requests: [{ number: 405, title: 'Change 405', html_url: 'https://github.com/acme/api/pull/405', author: { login: 'octo-dev' } }] }

function routes({ queued = [412], merged = [], statusAnswers = 200, userAnswers = 200, journalAnswers = 200 }: Boot): FakeRoute[] {
  const batchOf = (numbers: number[]) => ({
    estimated_merge_at: null,
    checks_summary: { passed: 45, total: 67 },
    pull_requests: numbers.map((number) => ({ number }))
  })
  const mergeEvent = (number: number) => ({
    received_at: '2023-11-14T22:13:20Z',
    pull_request: number,
    metadata: { reason: '', merged: true, dequeue_code: 'PR_MERGED', batch_id: null, unsuccessful_checks: [] }
  })
  return [
    ['GET', '/user', { status: userAnswers, body: { login: 'octo-dev' } }],
    ['GET', '/repos/acme/api/merge-queue/status', { status: statusAnswers, get body() { return { batches: [batchOf(queued)], waiting_pull_requests: [] } } }],
    ['GET', '/repos/acme/api/merge-queue/unqueued-pulls', { status: 200, body: { pull_requests: [{ number: 418, state: 'waiting_for_conditions' }] } }],
    ['GET', '/repos/acme/web/merge-queue/status', { status: 404, body: {} }],
    ['GET', '/repos/acme/api/logs', { status: 200, get body() { return { events: merged.map(mergeEvent) } } }],
    ['GET', JOURNAL, { status: journalAnswers, body: { commits: [journalCommit] } }],
    ['POST', '/repos/acme/api/merge-queue/pull/', { status: 202 }],
    ['GET', '/ci/acme/repositories/api/search/tests?health_status=dormant', { status: 200, body: { tests: [] } }],
    ['GET', '/ci/acme/repositories/api/test-states', { status: 200, body: { test_states: [quarantineOf('q-main', 'main'), quarantineOf('q-old', 'release')] } }],
    ['DELETE', '/ci/acme/repositories/api/test-states/', { status: 204 }],
    ['GET', '/ci/acme/repositories/api/tests/stats/healthy_tests', { status: 200, body: { value: 1284 } }],
    ['GET', '/ci/acme/repositories/api/search/tests', { status: 200, body: { tests: [FLAKY_LOGIN] } }],
    ['GET', '/ci/acme/repositories/api/tests/t-1/failures', { status: 200, body: { failures: [{ exception_type: 'TimeoutError', exception_message: 'login took 31s', failure_count: 14, last_failure_at: '2023-11-14T22:00:00Z' }] } }],
    ['GET', '/ci/acme/repositories/api/tests/t-1/health-transitions', { status: 200, body: { transitions: [] } }],
    ['GET', '/ci/acme/repositories/api/tests/t-1', { status: 200, body: FACTS_LOGIN }]
  ]
}

const hangingFetch = (): FetchLike & { calls: FetchCall[] } => Object.assign(() => new Promise<never>(() => {}), { calls: [] })

const pullRequestJson = (number: number, branch: string) => ({ number, state: 'OPEN', isDraft: false, headRefName: branch, baseRefName: 'main', url: `https://github.com/acme/api/pull/${number}` })

const commandLine: ExecScript = (file, args, { cwd }) => {
  if (file === 'orca') return answered({ ok: true, result: { tabs: [] } })
  if (file === 'mergify') return answered(`${TOKEN}\n`)
  if (args[0] === 'repo') return answered({ nameWithOwner: cwd === webProject.path ? 'acme/web' : 'acme/api', defaultBranchRef: { name: 'main' } })
  if (args[1] === 'list') return answered(args.includes('acme/api') && args.at(-1) === '--search=-author:@me -author:app/mergify sort:created-desc' ? [pullRequestJson(430, 'renovate/linter')] : [])
  const branch = args.at(-1) ?? ''
  const number = BRANCHES[branch]
  if (number === undefined) return { exitCode: 1, stdout: '', stderr: 'no pull requests found' }
  return answered(pullRequestJson(number, branch))
}

/** What Orca says of the focused workspace. */
function contextOf(id: string | null) {
  const row = WORKSPACES.find((workspace) => workspace.id === id)
  return row ? { workspaceId: row.id, branch: row.branch ?? '', displayName: row.name, terminals: [] } : null
}

async function boot(over: Boot = {}) {
  const { secrets = { 'mergify.token': TOKEN }, storage, settings, results, focused = 'identity:ws-418' } = over
  const clock = manualClock()
  const fetch = over.hangFetch ? hangingFetch() : fakeFetch(routes(over))
  const exec = fakeExec(over.exec ?? commandLine)
  const host = mockHost({
    secrets,
    storage,
    settings,
    results: {
      'workspace.list': { workspaces: WORKSPACES, truncated: false },
      'project.list': { projects: [{ id: 'p-api', name: 'api', kind: 'git', hostId: 'local', path: '/work/api' }, { ...webProject, name: 'web', kind: 'git', hostId: 'local' }], truncated: false },
      'workspace.readContext': contextOf(focused),
      'workspace.create': { workspaceId: 'identity:ws-fix' },
      'workspace.open': { opened: true },
      ...results
    }
  })
  const worker = await mountWorker({ default: (orca) => main.wire(orca, { fetch, execFile: exec, clock }), deactivate: main.deactivate }, { host })

  /** Waits until the worker has nothing left to do but wait for its timer. */
  async function settle(): Promise<void> {
    const activity = () => host.calls.length + fetch.calls.length + exec.calls.length + worker.posts.length + clock.scheduled.length
    let seen = activity()
    for (let quiet = 0; quiet < 5; ) {
      await new Promise((resolve) => setImmediate(resolve))
      const now = activity()
      quiet = now === seen ? quiet + 1 : 0
      seen = now
    }
  }
  async function focus(id: string | null): Promise<void> {
    host.respond('workspace.readContext', contextOf(id))
    await worker.emit('workspace.changed', { context: contextOf(id) })
    await settle()
  }
  const barUpdates = () => host.callsOf('statusBar.update') as { id: string; text: string; tone: string; tooltip: string }[]
  const notifications = () => host.callsOf('notifications.show') as { title: string; body?: string }[]
  return { worker, host, fetch, exec, clock, settle, focus, barUpdates, notifications }
}

/** The last snapshot posted to the panel; fails the test when it is not a connected one. */
function lastConnected({ worker }: Awaited<ReturnType<typeof boot>>): Extract<Snapshot, { status: 'connected' }> {
  const payload = worker.posts.at(-1)?.payload as Snapshot | undefined
  assert.ok(payload?.status === 'connected')
  return payload
}

/** The repository on show in a connected snapshot. */
function viewIn(snapshot: Snapshot | undefined): RepositoryView {
  assert.ok(snapshot?.status === 'connected' && typeof snapshot.repository === 'object')
  return snapshot.repository
}

/** The repository on show in the last snapshot posted. */
const lastShown = (b: Awaited<ReturnType<typeof boot>>): RepositoryView => viewIn(lastConnected(b))

const refused = (code: RefusalCode) => ({ ok: false, message: describeRefusal({ code, detail: null }) })

test('without a token start-up is inert: no network, no CLI, no workspace read, and the panel is told it is disconnected', async () => {
  const b = await boot({ secrets: {} })
  assert.deepEqual(await b.worker.request('state.get'), { status: 'disconnected', notes: [], attempt: null })
  await b.settle()
  assert.deepEqual([b.fetch.calls.length, b.exec.calls.length, b.host.callsOf('workspace.list').length], [0, 0, 0])
  assert.deepEqual(b.worker.posts.at(-1), { event: 'state.changed', payload: { status: 'disconnected', notes: [], attempt: null } })
  assert.deepEqual(b.worker.refusals, [])
  await b.worker.deactivate()
})

test('the real activate is inert too, on a host that answers nothing, and deactivate stops its timer', async () => {
  // A timer left running would keep the test process from ending.
  const worker = await mountWorker(main, { host: mockHost({}) })
  assert.deepEqual(await worker.request('state.get'), { status: 'disconnected', notes: [], attempt: null })
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('with a token the first refresh posts the snapshot and sets the status bar', async () => {
  const b = await boot()
  await b.settle()
  assert.deepEqual(b.worker.posts.at(-1), { event: 'state.changed', payload: await b.worker.request('state.get') })
  assert.deepEqual(b.barUpdates().at(-1), { id: 'queue', text: 'Queue 1 · #412 1st', tone: 'neutral', tooltip: 'Mergify: press to refresh' })
  await b.worker.deactivate()
})

test('state.get answers from what is held, without waiting on Mergify', async () => {
  const b = await boot({ hangFetch: true })
  assert.equal((await b.worker.request('state.get')).status, 'connected')
  await b.worker.deactivate()
})

test('state.get is the seen signal: the danger tone clears once the panel has asked', async () => {
  const b = await boot({ storage: { tracking: stored409Left } })
  await b.settle()
  assert.equal(b.barUpdates().at(-1)?.tone, 'danger')
  await b.worker.request('state.get')
  assert.equal(b.barUpdates().at(-1)?.tone, 'neutral')
  await b.worker.deactivate()
})

test('state.get still answers when what was tracked cannot be read', async () => {
  const b = await boot({ results: { 'storage.get': unavailable } })
  assert.equal((await b.worker.request('state.get')).status, 'connected')
  await b.worker.deactivate()
})

test('a token that cannot be read shows what is stored with the reason, not the way to connect, and is tried again', async () => {
  const b = await boot({ storage: { tracking: stored409Left }, results: { 'secrets.get': unavailable } })
  await b.settle()
  const shown = await b.worker.request('state.get')
  assert.ok(shown.status === 'connected')
  assert.deepEqual([viewIn(shown).pullRequests.map(({ number }) => number), shown.notes], [[409], ['Orca cannot reach its secret storage.']])
  assert.deepEqual(lastShown(b).pullRequests.map(({ number }) => number), [409])
  assert.equal(b.clock.scheduled.at(-1)?.delayMs, 60_000)
  assert.equal(b.fetch.calls.length, 0)
  await b.worker.deactivate()
})

test('a token that cannot be read back right after connecting or disconnecting does not undo either on screen', async () => {
  let read: () => { value: string | null } = () => ({ value: null })
  const b = await boot({ results: { 'secrets.get': () => read() } })
  await b.settle()
  const notes = ['Orca cannot reach its secret storage.']
  read = unavailable
  assert.deepEqual(await b.worker.request('connection.saveToken', { token: TOKEN }), { ok: true })
  await b.settle()
  assert.deepEqual(lastConnected(b).notes, notes)
  read = () => ({ value: TOKEN })
  await b.worker.command('refresh')
  assert.deepEqual(lastShown(b).line.map(({ number }) => number), [412])
  read = unavailable
  await b.worker.command('disconnect')
  await b.settle()
  assert.deepEqual(b.worker.posts.at(-1)?.payload, { status: 'disconnected', notes, attempt: null })
  await b.worker.deactivate()
})

test('the poll timer follows the watch: active while a pull request is queued, rescheduled after each tick, cancelled on deactivate', async () => {
  const b = await boot()
  await b.settle()
  assert.equal(b.clock.scheduled.at(-1)?.delayMs, POLL_ACTIVE_MS)
  const reads = b.fetch.calls.length
  const timers = b.clock.scheduled.length
  b.clock.advance(POLL_ACTIVE_MS)
  b.clock.scheduled.at(-1)?.run()
  await b.settle()
  assert.ok(b.fetch.calls.length > reads)
  assert.equal(b.clock.scheduled.length, timers + 1)
  assert.equal(b.clock.scheduled.at(-1)?.delayMs, POLL_ACTIVE_MS)
  await b.worker.deactivate()
  assert.equal(b.clock.cancelled, b.clock.scheduled.length)
})

test('a pull request queued between two idle polls is followed at the active interval', async () => {
  const b = await boot({ queued: [] })
  await b.settle()
  assert.equal(b.clock.scheduled.at(-1)?.delayMs, POLL_IDLE_MS)
  await b.worker.request('queue.add', { pullRequest: 'acme/api#418' })
  assert.equal(b.clock.scheduled.at(-1)?.delayMs, POLL_ACTIVE_MS)
  assert.equal(b.clock.cancelled, b.clock.scheduled.length - 1)
  await b.worker.deactivate()
})

test('a refresh that ends after deactivate starts no timer and posts nothing', async () => {
  const b = await boot()
  await b.settle()
  const before = [b.clock.scheduled.length, b.worker.posts.length]
  const refresh = b.worker.command('refresh')
  await b.worker.deactivate()
  await refresh
  assert.deepEqual(b.worker.logs, [])
  await b.settle()
  assert.deepEqual([b.clock.scheduled.length, b.worker.posts.length], before)
  assert.equal(b.clock.cancelled, b.clock.scheduled.length)
})

test('the Queue command acts on the focused workspace and reports by notification, returning nothing', async () => {
  const b = await boot({ focused: 'identity:ws-418' })
  await b.settle()
  assert.equal(await b.worker.command('queue'), undefined)
  assert.ok(b.fetch.calls.some((c) => c.method === 'POST' && c.url.endsWith('/merge-queue/pull/418/queue')))
  assert.deepEqual(b.notifications().at(-1), { title: 'Queue requested for #418' })
  await b.worker.deactivate()
})

test('a refused command notifies with the reason and does not throw', async () => {
  const b = await boot({ focused: null })
  await b.settle()
  await b.worker.command('dequeue')
  assert.deepEqual(b.notifications().at(-1), { title: 'Could not dequeue', body: 'No workspace is focused.' })
  await b.worker.deactivate()
})

test('a command that fails unexpectedly says so too', async () => {
  const b = await boot({ results: { 'storage.get': unavailable } })
  await b.settle()
  assert.equal(await b.worker.command('queue'), undefined)
  assert.deepEqual(b.notifications().at(-1), { title: 'Could not queue', body: 'Something went wrong.' })
  assert.ok(!b.fetch.calls.some((c) => c.method === 'POST'))
  await b.worker.deactivate()
})

test('the Refresh command forces a full refresh; Disconnect clears the token and what was tracked', async () => {
  const b = await boot()
  await b.settle()
  const before = b.exec.calls.length
  assert.equal(await b.worker.command('refresh'), undefined)
  assert.ok(b.exec.calls.length > before)
  assert.equal(await b.worker.command('disconnect'), undefined)
  assert.deepEqual(b.host.data().secrets, {})
  assert.deepEqual(b.host.data().storage, { tracking: { pullRequests: {}, lastSeenAt: {}, dispatches: [] } })
  assert.deepEqual(await b.worker.request('state.get'), { status: 'disconnected', notes: [], attempt: null })
  await b.worker.deactivate()
})

test('Disconnect that cannot delete the token says so and stays connected', async () => {
  const b = await boot({ results: { 'secrets.delete': unavailable } })
  await b.settle()
  assert.equal(await b.worker.command('disconnect'), undefined)
  assert.equal(b.notifications().at(-1)?.title, 'Could not disconnect')
  assert.equal((await b.worker.request('state.get')).status, 'connected')
  await b.worker.deactivate()
})

test('a tick that fails is rescheduled with a backoff, and what was tracked survives it', async () => {
  const b = await boot({ storage: { tracking: stored409Left }, results: { 'workspace.list': unavailable } })
  await b.settle()
  assert.equal(b.clock.scheduled.at(-1)?.delayMs, 60_000)
  assert.deepEqual(b.host.data().storage, { tracking: stored409Left })
  await b.worker.deactivate()
})

test('panel requests reach their use cases and answer with a typed result', async () => {
  const b = await boot()
  await b.settle()
  assert.deepEqual(await b.worker.request('queue.add', { pullRequest: 'acme/api#418' }), { ok: true })
  assert.deepEqual(await b.worker.request('queue.add', { pullRequest: 'acme/api#999' }), refused('no-pull-request'))
  assert.deepEqual(await b.worker.request('queue.remove', { pullRequest: 'acme/api#412' }), { ok: true })
  assert.deepEqual(await b.worker.request('departure.dismiss', { pullRequest: 'acme/api#999' }), refused('no-pull-request'))
  assert.deepEqual(await b.worker.request('backlog.select', { repository: 'not a repository' }), refused('unknown'))
  assert.deepEqual(await b.worker.request('test.quarantine', { repository: 'not a repository', testName: 'test_login_timeout' }), refused('unknown'))
  for (const name of ['test.lift', 'test.read'] as const) assert.deepEqual(await b.worker.request(name, { repository: 'not a repository', testId: 't-1' }), refused('unknown'))
  assert.deepEqual(await b.worker.request('fix.dispatch', { kind: 'check', pullRequest: 'acme/api#999', checkName: 'ci / test', projectId: null }), refused('no-pull-request'))
  assert.deepEqual(await b.worker.request('fix.open', { workspaceId: 'identity:ws-412' }), { ok: true })
  assert.deepEqual(b.host.callsOf('workspace.open'), [{ workspaceId: 'identity:ws-412' }])
  await b.worker.deactivate()
})

test('a dismissed departure whose workspace is gone is nowhere in the next post, and the refresh that ran reschedules the poll', async () => {
  const others = WORKSPACES.filter(({ id }) => id !== 'identity:ws-409')
  const b = await boot({ storage: { tracking: stored409Left }, results: { 'workspace.list': { workspaces: others, truncated: false } } })
  await b.settle()
  const timers = b.clock.scheduled.length
  assert.deepEqual(await b.worker.request('departure.dismiss', { pullRequest: 'acme/api#409' }), { ok: true })
  assert.deepEqual(lastShown(b).pullRequests.map(({ number, kind }) => [number, kind]), [[418, 'open'], [412, 'queued']])
  assert.equal(b.clock.scheduled.length, timers + 1)
  assert.equal(b.clock.cancelled, timers)
  await b.worker.deactivate()
})

test('the backlog of the repository on show is posted once it has loaded, comes back with that repository, and is forgotten on disconnect', async () => {
  const b = await boot()
  await b.settle()
  const tests = () => lastShown(b).tests
  const notLoaded = { isLoaded: false, note: null, figures: null, rows: [] }
  assert.deepEqual(tests(), notLoaded)
  assert.deepEqual(await b.worker.request('backlog.select', { repository: 'acme/api' }), { ok: true })
  const loaded = tests()
  assert.deepEqual(loaded?.rows.map(({ testName }) => testName), ['test_login_timeout'])
  await b.focus(WEB_WORKSPACE.id)
  await b.focus('identity:ws-412')
  assert.deepEqual(tests(), loaded)
  await b.worker.command('disconnect')
  await b.worker.request('connection.saveToken', { token: TOKEN })
  await b.settle()
  assert.deepEqual(tests(), notLoaded)
  await b.worker.deactivate()
})

test('what is known of a test is posted once it is asked for', async () => {
  const b = await boot()
  await b.settle()
  await b.worker.request('backlog.select', { repository: 'acme/api' })
  assert.equal(lastShown(b).tests?.rows[0].facts, null)
  assert.deepEqual(await b.worker.request('test.read', { repository: 'acme/api', testId: 't-1' }), { ok: true })
  const facts = lastShown(b).tests?.rows[0].facts
  assert.ok(facts && facts !== 'unreadable')
  assert.deepEqual([facts.failureRate, facts.failure?.type], [0.082, 'TimeoutError'])
  await b.worker.deactivate()
})

test('lifting removes the quarantines Mergify lists for the test on the default branch, and no other', async () => {
  const b = await boot()
  await b.settle()
  await b.worker.request('backlog.select', { repository: 'acme/api' })
  const deleted = () => b.fetch.calls.filter(({ method }) => method === 'DELETE').map(({ url }) => url.split('/').at(-1))
  assert.deepEqual([lastShown(b).tests?.rows[0].quarantines.length, deleted()], [1, []])
  assert.deepEqual(await b.worker.request('test.lift', { repository: 'acme/api', testId: 't-1' }), { ok: true })
  assert.deepEqual(deleted(), ['q-main'])
  await b.worker.deactivate()
})

test('focusing a workspace of another repository shows that one from what is held: nothing is asked of Mergify or gh', async () => {
  const b = await boot()
  await b.settle()
  assert.deepEqual([lastShown(b).name, lastShown(b).line.map(({ number }) => number)], ['acme/api', [412]])
  const asked = () => [b.fetch.calls.length, b.exec.calls.length]
  const before = asked()
  await b.focus(WEB_WORKSPACE.id)
  assert.deepEqual([lastShown(b).name, lastShown(b).placeholder, lastConnected(b).notes], ['acme/web', 'no-queue', []])
  assert.equal(b.barUpdates().at(-1)?.text, 'No queue')
  await b.focus(null)
  assert.equal(lastConnected(b).repository, 'none')
  await b.focus('identity:ws-412')
  assert.equal(lastShown(b).name, 'acme/api')
  assert.deepEqual(asked(), before)
  await b.worker.deactivate()
})

test('focusing another workspace of the same repository posts which pull request is in focus, and asks nobody anything', async () => {
  const b = await boot()
  await b.settle()
  const focused = () => lastShown(b).pullRequests.flatMap(({ number, isFocused }) => (isFocused ? [number] : []))
  assert.deepEqual(focused(), [418])
  const asked = () => [b.fetch.calls.length, b.exec.calls.length, b.clock.scheduled.length]
  const before = asked()
  b.clock.advance(3_600_000)
  await b.focus('identity:ws-412')
  assert.deepEqual([focused(), lastShown(b).pullRequests[0].number], [[412], 412])
  assert.deepEqual(asked(), before)
  await b.worker.deactivate()
})

const pullRequestLookups = (b: Awaited<ReturnType<typeof boot>>) => b.exec.calls.filter(({ args }) => args[1] === 'view' && args[0] === 'pr').map(({ args }) => args.at(-1)).sort()
const listings = (b: Awaited<ReturnType<typeof boot>>) => b.exec.calls.filter(({ args }) => args[1] === 'list').length

test('a repository that comes into focus is shown as held, then with what gh says of its pull requests now', async () => {
  const b = await boot({ focused: WEB_WORKSPACE.id })
  await b.settle()
  const before = pullRequestLookups(b).length
  b.clock.advance(60_000)
  b.clock.scheduled.at(-1)?.run()
  await b.settle()
  assert.equal(pullRequestLookups(b).length, before)
  const posts = b.worker.posts.length
  await b.focus('identity:ws-418')
  assert.equal(viewIn(b.worker.posts[posts].payload as Snapshot).name, 'acme/api')
  assert.equal(pullRequestLookups(b).length, before + 3)
  await b.worker.deactivate()
})

test('polls ask gh about the pull requests of the focused repository once a minute, not about every workspace', async () => {
  const b = await boot()
  await b.settle()
  const started = pullRequestLookups(b)
  assert.deepEqual([started.length, listings(b)], [WORKSPACES.length, 2])
  const counts: number[][] = []
  for (let tick = 0; tick < 4; tick += 1) {
    b.clock.advance(POLL_ACTIVE_MS)
    b.clock.scheduled.at(-1)?.run()
    await b.settle()
    counts.push([pullRequestLookups(b).length - started.length, listings(b) - 2])
  }
  assert.deepEqual(counts, [[0, 0], [3, 1], [3, 1], [6, 2]])
  await b.worker.deactivate()
})

const journalReads = (b: Awaited<ReturnType<typeof boot>>) => b.fetch.calls.filter(({ url }) => url.includes(JOURNAL)).length

async function tick(b: Awaited<ReturnType<typeof boot>>): Promise<void> {
  b.clock.advance(POLL_IDLE_MS)
  b.clock.scheduled.at(-1)?.run()
  await b.settle()
}

test('the latest merges of the focused repository are posted, and read again by a full refresh and after a merge there, not by a poll', async () => {
  const queued = [412]
  const merged: number[] = []
  const b = await boot({ queued, merged })
  await b.settle()
  assert.deepEqual([journalReads(b), lastShown(b).merged.map(({ number }) => number)], [1, [405]])
  await tick(b)
  assert.equal(journalReads(b), 1)
  await b.worker.command('refresh')
  await b.settle()
  assert.equal(journalReads(b), 2)
  merged.push(...queued.splice(0))
  await tick(b)
  assert.deepEqual([b.notifications().at(-1)?.title, journalReads(b)], ['#412 merged', 3])
  await tick(b)
  assert.equal(journalReads(b), 3)
  await b.worker.deactivate()
})

test('merges are read for a repository with a queue only, once it is in focus', async () => {
  const b = await boot({ focused: WEB_WORKSPACE.id })
  await b.settle()
  await b.worker.command('refresh')
  await b.settle()
  assert.ok(!b.fetch.calls.some(({ url }) => url.includes('merge-journal')))
  await b.focus('identity:ws-412')
  assert.deepEqual([journalReads(b), lastShown(b).merged.length], [1, 1])
  await b.worker.deactivate()
})

test('the merges read for one account are not shown to the next', async () => {
  const b = await boot()
  await b.settle()
  await b.worker.command('disconnect')
  const before = b.worker.posts.length
  await b.worker.request('connection.saveToken', { token: TOKEN })
  await b.settle()
  const views = b.worker.posts.slice(before).flatMap(({ payload }) => {
    const snapshot = payload as Snapshot
    return snapshot.status === 'connected' && typeof snapshot.repository === 'object' ? [snapshot.repository.merged.length] : []
  })
  assert.deepEqual([views[0], views.at(-1)], [0, 1])
  await b.worker.deactivate()
})

test('Mergify refusing to tell what was merged is nowhere a problem, whatever the reason', async () => {
  for (const journalAnswers of [401, 403, 404, 429, 500]) {
    const b = await boot({ journalAnswers, userAnswers: 401 })
    await b.settle()
    assert.deepEqual([journalReads(b), lastConnected(b).notes, lastShown(b).merged, b.notifications(), b.worker.logs], [1, [], [], [], []])
    assert.equal(b.clock.scheduled.at(-1)?.delayMs, POLL_ACTIVE_MS)
    await tick(b)
    assert.equal(journalReads(b), 1)
    assert.deepEqual(b.host.data().secrets, { 'mergify.token': TOKEN })
    await b.worker.deactivate()
  }
})

test('state.get leaves the departure of a repository that is not on show unseen', async () => {
  const b = await boot({ storage: { tracking: stored409Left }, focused: WEB_WORKSPACE.id })
  await b.settle()
  assert.equal(viewIn(await b.worker.request('state.get')).name, `${webRepo.owner}/${webRepo.name}`)
  assert.deepEqual([b.barUpdates().at(-1)?.text, b.barUpdates().at(-1)?.tone], ['api#409 left the queue', 'danger'])
  await b.focus('identity:ws-409')
  assert.equal(b.barUpdates().at(-1)?.text, '#409 left the queue')
  await b.worker.request('state.get')
  assert.equal(b.barUpdates().at(-1)?.tone, 'neutral')
  await b.worker.deactivate()
})

test('a repository that could not be looked up when it was focused is looked up again by the next refresh, even one that fails', async () => {
  const b = await boot({ results: { 'workspace.readContext': unavailable, 'storage.get': unavailable } })
  await b.settle()
  assert.equal(lastConnected(b).repository, 'unknown')
  b.host.respond('workspace.readContext', contextOf('identity:ws-418'))
  b.clock.scheduled.at(-1)?.run()
  await b.settle()
  assert.equal(lastShown(b).name, 'acme/api')
  await b.worker.deactivate()
})

test('one press of Refresh is enough to show a checkout that has been given a remote on GitHub since', async () => {
  let hasRemote = false
  const exec: ExecScript = (file, args, options) => (args[0] === 'repo' && !hasRemote ? { exitCode: 1, stdout: '', stderr: 'no git remotes found' } : commandLine(file, args, options))
  const b = await boot({ exec })
  await b.settle()
  assert.equal(lastConnected(b).repository, 'none')
  hasRemote = true
  await b.worker.request('state.refresh')
  await b.settle()
  assert.equal(lastShown(b).name, 'acme/api')
  await b.worker.deactivate()
})

test('the queue is read also while Orca does not say which workspace is focused', async () => {
  const b = await boot({ results: { 'workspace.readContext': unavailable } })
  await b.settle()
  assert.ok(b.fetch.calls.some(({ url }) => url.includes('/repos/acme/api/merge-queue/status')))
  await b.worker.deactivate()
})

test('connecting from the panel verifies, stores in secrets only, and the panel becomes connected', async () => {
  const b = await boot({ secrets: {} })
  assert.deepEqual(await b.worker.request('connection.saveToken', { token: TOKEN }), { ok: true })
  await b.settle()
  assert.ok(b.fetch.calls.some((c) => c.url.endsWith('/user')))
  assert.deepEqual(b.host.data().secrets, { 'mergify.token': TOKEN, 'mergify.login': 'octo-dev' })
  assert.equal((await b.worker.request('state.get')).status, 'connected')
  await b.worker.deactivate()
})

test('the panel hears of each step of connecting, then who is signed in while the first refresh runs', async () => {
  const b = await boot({ secrets: {} })
  await b.settle()
  const before = b.worker.posts.length
  await b.worker.request('connection.useCli')
  const told = b.worker.posts.slice(before).map(({ payload }) => payload as Snapshot)
  assert.deepEqual(told.slice(0, 2).map((s) => s.status === 'disconnected' && s.attempt?.step), ['credential', 'account'])
  assert.deepEqual(told[2], { status: 'connected', notes: [], login: 'octo-dev', watching: [], settings: DEFAULT_SETTINGS, repository: 'unknown' })
  await b.settle()
  assert.equal(lastShown(b).name, 'acme/api')
  await b.worker.deactivate()
})

test('a refused connection stays on show with its remedy until it is abandoned', async () => {
  const b = await boot({ secrets: {}, userAnswers: 401 })
  await b.worker.request('connection.useCli')
  const answered = await b.worker.request('state.get')
  assert.ok(answered.status === 'disconnected' && answered.attempt?.failure)
  assert.deepEqual(await b.worker.request('connection.abandon'), { ok: true })
  assert.deepEqual(await b.worker.request('state.get'), { status: 'disconnected', notes: [], attempt: null })
  await b.worker.deactivate()
})

test('the panel can disconnect', async () => {
  const b = await boot()
  await b.settle()
  assert.deepEqual(await b.worker.request('connection.disconnect'), { ok: true })
  assert.deepEqual(b.host.data().secrets, {})
  assert.deepEqual(b.worker.posts.at(-1)?.payload, { status: 'disconnected', notes: [], attempt: null })
  await b.worker.deactivate()
})

test('Mergify rejecting the stored token disconnects, says why in the panel and once by notification, until the user disconnects', async () => {
  const b = await boot({ statusAnswers: 401, userAnswers: 401 })
  await b.settle()
  assert.deepEqual(b.host.data().secrets, {})
  assert.deepEqual(b.worker.posts.at(-1)?.payload, { status: 'disconnected', notes: ['Mergify rejected the token.'], attempt: null })
  assert.deepEqual(b.notifications(), [{ title: 'Disconnected from Mergify', body: 'Mergify rejected the token.' }])
  await b.worker.command('refresh')
  assert.deepEqual(await b.worker.request('state.get'), { status: 'disconnected', notes: ['Mergify rejected the token.'], attempt: null })
  await b.worker.command('disconnect')
  await b.settle()
  assert.deepEqual(b.worker.posts.at(-1)?.payload, { status: 'disconnected', notes: [], attempt: null })
  assert.equal(b.notifications().length, 1)
  await b.worker.deactivate()
})

test('once Mergify has rejected the token no command asks with it, even when it could not be deleted', async () => {
  const b = await boot({ storage: { tracking: stored409Left }, statusAnswers: 401, userAnswers: 401, focused: 'identity:ws-409', results: { 'secrets.delete': unavailable } })
  await b.settle()
  assert.deepEqual(b.worker.posts.at(-1)?.payload, { status: 'disconnected', notes: ['Mergify rejected the token.'], attempt: null })
  await b.worker.command('queue')
  assert.ok(!b.fetch.calls.some((c) => c.method === 'POST'))
  await b.worker.deactivate()
})

test('a token rejected while the user is connecting is answered in the panel, not by notification', async () => {
  const b = await boot({ secrets: {}, userAnswers: 401 })
  assert.deepEqual(await b.worker.request('connection.saveToken', { token: TOKEN }), refused('credential-rejected'))
  await b.settle()
  assert.deepEqual(b.notifications(), [])
  await b.worker.deactivate()
})

test('a workspace event triggers a full refresh', async () => {
  const b = await boot()
  await b.settle()
  const before = b.exec.calls.length
  await b.worker.emit('workspace.created', { workspaceId: 'raw-ws-9', workspaceListId: 'identity:ws-9', kind: 'worktree', path: '/work/api-new', branch: 'feat/new' })
  await b.settle()
  assert.ok(b.exec.calls.length > before)
  await b.worker.deactivate()
})

test('fix dispatch creates one workspace with the settings agent and a brief, and is kept though Orca does not list it yet; Clear forgets it', async () => {
  const b = await boot({ storage: { tracking: stored409LeftWithFlakyLogin }, settings: { fixAgent: 'codex' } })
  await b.settle()
  const answer = await b.worker.request('fix.dispatch', { kind: 'test', repository: 'acme/api', testName: 'test_login_timeout', testId: 't-1', projectId: 'p-api' })
  assert.deepEqual(answer, { ok: true })
  const created = b.host.callsOf('workspace.create') as { agent: string; baseBranch: string; prompt: string }[]
  assert.deepEqual([created.length, created[0].agent, created[0].baseBranch], [1, 'codex', 'main'])
  for (const part of ['test_login_timeout', '8.2%', 'TimeoutError']) assert.ok(created[0].prompt.includes(part), part)
  const dispatched = () => (b.host.data().storage.tracking as TrackingState).dispatches.map(({ key }) => key)
  assert.deepEqual(dispatched(), ['test:acme/api:test_login_timeout'])
  assert.deepEqual(await b.worker.request('fix.clear', { key: 'test:acme/api:test_login_timeout' }), { ok: true })
  assert.deepEqual(dispatched(), [])
  await b.worker.deactivate()
})

test('a failing check is dispatched at by the pull request it is tracked under', async () => {
  const b = await boot({ storage: { tracking: stored409Left } })
  await b.settle()
  assert.deepEqual(await b.worker.request('fix.dispatch', { kind: 'check', pullRequest: 'acme/api#409', checkName: 'ci / test', projectId: null }), { ok: true })
  const [created] = b.host.callsOf('workspace.create') as { prompt: string }[]
  assert.ok(created.prompt.includes('pull request #409 of acme/api'))
  await b.worker.deactivate()
})

test('with the setting for it the pull requests of others are shown, and one that is queued becomes one of the user', async () => {
  const b = await boot()
  await b.settle()
  const numbers = async () => {
    const { pullRequests, others } = viewIn((await b.worker.request('state.get')) as Snapshot)
    return { own: pullRequests.map(({ number }) => number).includes(430), others: others.map(({ number }) => number) }
  }
  assert.deepEqual(await numbers(), { own: false, others: [] })
  await b.worker.request('settings.change', { key: 'showPullRequestsFrom', value: 'everyone' })
  await b.settle()
  assert.deepEqual(await numbers(), { own: false, others: [430] })
  assert.deepEqual(await b.worker.request('queue.add', { pullRequest: 'acme/api#430' }), { ok: true })
  assert.deepEqual(await numbers(), { own: true, others: [] })
  await b.worker.deactivate()
})

test('the pull requests of others are there from the first refresh after connecting', async () => {
  const b = await boot({ secrets: {}, settings: { showPullRequestsFrom: 'everyone' } })
  await b.settle()
  await b.worker.request('connection.saveToken', { token: TOKEN })
  await b.settle()
  assert.deepEqual(lastShown(b).others.map(({ number }) => number), [430])
  await b.worker.deactivate()
})

test('each fix opens its pull request as the setting says when it is dispatched', async () => {
  const b = await boot({ storage: { tracking: stored409LeftWithFlakyLogin } })
  await b.settle()
  await b.worker.request('fix.dispatch', { kind: 'test', repository: 'acme/api', testName: 'test_login_timeout', testId: 't-1', projectId: 'p-api' })
  assert.deepEqual(await b.worker.request('settings.change', { key: 'fixPullRequestsAs', value: 'draft' }), { ok: true })
  await b.worker.request('fix.dispatch', { kind: 'check', pullRequest: 'acme/api#409', checkName: 'ci / test', projectId: null })
  const prompts = (b.host.callsOf('workspace.create') as { prompt: string }[]).map(({ prompt }) => prompt)
  assert.deepEqual(prompts.map((prompt) => prompt.includes('open a draft pull request')), [false, true])
  await b.worker.deactivate()
})

test('the token reaches nothing but the Mergify API and the secrets store', async () => {
  const b = await boot({ storage: { tracking: stored409LeftWithFlakyLogin }, secrets: {} })
  assert.deepEqual(await b.worker.request('connection.useCli'), { ok: true })
  await b.settle()
  await b.worker.request('state.get')
  await b.worker.command('queue')
  await b.worker.request('fix.dispatch', { kind: 'test', repository: 'acme/api', testName: 'test_login_timeout', testId: 't-1', projectId: 'p-api' })
  assert.equal(b.host.callsOf('workspace.create').length, 1)
  const everythingElse = JSON.stringify([
    b.worker.posts,
    b.worker.logs,
    b.host.data().storage,
    b.host.data().settings,
    b.host.calls.filter((c) => !c.method.startsWith('secrets.')),
    b.exec.calls
  ])
  assert.ok(!everythingElse.includes(TOKEN))
  assert.ok(b.fetch.calls.length > 0)
  for (const call of b.fetch.calls) assert.ok(call.url.startsWith('https://api.mergify.com/v1/'))
  await b.worker.deactivate()
})

test('an unexpected throw inside a handler becomes a typed refusal and a log line that says where, but never the message', async () => {
  const b = await boot({
    results: {
      'settings.get': () => {
        throw new TypeError(`boom ${TOKEN}`)
      }
    }
  })
  await b.settle()
  const logged = b.worker.logs.length
  assert.deepEqual(await b.worker.request('fix.clear', { key: 'test:acme/api:test_login_timeout' }), refused('unknown'))
  assert.equal(b.worker.logs.length, logged + 1)
  assert.match(b.worker.logs.at(-1) ?? '', /^TypeError at worker\.test\.\w+:\d+:\d+$/)
  assert.deepEqual(b.worker.logs.filter((line) => line.includes(TOKEN)), [])
  await b.worker.deactivate()
})

test('a setting changed in the panel is stored and comes back in the next post', async () => {
  const b = await boot()
  await b.settle()
  assert.deepEqual(await b.worker.request('settings.change', { key: 'openPullRequestsIn', value: 'orca browser' }), { ok: true })
  assert.equal(lastConnected(b).settings.openPullRequestsIn, 'orca browser')
  assert.deepEqual(b.host.data().settings, { openPullRequestsIn: 'orca browser' })
  await b.worker.deactivate()
})

test("a pull request opens in Orca's browser beside the focused workspace", async () => {
  const b = await boot()
  await b.settle()
  await b.worker.request('pull-request.open', { pullRequest: 'acme/api#412' })
  const opened = b.exec.calls.find(({ file, args }) => file === 'orca' && args.includes('create'))
  assert.ok(opened?.args.includes('https://github.com/acme/api/pull/412') && opened.args.includes('identity:ws-418'))
  await b.worker.deactivate()
})

test('a poll interval that is changed takes effect at once', async () => {
  const b = await boot({ queued: [] })
  await b.settle()
  await b.worker.request('settings.change', { key: 'idlePollSeconds', value: 60 })
  await b.settle()
  assert.equal(b.clock.scheduled.at(-1)?.delayMs, 60_000)
  await b.worker.deactivate()
})

test('Refresh in the panel reads everything again', async () => {
  const b = await boot()
  await b.settle()
  const before = b.exec.calls.length
  assert.deepEqual(await b.worker.request('state.refresh'), { ok: true })
  assert.ok(b.exec.calls.length > before)
  await b.worker.deactivate()
})

test('the panel is told which pull request still waits for the conditions of the queue', async () => {
  const b = await boot()
  await b.settle()
  assert.deepEqual(lastShown(b).pullRequests.map(({ number, kind, readiness }) => [number, kind, readiness]).find(([number]) => number === 418), [418, 'open', 'waiting'])
  await b.worker.deactivate()
})
