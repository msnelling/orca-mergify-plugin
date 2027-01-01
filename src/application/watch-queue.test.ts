import { assert, test } from 'orca/testing'

import type { FixDispatch } from '../domain/fix-dispatch.ts'
import { type DepartureEvent, type QueueStanding, repositoryKey } from '../domain/queue.ts'
import { EMPTY_TRACKING, type LocalWorkspace, ok, type QueueReading, type Result, refuse } from './ports.ts'
import {
  dispatchCi,
  dispatchLogin,
  entry412,
  flakyLogin,
  harness,
  leave409,
  openPullRequest,
  project,
  readingOf,
  ref409,
  ref412,
  ref418,
  repo,
  stored409Left,
  stored409LeftAnd412Queued,
  stored409LeftWithFlakyLogin,
  stored409Queued,
  stored409Requested,
  stored412,
  stored412Left,
  stored412LeftAnd415Queued,
  stored412Queued,
  stored418Ready,
  webProject,
  webRepo,
  ws409,
  ws412,
  ws418,
  wsGhFails,
  wsNotGitHub
} from './watch-harness.ts'
import { pollDelayMs } from './watch-queue.ts'

test('without a token a refresh is inert: no host, CLI or network call', async () => {
  const h = harness({ token: null })
  await h.watch.refresh()
  assert.equal(h.watch.state().connected, false)
  assert.deepEqual([h.workspaces.calls, h.locator.calls, h.mergeQueue.calls].map((c) => c.length), [0, 0, 0])
})

test('restore reads the token and the stored tracking without touching anything else', async () => {
  const h = harness({ tracking: stored412Left })
  await h.watch.restore()
  assert.equal(h.watch.state().connected, true)
  assert.deepEqual(h.watch.state().tracking, stored412Left)
  assert.deepEqual([h.workspaces.calls, h.locator.calls, h.mergeQueue.calls].map((c) => c.length), [0, 0, 0])
})

test('restore reports connected with nothing tracked when the state cannot be read, and the next refresh loads it', async () => {
  const h = harness({ tracking: stored409Left })
  const { load } = h.store
  h.store.load = async () => {
    throw new Error('tracking state could not be read')
  }
  await h.watch.restore()
  assert.equal(h.watch.state().connected, true)
  assert.deepEqual(h.watch.state().tracking, EMPTY_TRACKING)
  h.store.load = load
  await h.watch.refresh()
  assert.equal(h.watch.state().tracking.pullRequests['acme/api#409']?.standing.kind, 'left')
})

const tokenUnreadable = async () => refuse('secrets-unavailable')

test('restore with a token that cannot be read shows what is stored, connected, and says why', async () => {
  const h = harness({ tracking: stored412Left })
  h.credentials.token = tokenUnreadable
  await h.watch.restore()
  assert.deepEqual(h.watch.state(), { connected: true, repositories: [], tracking: stored412Left, others: {}, problems: [{ code: 'secrets-unavailable', detail: null }] })
})

test('tracks the pull request of each local workspace branch', async () => {
  const h = harness()
  await h.watch.refresh()
  const tracked = h.watch.state().tracking.pullRequests
  assert.deepEqual(Object.keys(tracked).sort(), ['acme/api#412', 'acme/api#418'])
  assert.deepEqual(
    { ...tracked['acme/api#412'], standing: undefined, failedTests: undefined },
    {
      ref: { repository: { owner: 'acme', name: 'api' }, number: 412 },
      workspaceId: 'identity:ws-412',
      projectId: 'p-api',
      branch: 'fix/cache-eviction',
      url: 'https://github.com/acme/api/pull/412',
      state: 'open',
      title: 'Change 412',
      updatedAt: 1_699_999_000_000,
      checks: { passed: 3, failed: 0, running: 1 },
      base: 'main',
      readiness: null,
      standing: undefined,
      failedTests: undefined
    }
  )
  assert.deepEqual(tracked['acme/api#412']?.standing, { kind: 'not-queued' })
  assert.deepEqual(tracked['acme/api#412']?.failedTests, [])
})

test('a tracked row keeps its standing when it is found again', async () => {
  const h = harness({ tracking: stored412Left })
  await h.watch.refresh()
  assert.deepEqual(h.watch.state().tracking.pullRequests['acme/api#412']?.standing, stored412Left.pullRequests['acme/api#412']?.standing)
})

test('covers each repository once', async () => {
  const h = harness()
  await h.watch.refresh()
  assert.deepEqual(h.watch.state().repositories.map((r) => [repositoryKey(r.ref), r.status]), [['acme/api', 'ok']])
  assert.equal(h.mergeQueue.calls.filter((c) => c.method === 'read').length, 1)
})

const repositoryLookups = (h: Harness) => h.locator.calls.filter((c) => c.method === 'repository').map((c) => c.args[0])

test("a repository is looked up once per project, and once for each workspace that no listed project holds", async () => {
  const loose = { ...ws409, projectId: null }
  const unlisted = { ...ws418, projectId: 'p-remote' }
  const h = harness({ workspaces: [ws412, { ...ws412, id: 'identity:ws-2', path: '/work/api-2' }, loose, unlisted] })
  await h.watch.refresh()
  assert.deepEqual(repositoryLookups(h), [project.path, loose.path, unlisted.path])
  assert.deepEqual(Object.keys(h.watch.state().tracking.pullRequests).sort(), ['acme/api#409', 'acme/api#412', 'acme/api#418'])
})

test("a project's refused lookup stands for its workspaces: they are not asked about, and their rows are kept", async () => {
  const h = harness({ tracking: stored412, workspaces: [ws412] })
  h.locator.repository = async () => refuse('unavailable', 'from the project')
  await h.watch.refresh()
  assert.deepEqual(h.locator.calls.map((c) => [c.method, c.args[0]]), [['repository', project.path]])
  assert.deepEqual(h.watch.state().tracking.pullRequests, stored412.pullRequests)
  assert.deepEqual(h.watch.state().problems, [{ code: 'unavailable', detail: 'from the project' }])
})

/** Lets every pending step that waits on nothing outside the test run. */
const settled = () => new Promise((resolve) => setImmediate(resolve))

test('lookups go out together, and their answers are taken in list order whatever order they arrive in', async () => {
  const web = { ...project, id: 'p-web', path: '/work/web' }
  const ops = { ...project, id: 'p-ops', path: '/work/ops' }
  // Two checkouts of one pull request.
  const again = { ...ws412, id: 'identity:ws-2', path: '/work/api-cache-2' }
  const h = harness({ projects: [project, web, ops], workspaces: [ws412, ws418, ws409, again] })
  const waiting: { path: string; answer: () => void }[] = []
  const lateAnswer = <T>(path: string, answer: T) => new Promise<T>((resolve) => waiting.push({ path, answer: () => resolve(answer) }))
  const answerLastFirst = () => {
    for (const { answer } of waiting.splice(0).reverse()) answer()
  }
  h.locator.repository = (path) => lateAnswer(path, path === project.path ? ok({ repository: repo, defaultBranch: 'main' }) : refuse('cli-missing', path))
  h.locator.pullRequest = (path, branch) => lateAnswer(path, branch === ws412.branch ? ok(openPullRequest(412, branch)) : refuse('unavailable', path))
  const refresh = h.watch.refresh()
  await settled()
  assert.deepEqual(waiting.map(({ path }) => path), [project.path, web.path, ops.path])
  answerLastFirst()
  await settled()
  assert.deepEqual(waiting.map(({ path }) => path), [ws412.path, ws418.path, ws409.path, again.path])
  answerLastFirst()
  await refresh
  assert.deepEqual(h.watch.state().problems, [{ code: 'cli-missing', detail: web.path }, { code: 'unavailable', detail: ws418.path }])
  assert.equal(h.watch.state().tracking.pullRequests['acme/api#412']?.workspaceId, again.id)
})

test('one odd workspace does not stop the others', async () => {
  const h = harness({ workspaces: [ws412, { ...ws418, branch: null }, wsNotGitHub, wsGhFails] })
  await h.watch.refresh()
  assert.deepEqual(Object.keys(h.watch.state().tracking.pullRequests), ['acme/api#412'])
  assert.deepEqual(h.watch.state().problems.map((p) => p.code), ['cli-not-logged-in'])
})

test('a missing gh is reported once, not once per workspace', async () => {
  const h = harness({ locatorRefusal: 'cli-missing' })
  await h.watch.refresh()
  assert.deepEqual(h.watch.state().problems.map((p) => p.code), ['cli-missing'])
})

test('a workspace without a pull request is simply not tracked', async () => {
  const h = harness({ pullRequests: { 'fix/cache-eviction': null } })
  await h.watch.refresh()
  assert.deepEqual(Object.keys(h.watch.state().tracking.pullRequests), ['acme/api#418'])
})

test('of the pull requests whose workspace is gone, one that left or is still queued is kept and any other is dropped', async () => {
  const pullRequests = { ...stored412LeftAnd415Queued.pullRequests, ...stored418Ready.pullRequests }
  const h = harness({ tracking: { ...EMPTY_TRACKING, pullRequests }, workspaces: [], read: ok(readingOf({ ...entry412, number: 415 })) })
  await h.watch.refresh()
  assert.deepEqual(Object.entries(h.watch.state().tracking.pullRequests).map(([key, row]) => [key, row.standing.kind]), [['acme/api#412', 'left'], ['acme/api#415', 'queued']])
})

test('a requeued pull request whose workspace moved to another branch is tracked until it merges, and that is notified', async () => {
  const h = harness({ tracking: stored409Requested, workspaces: [{ ...ws409, branch: 'fix/other' }], read: ok(readingOf({ ...entry412, number: 409 })) })
  await h.watch.refresh()
  assert.equal(standingOf(h, 'acme/api#409')?.kind, 'queued')
  h.mergeQueue.read = async () => ok(readingOf())
  h.mergeQueue.departuresSince = async () => ok([{ ...leave409, at: h.clock.now(), merged: true, checksFailed: false }])
  h.clock.advance(30_000)
  await h.watch.refresh()
  assert.deepEqual(standingOf(h, 'acme/api#409'), { kind: 'merged' })
  h.clock.advance(300_000)
  await h.watch.refresh()
  assert.deepEqual(h.watch.state().tracking.pullRequests, {})
  assert.deepEqual(h.notifier.notices, [{ kind: 'merged', pullRequest: ref409, branch: 'fix/login-timeout' }])
})

test('the queue of a repository with a requested or queued row is read even when none of its projects or workspaces is left', async () => {
  for (const tracking of [stored409Requested, stored409Queued]) {
    const h = harness({ tracking, workspaces: [], projects: [], read: ok(readingOf({ ...entry412, number: 409 })) })
    await h.watch.refresh()
    assert.deepEqual(readArgs(h), [[repo, null], [repo, 'main']])
    assert.deepEqual(h.watch.state().repositories.map((r) => [r.ref, r.status]), [[repo, 'ok']])
    assert.equal(standingOf(h, 'acme/api#409')?.kind, 'queued')
  }
})

test('a repository that only a departed row still belongs to is not read', async () => {
  const h = harness({ tracking: stored409Left, workspaces: [], projects: [] })
  await h.watch.refresh()
  assert.deepEqual(h.watch.state().repositories, [])
  assert.equal(h.mergeQueue.calls.length, 0)
})

test('a pull request whose workspace moved to another branch is dropped, even when gh cannot answer for that branch', async () => {
  for (const path of [ws412.path, wsGhFails.path]) {
    const h = harness({ tracking: stored412, workspaces: [{ ...ws412, path, branch: 'fix/other' }] })
    await h.watch.refresh()
    assert.deepEqual(Object.keys(h.watch.state().tracking.pullRequests), [])
  }
})

test('a pull request its workspace lookup no longer answers is dropped', async () => {
  const none = harness({ tracking: stored412, workspaces: [ws412], pullRequests: { 'fix/cache-eviction': null } })
  const notGitHub = harness({ tracking: stored412, workspaces: [{ ...wsNotGitHub, id: ws412.id, branch: ws412.branch }] })
  for (const h of [none, notGitHub]) {
    await h.watch.refresh()
    assert.deepEqual(Object.keys(h.watch.state().tracking.pullRequests), [])
  }
})

test('a refused lookup on an unchanged branch keeps the row', async () => {
  const pullRequestRefused = harness({ tracking: stored412, workspaces: [{ ...ws412, path: wsGhFails.path }] })
  const repositoryRefused = harness({ tracking: stored412, locatorRefusal: 'cli-missing' })
  for (const h of [pullRequestRefused, repositoryRefused]) {
    await h.watch.refresh()
    assert.deepEqual(h.watch.state().tracking.pullRequests, stored412.pullRequests)
  }
})

test('subscribers hear each completed refresh and the tracking is saved', async () => {
  const h = harness()
  const heard: number[] = []
  h.watch.subscribe((s) => heard.push(Object.keys(s.tracking.pullRequests).length))
  await h.watch.refresh()
  assert.deepEqual(heard, [2])
  assert.deepEqual(h.store.current(), h.watch.state().tracking)
})

test('a token removed between refreshes leaves nothing of the old account in the state', async () => {
  const h = harness()
  await h.watch.refresh()
  let heard = 0
  h.watch.subscribe(() => {
    heard += 1
  })
  await h.credentials.clear()
  await h.watch.refresh()
  assert.deepEqual(h.watch.state(), { connected: false, repositories: [], tracking: EMPTY_TRACKING, others: {}, problems: [] })
  assert.equal(heard, 1)
})

type Harness = ReturnType<typeof harness>
const departureReads = (h: Harness) => h.mergeQueue.calls.filter((c) => c.method === 'departuresSince')
const freshLookups = (h: Harness) =>
  h.locator.calls.filter((c) => c.method === 'pullRequestByNumber' && (c.args[1] as { maxAgeMs?: number } | undefined)?.maxAgeMs === 0).map((c) => c.args)
const standingOf = (h: Harness, key: string) => h.watch.state().tracking.pullRequests[key]?.standing

test('a pull request in the reading is queued', async () => {
  const h = harness({ read: ok(readingOf(entry412)) })
  await h.watch.refresh()
  assert.deepEqual(standingOf(h, 'acme/api#412'), { kind: 'queued', entry: entry412 })
})

test('departures are read only when a queued or requested pull request is missing from the reading', async () => {
  const quiet = harness()
  await quiet.watch.refresh()
  assert.equal(departureReads(quiet).length, 0)
  const gone = harness({ tracking: stored412Queued })
  await gone.watch.refresh()
  assert.equal(departureReads(gone).length, 1)
})

test('departures are asked for from the last-seen time, or one day back the first time', async () => {
  const first = harness({ tracking: stored412Queued })
  await first.watch.refresh()
  assert.deepEqual(departureReads(first)[0]?.args[1], first.clock.now() - 86_400_000)
  const later = harness({ tracking: { ...stored412Queued, lastSeenAt: { 'acme/api': 123 } } })
  await later.watch.refresh()
  assert.deepEqual(departureReads(later)[0]?.args[1], 123)
})

test('the last-seen time advances only when the read succeeds', async () => {
  const good = harness({ tracking: stored412Queued })
  await good.watch.refresh()
  assert.equal(good.store.current().lastSeenAt['acme/api'], good.clock.now())
  const bad = harness({ tracking: { ...stored412Queued, lastSeenAt: { 'acme/api': 123 } }, departures: refuse('unavailable') })
  await bad.watch.refresh()
  assert.equal(bad.store.current().lastSeenAt['acme/api'], 123)
})

test('a pull request that leaves while the queue is being read is reported with its reason next time', async () => {
  const h = harness({ tracking: { ...stored409Queued, pullRequests: { ...stored409Queued.pullRequests, ...stored412Queued.pullRequests } } })
  const events: DepartureEvent[] = []
  h.mergeQueue.departuresSince = async (_, since) => ok(events.filter((event) => event.at >= since))
  // #409 is already gone, so departures are asked for; #412 leaves just after the queue has listed it.
  h.mergeQueue.read = async () => {
    h.clock.advance(1_000)
    events.push({ ...leave409, number: 412, at: h.clock.now() })
    h.clock.advance(1_000)
    return ok(readingOf(entry412))
  }
  await h.watch.refresh()
  h.mergeQueue.read = async () => ok(readingOf())
  h.clock.advance(300_000)
  await h.watch.refresh()
  const standing = standingOf(h, 'acme/api#412')
  assert.equal(standing?.kind === 'left' && standing.reason, 'checks failed')
})

test('when departures cannot be read, a pull request missing from the reading keeps its standing', async () => {
  const h = harness({ tracking: stored412Queued, departures: refuse('unavailable') })
  await h.watch.refresh()
  assert.deepEqual(standingOf(h, 'acme/api#412'), stored412Queued.pullRequests['acme/api#412']?.standing)
  assert.deepEqual(h.watch.state().problems.map((p) => p.code), ['unavailable'])
  assert.deepEqual(h.notifier.notices, [])
})

test('a merged departure notifies once and the standing becomes merged', async () => {
  const h = harness({ tracking: stored412Queued, departures: ok([{ ...leave409, number: 412, merged: true, checksFailed: false }]) })
  await h.watch.refresh()
  h.clock.advance(300_000)
  await h.watch.refresh()
  assert.deepEqual(standingOf(h, 'acme/api#412'), { kind: 'merged' })
  assert.deepEqual(h.notifier.notices, [{ kind: 'merged', pullRequest: ref412, branch: 'fix/cache-eviction' }])
})

test('an unmerged departure notifies with the reason and lists the failed tests with Mergify verdicts', async () => {
  const h = harness({ tracking: stored409Queued, departures: ok([leave409]), failedTests: ok(['test_login_timeout']), verdicts: ok([flakyLogin]) })
  await h.watch.refresh()
  const row = h.watch.state().tracking.pullRequests['acme/api#409']
  assert.deepEqual(row?.standing, { kind: 'left', at: leave409.at, checksFailed: true, reason: 'checks failed', batchId: 'b-1', failedChecks: ['ci / test'], seen: false })
  assert.deepEqual(row?.failedTests, [flakyLogin])
  assert.deepEqual(h.notifier.notices, [{ kind: 'left', pullRequest: ref409, branch: 'fix/login-timeout', reason: 'checks failed' }])
  assert.deepEqual(h.testHealth.calls.find((c) => c.method === 'failedTests')?.args, [repo, 'b-1'])
})

test('of several departures for one pull request the latest wins', async () => {
  const later = { ...leave409, at: leave409.at + 5, reason: 'conflict', checksFailed: false }
  for (const events of [[leave409, later], [later, leave409]]) {
    const h = harness({ tracking: stored409Queued, departures: ok(events) })
    await h.watch.refresh()
    const standing = standingOf(h, 'acme/api#409')
    assert.equal(standing?.kind === 'left' && standing.reason, 'conflict')
  }
})

test('with no batch id, or when Test Engine refuses, the row lists failed checks only', async () => {
  for (const over of [{ departures: ok([{ ...leave409, batchId: null }]) }, { departures: ok([leave409]), failedTests: refuse('test-engine-not-set-up') }]) {
    const h = harness({ tracking: stored409Queued, ...over })
    await h.watch.refresh()
    assert.deepEqual(h.watch.state().tracking.pullRequests['acme/api#409']?.failedTests, [])
    assert.equal(h.testHealth.calls.filter((c) => c.method === 'verdicts').length, 0)
    assert.deepEqual(h.watch.state().problems, [])
  }
})

test('a refusal Mergify would only repeat on departure is reported once, and the row lists failed checks only', async () => {
  for (const code of ['repository-inaccessible', 'unexpected-response', 'unknown', 'configuration-invalid'] as const) {
    const h = harness({ tracking: stored409Queued, departures: ok([leave409]), failedTests: refuse(code) })
    await h.watch.refresh()
    assert.deepEqual(h.watch.state().tracking.pullRequests['acme/api#409']?.failedTests, [])
    assert.deepEqual(h.watch.state().problems.map((p) => p.code), [code])
    h.clock.advance(300_000)
    await h.watch.refresh()
    assert.equal(h.testHealth.calls.filter((c) => c.method === 'failedTests').length, 1)
    assert.deepEqual(h.watch.state().problems, [])
  }
})

test('failed tests Mergify could not be asked for on departure are asked for again, and the refusal is on show', async () => {
  const answered = { failedTests: ok(['test_login_timeout']), verdicts: ok([flakyLogin]) }
  for (const [method, code] of [['failedTests', 'rate-limited'], ['verdicts', 'unavailable']] as const) {
    const h = harness({ tracking: stored409Queued, departures: ok([leave409]), ...answered, [method]: refuse(code) })
    await h.watch.refresh()
    assert.equal(h.watch.state().tracking.pullRequests['acme/api#409']?.failedTests, null)
    assert.deepEqual(h.watch.state().problems.map((p) => p.code), [code])
    h.testHealth.failedTests = async () => answered.failedTests
    h.testHealth.verdicts = async () => answered.verdicts
    h.clock.advance(300_000)
    await h.watch.refresh()
    assert.deepEqual(h.watch.state().tracking.pullRequests['acme/api#409']?.failedTests, [flakyLogin])
    assert.deepEqual(h.watch.state().problems, [])
    assert.equal(h.notifier.notices.length, 1)
  }
})

test('a left pull request found on start-up is still reported', async () => {
  const h = harness({ tracking: stored409Queued, departures: ok([leave409]) }) // the stored state says queued; Orca was closed
  await h.watch.restore()
  await h.watch.refresh()
  assert.equal(h.notifier.notices.length, 1)
})

test('a queued pull request gone with no event is checked afresh on GitHub', async () => {
  const h = harness({ tracking: stored412Queued, freshState: { 'fix/cache-eviction': 'merged' } })
  await h.watch.refresh()
  assert.equal(freshLookups(h).length, 1)
  assert.deepEqual(standingOf(h, 'acme/api#412'), { kind: 'merged' })
  assert.equal(h.watch.state().tracking.pullRequests['acme/api#412']?.state, 'merged')
})

test('a queued row that vanished without an event is looked up by its number, wherever its workspace is now', async () => {
  const gone: LocalWorkspace[] = []
  const nowElsewhere = [{ ...wsNotGitHub, id: ws412.id, branch: ws412.branch }]
  for (const workspaces of [gone, nowElsewhere]) {
    const h = harness({ tracking: stored412Queued, workspaces, freshState: { 'fix/cache-eviction': 'merged' } })
    await h.watch.refresh()
    assert.deepEqual(freshLookups(h), [[ref412, { maxAgeMs: 0 }]])
    assert.deepEqual(standingOf(h, 'acme/api#412'), { kind: 'merged' })
    assert.deepEqual(h.notifier.notices, [{ kind: 'merged', pullRequest: ref412, branch: 'fix/cache-eviction' }])
  }
})

test('with nowhere to ask, or nothing under its number, it settles as left without a reason', async () => {
  const nowhere = harness({ tracking: stored412Queued, workspaces: [], projects: [] })
  const none = harness({ tracking: stored412Queued, workspaces: [], pullRequests: { 'fix/cache-eviction': null } })
  for (const h of [nowhere, none]) {
    await h.watch.refresh()
    assert.deepEqual(standingOf(h, 'acme/api#412'), { kind: 'left', at: h.clock.now(), checksFailed: false, reason: null, batchId: null, failedChecks: [], seen: false })
    assert.deepEqual(h.notifier.notices, [{ kind: 'left', pullRequest: ref412, branch: 'fix/cache-eviction', reason: null }])
  }
})

test('a refused lookup keeps it queued', async () => {
  const pullRequestRefused = harness({ tracking: stored412Queued, workspaces: [] })
  pullRequestRefused.locator.pullRequestByNumber = async () => refuse('cli-not-logged-in')
  // Which repository the project belongs to is unknown, so it may be the one to ask.
  const repositoryRefused = harness({ tracking: stored412Queued, workspaces: [], locatorRefusal: 'cli-not-logged-in' })
  for (const h of [pullRequestRefused, repositoryRefused]) {
    await h.watch.refresh()
    assert.deepEqual(standingOf(h, 'acme/api#412'), stored412Queued.pullRequests['acme/api#412']?.standing)
    assert.deepEqual(h.watch.state().problems.map((p) => p.code), ['cli-not-logged-in'])
    assert.deepEqual(h.notifier.notices, [])
  }
})

test('verdicts of a left row are re-read on each refresh, keeping the last known ones on failure', async () => {
  const h = harness({ tracking: stored409LeftWithFlakyLogin, verdicts: ok([{ ...flakyLogin, quarantined: true }]) })
  await h.watch.refresh()
  assert.equal(h.watch.state().tracking.pullRequests['acme/api#409']?.failedTests?.[0]?.quarantined, true)
  h.testHealth.verdicts = async () => refuse('unavailable')
  h.clock.advance(300_000)
  await h.watch.refresh()
  assert.equal(h.watch.state().tracking.pullRequests['acme/api#409']?.failedTests?.[0]?.quarantined, true)
})

test('a pull request back in the queue no longer lists the tests of its last departure', async () => {
  const h = harness({ tracking: stored409LeftWithFlakyLogin, read: ok(readingOf({ ...entry412, number: 409 })) })
  await h.watch.refresh()
  assert.deepEqual(h.watch.state().tracking.pullRequests['acme/api#409']?.failedTests, [])
})

test('an attempt whose workspace Orca does not list yet is awaited; once listed it is marked, and when it is listed no more it is gone but remembered', async () => {
  const awaited: FixDispatch = { ...dispatchLogin, workspace: 'awaited' }
  const h = harness({ tracking: { ...EMPTY_TRACKING, dispatches: [awaited] } })
  await h.watch.refresh()
  assert.deepEqual(h.store.current().dispatches, [awaited])
  const { local } = h.workspaces
  h.workspaces.local = async () => ok([ws412, { ...ws418, id: awaited.workspaceId }])
  await h.watch.refresh()
  assert.deepEqual(h.store.current().dispatches, [dispatchLogin])
  h.workspaces.local = local
  await h.watch.refresh()
  assert.deepEqual(h.store.current().dispatches, [{ ...dispatchLogin, workspace: 'gone' }])
  assert.deepEqual(h.watch.state().tracking.dispatches, [{ ...dispatchLogin, workspace: 'gone' }])
})

test('what became of the branch of an attempt is held with it, whether or not its workspace is left', async () => {
  const opened = { number: 431, state: 'open', mergedAt: null, openedAt: null } as const
  const h = harness({ tracking: { ...EMPTY_TRACKING, dispatches: [dispatchLogin] }, fixPullRequests: { 'fix/flaky-test-login-timeout': opened } }) // identity:ws-fix is not in the list
  await h.watch.refresh()
  assert.deepEqual(h.store.current().dispatches, [{ ...dispatchLogin, workspace: 'gone', pullRequest: { number: 431, state: 'open', mergedAt: null } }])
})

test('an attempt at a check ends when its workspace is gone and no pull request of its branch is open', async () => {
  const listed = { ...dispatchCi, workspaceId: ws412.id }
  const h = harness({ tracking: { ...EMPTY_TRACKING, dispatches: [dispatchCi, listed] } }) // identity:ws-fix is not in the list
  await h.watch.refresh()
  assert.deepEqual(h.store.current().dispatches, [listed])
})

test('an attempt whose branch cannot be asked about stays as it was, and the reason is a problem', async () => {
  const h = harness({ tracking: { ...EMPTY_TRACKING, dispatches: [dispatchCi] }, locatorRefusal: 'cli-not-logged-in' })
  await h.watch.refresh()
  assert.deepEqual(h.store.current().dispatches, [dispatchCi])
  assert.deepEqual(h.watch.state().problems, [{ code: 'cli-not-logged-in', detail: null }])
})

test('markSeen marks the left rows of the repository seen, saves, and tells subscribers; it reads nothing remote', async () => {
  const h = harness({ tracking: stored409Left })
  await h.watch.restore()
  let heard = 0
  h.watch.subscribe(() => {
    heard += 1
  })
  await h.watch.markSeen(webRepo)
  assert.deepEqual([h.store.current(), heard], [stored409Left, 0]) // that departure was not on screen
  await h.watch.markSeen(repo)
  const standing = h.store.current().pullRequests['acme/api#409']?.standing
  assert.equal(standing?.kind === 'left' && standing.seen, true)
  assert.equal(heard, 1)
  assert.equal(h.mergeQueue.calls.length, 0)
  await h.watch.markSeen(repo)
  assert.equal(heard, 1) // nothing changed, nothing told
})

test('dismiss removes a left row and refreshes, which finds the pull request again only while its branch is checked out', async () => {
  const read = ok(readingOf(entry412))
  const checkedOut = harness({ tracking: stored409LeftWithFlakyLogin, read })
  const moved = harness({ tracking: stored409LeftWithFlakyLogin, read, workspaces: [ws412, { ...ws409, branch: 'fix/other' }] })
  const gone = harness({ tracking: stored409LeftWithFlakyLogin, read, workspaces: [ws412] })
  const rows: unknown[] = []
  for (const h of [checkedOut, moved, gone]) {
    await h.watch.restore()
    const published: boolean[] = []
    h.watch.subscribe(({ tracking }) => published.push('acme/api#409' in tracking.pullRequests))
    assert.deepEqual(await h.watch.dismiss('acme/api#409'), ok(undefined))
    assert.equal(published[0], false)
    assert.equal(standingOf(h, 'acme/api#412')?.kind, 'queued')
    assert.deepEqual(h.watch.state().tracking, h.store.current())
    const row = h.store.current().pullRequests['acme/api#409']
    rows.push(row && [row.standing, row.failedTests])
  }
  assert.deepEqual(rows, [[{ kind: 'not-queued' }, []], undefined, undefined])
})

test('dismissing a pull request that has not left the queue changes nothing', async () => {
  const h = harness({ tracking: stored409LeftAnd412Queued })
  await h.watch.restore()
  const before = h.store.current()
  assert.deepEqual(await h.watch.dismiss('acme/api#412'), ok(undefined))
  assert.equal(h.store.current(), before)
  assert.equal(h.workspaces.calls.length, 0)
})

test('dismissing what is not tracked is refused, and changes nothing', async () => {
  const h = harness({ tracking: stored409Left })
  await h.watch.restore()
  assert.deepEqual(await h.watch.dismiss('acme/api#999'), refuse('no-pull-request'))
  assert.deepEqual(h.store.current(), stored409Left)
})

/** Holds the refresh at its queue read: `started` resolves when it gets there, `release` lets it go on. */
function held(h: Harness) {
  let start = () => {}
  let release = (_: Result<QueueReading> | Promise<never>) => {}
  const started = new Promise<void>((resolve) => {
    start = resolve
  })
  const reading = new Promise<Result<QueueReading>>((resolve) => {
    release = resolve
  })
  h.mergeQueue.read = () => {
    start()
    return reading
  }
  return { started, release }
}

function setStanding(h: Harness, key: string, standing: QueueStanding) {
  return h.store.update((latest) => {
    const row = latest.pullRequests[key]
    assert.ok(row)
    return { ...latest, pullRequests: { ...latest.pullRequests, [key]: { ...row, standing } } }
  })
}

const emptyQueue = ok(readingOf())

test('a dismiss made while a refresh runs survives it, and ends with the same rows as one made alone', async () => {
  const rows: unknown[] = []
  for (const workspaces of [[ws409], []]) {
    const h = harness({ tracking: stored409LeftWithFlakyLogin, workspaces, verdicts: ok([flakyLogin]) })
    await h.watch.restore()
    const read = held(h)
    const refresh = h.watch.refresh()
    await read.started
    const dismissed = h.watch.dismiss('acme/api#409')
    await settled()
    assert.equal(h.store.current().pullRequests['acme/api#409'], undefined)
    read.release(emptyQueue)
    await Promise.all([refresh, dismissed])
    const row = h.store.current().pullRequests['acme/api#409']
    rows.push(row && [row.standing, row.failedTests])
    assert.deepEqual(h.watch.state().tracking, h.store.current())
  }
  assert.deepEqual(rows, [[{ kind: 'not-queued' }, []], undefined])
})

test('a seen mark made while a refresh runs survives it, on a row that still takes the located facts', async () => {
  const h = harness({ tracking: stored409Left, pullRequests: { 'fix/login-timeout': { ...openPullRequest(409, 'fix/login-timeout'), state: 'draft' } } })
  await h.watch.restore()
  const read = held(h)
  const refresh = h.watch.refresh()
  await read.started
  await h.watch.markSeen(repo)
  read.release(emptyQueue)
  await refresh
  const row = h.store.current().pullRequests['acme/api#409']
  assert.equal(row?.standing.kind === 'left' && row.standing.seen, true)
  assert.equal(row?.state, 'draft')
  assert.deepEqual(h.watch.state().tracking, h.store.current())
})

test("a row the user did not touch still takes the refresh's standing", async () => {
  const h = harness({ tracking: stored409LeftAnd412Queued })
  await h.watch.restore()
  const read = held(h)
  const refresh = h.watch.refresh()
  await read.started
  const dismissed = h.watch.dismiss('acme/api#409')
  await settled()
  const moved = { ...entry412, position: 2 }
  read.release(ok(readingOf(moved)))
  await Promise.all([refresh, dismissed])
  assert.deepEqual(h.store.current().pullRequests['acme/api#409']?.standing, { kind: 'not-queued' })
  assert.deepEqual(h.store.current().pullRequests['acme/api#412']?.standing, { kind: 'queued', entry: moved })
})

test('a request made while a refresh runs survives it, even when its workspace was not found', async () => {
  const h = harness({ tracking: stored412, workspaces: [ws418] })
  const read = held(h)
  const refresh = h.watch.refresh()
  await read.started
  const requested: QueueStanding = { kind: 'requested', at: h.clock.now() }
  await setStanding(h, 'acme/api#412', requested)
  read.release(emptyQueue)
  await refresh
  assert.deepEqual(h.store.current().pullRequests['acme/api#412']?.standing, requested)
})

test('a row removed while a refresh runs stays removed', async () => {
  const h = harness({ tracking: stored409Left })
  const read = held(h)
  const refresh = h.watch.refresh()
  await read.started
  await h.store.update(() => EMPTY_TRACKING)
  read.release(emptyQueue)
  await refresh
  assert.equal(h.store.current().pullRequests['acme/api#409'], undefined)
})

test('a dispatch recorded while a refresh runs survives it as it was recorded, and one the refresh found ended is still removed', async () => {
  const h = harness({ tracking: { ...EMPTY_TRACKING, dispatches: [dispatchCi] } }) // identity:ws-fix is not in the list
  const read = held(h)
  const refresh = h.watch.refresh()
  await read.started
  const again: FixDispatch = { ...dispatchCi, workspaceId: 'identity:ws-again', workspace: 'awaited' }
  await h.store.update((latest) => ({ ...latest, dispatches: [...latest.dispatches, again] }))
  read.release(emptyQueue)
  await refresh
  assert.deepEqual(h.store.current().dispatches, [again])
})

test('another agent sent while a refresh runs is not taken for the attempt before it, though Orca gave its workspace the same id', async () => {
  const before: FixDispatch = { ...dispatchLogin, pullRequest: { number: 431, state: 'merged', mergedAt: 1 } }
  const h = harness({ tracking: { ...EMPTY_TRACKING, dispatches: [before] } })
  const read = held(h)
  const refresh = h.watch.refresh()
  await read.started
  const again: FixDispatch = { ...dispatchLogin, at: h.clock.now(), workspace: 'awaited' }
  await h.store.update((latest) => ({ ...latest, dispatches: [again] }))
  read.release(emptyQueue)
  await refresh
  assert.deepEqual(h.store.current().dispatches, [again])
})

test('the branch of an attempt that Orca did not tell at first is learnt from the list of workspaces', async () => {
  const unknown: FixDispatch = { ...dispatchLogin, workspaceId: ws412.id, branch: null, workspace: 'awaited' }
  const h = harness({ tracking: { ...EMPTY_TRACKING, dispatches: [unknown] } })
  await h.watch.refresh()
  assert.deepEqual(h.store.current().dispatches, [{ ...unknown, branch: ws412.branch, workspace: 'listed' }])
})

test('a dispatch whose workspace was created after the refresh listed them survives it', async () => {
  const h = harness()
  const read = held(h)
  const refresh = h.watch.refresh()
  await read.started
  const dispatch: FixDispatch = { ...dispatchLogin, workspace: 'awaited' }
  await h.store.update((latest) => ({ ...latest, dispatches: [dispatch] }))
  read.release(emptyQueue)
  await refresh
  assert.deepEqual(h.store.current().dispatches, [dispatch])
})

test('a departure whose row changed meanwhile is not notified and is read again', async () => {
  const h = harness({ tracking: { ...stored412Queued, lastSeenAt: { 'acme/api': 123 } }, departures: ok([{ ...leave409, number: 412 }]) })
  const read = held(h)
  const refresh = h.watch.refresh()
  await read.started
  const requested: QueueStanding = { kind: 'requested', at: h.clock.now() }
  await setStanding(h, 'acme/api#412', requested)
  read.release(emptyQueue)
  await refresh
  assert.deepEqual(h.store.current().pullRequests['acme/api#412']?.standing, requested)
  assert.deepEqual(h.notifier.notices, [])
  assert.equal(h.store.current().lastSeenAt['acme/api'], 123)
  h.clock.advance(30_000)
  await h.watch.refresh()
  assert.deepEqual(departureReads(h).map((c) => c.args[1]), [123, 123])
})

const accountChanges: Record<string, (h: Harness) => Promise<unknown>> = {
  disconnect: (h) => h.credentials.clear(),
  'connect another token': (h) => h.credentials.store('mut_b', 'octo-dev')
}
for (const [change, apply] of Object.entries(accountChanges)) {
  test(`${change} while a refresh runs: the old account's results are discarded`, async () => {
    const h = harness({ tracking: stored409Queued, departures: ok([leave409]) })
    await h.watch.restore()
    const read = held(h)
    const refresh = h.watch.refresh()
    await read.started
    await apply(h)
    await h.store.update(() => EMPTY_TRACKING)
    const published: string[][] = []
    h.watch.subscribe((state) => published.push(Object.keys(state.tracking.pullRequests)))
    read.release(ok(readingOf(entry412)))
    await refresh
    assert.deepEqual(h.store.current(), EMPTY_TRACKING)
    assert.deepEqual(h.notifier.notices, [])
    assert.deepEqual(published, [])
  })
}

test('a change that returns the state it was given writes nothing and tells nobody', async () => {
  const h = harness({ tracking: stored412Queued })
  await h.watch.restore()
  let heard = 0
  h.watch.subscribe(() => {
    heard += 1
  })
  const before = h.store.current()
  await h.watch.markSeen(repo)
  assert.equal(h.store.current(), before) // the same object: the store was not written
  assert.equal(heard, 0)
})

const readArgs = (h: Harness) => h.mergeQueue.calls.filter((c) => c.method === 'read').map((c) => c.args)
const queueReads = (h: Harness) => readArgs(h).length
const statusOf = (h: Harness) => h.watch.state().repositories[0]?.status

test('pollDelayMs doubles per failure, is capped at 30 minutes, and never undercuts Retry-After', () => {
  assert.equal(pollDelayMs({ baseMs: 30_000, failures: 0 }), 30_000)
  assert.equal(pollDelayMs({ baseMs: 30_000, failures: 3 }), 240_000)
  assert.equal(pollDelayMs({ baseMs: 30_000, failures: 20 }), 1_800_000)
  assert.equal(pollDelayMs({ baseMs: 3_600_000, failures: 0 }), 3_600_000)
  assert.equal(pollDelayMs({ baseMs: 30_000, failures: 0, retryAfterMs: 90_000 }), 90_000)
  assert.equal(pollDelayMs({ baseMs: 300_000, failures: 1, retryAfterMs: 1_000 }), 600_000)
})

test('a repository with a queued or requested pull request is due at the active interval, otherwise the idle one', async () => {
  const idle = harness()
  await idle.watch.refresh()
  assert.equal(idle.watch.nextDelayMs(), 300_000)
  const active = harness({ read: ok(readingOf(entry412)) })
  await active.watch.refresh()
  assert.equal(active.watch.nextDelayMs(), 30_000)
})

test('a repository that is not due is not read; a full refresh reads it anyway', async () => {
  const h = harness()
  await h.watch.refresh()
  h.clock.advance(10_000)
  await h.watch.refresh()
  assert.equal(queueReads(h), 1)
  await h.watch.refresh({ full: true })
  assert.equal(queueReads(h), 2)
})

for (const [code, status] of [
  ['no-merge-queue', 'no-queue'],
  ['repository-inaccessible', 'inaccessible']
] as const) {
  test(`${code} marks the repository ${status} and stops polling it until a full refresh`, async () => {
    const h = harness({ read: refuse(code) })
    await h.watch.refresh()
    assert.equal(h.watch.nextDelayMs(), 300_000)
    h.clock.advance(3_600_000)
    await h.watch.refresh()
    assert.equal(statusOf(h), status)
    assert.equal(queueReads(h), 1)
    assert.equal(h.watch.nextDelayMs(), 300_000)
    await h.watch.refresh({ full: true })
    assert.equal(queueReads(h), 2)
  })
}

for (const code of ['rate-limited', 'unavailable', 'unexpected-response', 'configuration-invalid'] as const) {
  test(`${code} backs the repository off, keeps its standings, and recovers`, async () => {
    const h = harness({ tracking: stored412Queued, read: refuse(code, null, code === 'rate-limited' ? 120_000 : undefined) })
    await h.watch.refresh()
    const repository = h.watch.state().repositories[0]
    assert.ok(repository)
    assert.deepEqual([repository.status, repository.failures], ['failing', 1])
    assert.equal(repository.dueAt - h.clock.now(), code === 'rate-limited' ? 120_000 : 60_000)
    assert.equal(standingOf(h, 'acme/api#412')?.kind, 'queued')
    assert.equal(h.notifier.notices.length, 0)
    h.mergeQueue.read = async () => ok(readingOf(entry412))
    h.clock.advance(120_000)
    await h.watch.refresh()
    assert.deepEqual([statusOf(h), h.watch.state().repositories[0]?.failures], ['ok', 0])
  })
}

test('a repository left unread keeps its problem on show', async () => {
  const h = harness({ read: refuse('unavailable') })
  await h.watch.refresh()
  await h.watch.refresh()
  assert.equal(queueReads(h), 1)
  assert.deepEqual(h.watch.state().problems.map((p) => p.code), ['unavailable'])
})

test('a problem names the repository it is about, one of gh or of the whole run none, and a shared code is kept for each', async () => {
  const h = harness({ tracking: stored409Queued, departures: ok([leave409]), failedTests: refuse('configuration-invalid'), projects: [project, webProject], workspaces: [ws409, wsGhFails] })
  h.locator.repository = async (path) => ok({ repository: path === webProject.path ? webRepo : repo, defaultBranch: 'main' })
  h.mergeQueue.read = async (repository) => (repository.name === webRepo.name ? refuse('configuration-invalid') : emptyQueue)
  await h.watch.refresh()
  assert.deepEqual(h.watch.state().problems, [
    { code: 'cli-not-logged-in', detail: null },
    { code: 'configuration-invalid', detail: null, repository: webRepo },
    { code: 'configuration-invalid', detail: null, repository: repo }
  ])
})

test('a token that fails while a repository is read is a problem of no repository in particular', async () => {
  const h = harness({ read: refuse('secrets-unavailable') })
  await h.watch.refresh()
  assert.deepEqual(h.watch.state().problems, [{ code: 'secrets-unavailable', detail: null }])
})

test('a refused departures read backs the repository off too', async () => {
  const h = harness({ tracking: stored412Queued, departures: refuse('rate-limited', null, 120_000) })
  await h.watch.refresh()
  assert.equal(statusOf(h), 'failing')
  assert.equal(h.watch.nextDelayMs(), 120_000)
})

test('another token starts with no repository marks', async () => {
  const h = harness({ read: refuse('repository-inaccessible') })
  await h.watch.refresh()
  await h.credentials.store('mut_b', 'octo-dev')
  await h.watch.refresh()
  assert.equal(queueReads(h), 2)
})

const rejection = { code: 'credential-rejected', detail: null }
const rejectedState = { connected: false, repositories: [], tracking: EMPTY_TRACKING, others: {}, problems: [rejection] }

test('a rejected credential disconnects through the callback, says why and stops the refresh', async () => {
  let rejected = 0
  const h = harness({
    tracking: stored412Queued,
    read: refuse('credential-rejected'),
    credentialRejected: async () => {
      rejected++
    }
  })
  await h.watch.refresh()
  assert.equal(rejected, 1)
  assert.deepEqual(h.watch.state(), rejectedState)
  assert.deepEqual(h.notifier.notices, [{ kind: 'disconnected', refusal: rejection }])
  assert.deepEqual(h.store.current(), stored412Queued)
})

test('the reason for a disconnect outlasts the refreshes that follow, until the user disconnects', async () => {
  const h: Harness = harness({
    read: refuse('credential-rejected'),
    credentialRejected: async () => {
      await h.credentials.clear()
      await h.watch.refresh({ full: true })
    }
  })
  await h.watch.refresh()
  await h.watch.refresh()
  assert.deepEqual(h.watch.state(), rejectedState)
  h.watch.accountChanged(false)
  await h.watch.refresh()
  assert.deepEqual(h.watch.state(), { ...rejectedState, problems: [] })
})

test('a rejected token is given up without waiting on the notification, or it could take a newly connected one with it', async () => {
  let rejected = 0
  const h = harness({
    read: refuse('credential-rejected'),
    credentialRejected: async () => {
      rejected++
    }
  })
  h.notifier.notify = () => new Promise(() => {})
  void h.watch.refresh()
  await settled()
  assert.equal(rejected, 1)
})

test('a rejected token that could not be deleted is not used again, nor its rejection told again', async () => {
  const h = harness({ read: refuse('credential-rejected') })
  await h.watch.refresh()
  await h.watch.refresh({ full: true })
  assert.equal(queueReads(h), 1)
  assert.equal(h.notifier.notices.length, 1)
  assert.deepEqual(h.watch.state(), rejectedState)
})

test('a token connected after a rejection is used, and a first refresh that fails does not bring the old reason back', async () => {
  const h = harness({ read: refuse('credential-rejected') })
  await h.watch.refresh()
  await h.credentials.store('mut_b', 'octo-dev')
  h.watch.accountChanged(true)
  const { local } = h.workspaces
  h.workspaces.local = listingRefused
  await h.watch.refresh()
  assert.equal(h.watch.state().connected, true)
  assert.deepEqual(problemCodes(h), ['host-unavailable'])
  h.workspaces.local = local
  h.mergeQueue.read = async () => emptyQueue
  await h.watch.refresh()
  assert.deepEqual([h.watch.state().connected, problemCodes(h)], [true, []])
})

test('a credential rejected while departures are read saves nothing either', async () => {
  let rejected = 0
  const h = harness({
    tracking: stored412Queued,
    departures: refuse('credential-rejected'),
    credentialRejected: async () => {
      rejected++
    }
  })
  await h.watch.refresh()
  assert.equal(rejected, 1)
  assert.equal(h.watch.state().connected, false)
  assert.deepEqual(h.store.current(), stored412Queued)
})

test('the callback may itself refresh: a rejected credential does not wait on its own refresh', async () => {
  const h: Harness = harness({
    read: refuse('credential-rejected'),
    credentialRejected: async () => {
      await h.credentials.clear()
      await h.watch.refresh({ full: true })
    }
  })
  await h.watch.refresh() // would never resolve if the callback ran inside the flight
  assert.equal(h.watch.state().connected, false)
})

test('callers waiting on a refresh that is rejected do not report the rejection again', async () => {
  let rejected = 0
  const h = harness({
    credentialRejected: async () => {
      rejected++
    }
  })
  const read = held(h)
  const first = h.watch.refresh()
  const second = h.watch.refresh({ full: true })
  read.release(refuse('credential-rejected'))
  await Promise.all([first, second])
  assert.equal(rejected, 1)
  assert.equal(queueReads(h), 1)
})

test('a rejection of a token that has since been replaced does not disconnect the new one', async () => {
  let rejected = 0
  const h = harness({
    credentialRejected: async () => {
      rejected++
    }
  })
  const read = held(h)
  const refresh = h.watch.refresh()
  await read.started
  await h.credentials.store('mut_b', 'octo-dev')
  read.release(refuse('credential-rejected'))
  await refresh
  assert.equal(rejected, 0)
})

test('nextDelayMs is the idle interval when disconnected or without repositories, and never under one second', async () => {
  const h = harness({ token: null })
  await h.watch.refresh()
  assert.equal(h.watch.nextDelayMs(), 300_000)
  const due = harness()
  await due.watch.refresh()
  due.clock.advance(400_000)
  assert.equal(due.watch.nextDelayMs(), 1_000)
})

test('refreshes never overlap: a call made during one waits for it, and a full call then runs once more', async () => {
  const h = harness()
  const read = held(h)
  const first = h.watch.refresh()
  const second = h.watch.refresh()
  const third = h.watch.refresh({ full: true })
  read.release(emptyQueue)
  await Promise.all([first, second, third])
  assert.equal(queueReads(h), 2) // the first, then one full run for the waiters
})

for (const over of [{ localRefusal: 'host-unavailable' }, { projectsRefusal: 'host-unavailable' }] as const) {
  test(`a refused listing (${Object.keys(over)[0]}) changes nothing that is stored and says why`, async () => {
    const before = { ...stored409LeftAnd412Queued, dispatches: [dispatchLogin] }
    const h = harness({ tracking: before, ...over })
    await h.watch.restore()
    await h.watch.refresh()
    assert.deepEqual(h.store.current(), before)
    assert.deepEqual(h.watch.state().tracking, before)
    assert.equal(h.watch.state().connected, true)
    assert.deepEqual(h.watch.state().problems, [{ code: 'host-unavailable', detail: null }])
    assert.deepEqual([h.locator.calls.length, h.mergeQueue.calls.length, h.notifier.notices.length], [0, 0, 0])
  })
}

const listingRefused = async () => refuse('host-unavailable')
const problemCodes = (h: Harness) => h.watch.state().problems.map((p) => p.code)

test('a token that cannot be read is a failed run: the state held stays on show with the reason, and the retry backs off', async () => {
  const h = harness({ tracking: stored409LeftAnd412Queued, read: ok(readingOf(entry412)) })
  await h.watch.refresh()
  const before = { state: h.watch.state(), stored: h.store.current(), calls: h.workspaces.calls.length }
  const { token } = h.credentials
  h.credentials.token = tokenUnreadable
  await h.watch.refresh()
  assert.deepEqual(h.watch.state(), { ...before.state, problems: [{ code: 'secrets-unavailable', detail: null }] })
  assert.deepEqual([h.store.current(), h.workspaces.calls.length], [before.stored, before.calls])
  assert.equal(h.watch.nextDelayMs(), 60_000)
  await h.watch.refresh()
  assert.equal(h.watch.nextDelayMs(), 120_000)
  h.credentials.token = token
  await h.watch.refresh()
  assert.deepEqual(problemCodes(h), [])
})

test('a token that cannot be read does not connect a disconnected plugin', async () => {
  const h = harness({ token: null })
  await h.watch.refresh()
  h.credentials.token = tokenUnreadable
  await h.watch.refresh()
  assert.equal(h.watch.state().connected, false)
})

const unreadableProblem = [{ code: 'secrets-unavailable', detail: null }]

test('an account just connected shows as connected though its token cannot be read back', async () => {
  const h = harness({ token: null })
  await h.watch.refresh()
  h.watch.accountChanged(true)
  h.credentials.token = tokenUnreadable
  await h.watch.refresh()
  assert.deepEqual(h.watch.state(), { connected: true, repositories: [], tracking: EMPTY_TRACKING, others: {}, problems: unreadableProblem })
})

test('an account just left shows nothing more, though whether its token is gone cannot be read, a run under way included', async () => {
  for (const underWay of [false, true]) {
    const h = harness({ tracking: stored409Left })
    await h.watch.refresh()
    const read = held(h)
    const refresh = underWay ? h.watch.refresh({ full: true }) : null
    if (refresh) await read.started
    h.watch.accountChanged(false)
    h.credentials.token = tokenUnreadable
    read.release(emptyQueue)
    await (refresh ?? h.watch.refresh())
    assert.deepEqual(h.watch.state(), { connected: false, repositories: [], tracking: EMPTY_TRACKING, others: {}, problems: unreadableProblem })
  }
})

test("the reason restore gave goes with the first run, even one that fails for another", async () => {
  const h = harness({ localRefusal: 'host-unavailable' })
  const { token } = h.credentials
  h.credentials.token = tokenUnreadable
  await h.watch.restore()
  h.credentials.token = token
  await h.watch.refresh()
  assert.deepEqual(problemCodes(h), ['host-unavailable'])
  assert.equal(h.watch.nextDelayMs(), 60_000)
})

test('a token that can no longer be read during a run fails it: whose results they are is unknown, so none are saved or notified', async () => {
  const h = harness({ tracking: stored409Queued, departures: ok([leave409]) })
  await h.watch.restore()
  const { token } = h.credentials
  const read = held(h)
  const refresh = h.watch.refresh()
  await read.started
  h.credentials.token = tokenUnreadable
  read.release(emptyQueue)
  await refresh
  assert.deepEqual(h.store.current(), stored409Queued)
  assert.deepEqual(h.watch.state(), { connected: true, repositories: [], tracking: stored409Queued, others: {}, problems: [{ code: 'secrets-unavailable', detail: null }] })
  assert.deepEqual(h.notifier.notices, [])
  h.credentials.token = token
  await h.watch.refresh()
  assert.equal(h.notifier.notices.length, 1)
})

test('a run in which Mergify could not be asked for want of the token fails as a whole, though the token is readable again', async () => {
  const h = harness({ tracking: stored409Queued, departures: ok([leave409]), failedTests: refuse('secrets-unavailable') })
  await h.watch.restore()
  await h.watch.refresh()
  assert.deepEqual(h.store.current(), stored409Queued)
  assert.deepEqual(problemCodes(h), ['secrets-unavailable'])
  assert.equal(h.watch.nextDelayMs(), 60_000)
})

test('a listing refused while the token cannot be read is still told: that is no change of account', async () => {
  const h = harness()
  await h.watch.restore()
  h.workspaces.local = async () => {
    h.credentials.token = tokenUnreadable
    return refuse('host-unavailable')
  }
  await h.watch.refresh()
  assert.equal(h.watch.state().connected, true)
  assert.deepEqual(problemCodes(h), ['host-unavailable'])
})

test('a first refresh that fails after connecting still shows the account as connected', async () => {
  const h = harness({ localRefusal: 'host-unavailable' })
  await h.watch.refresh()
  assert.equal(h.watch.state().connected, true)
})

test('a failed run adds its reason to the problems already on show, in place of the last failed run', async () => {
  const h = harness({ read: refuse('unavailable') })
  await h.watch.refresh()
  const { local } = h.workspaces
  h.workspaces.local = listingRefused
  await h.watch.refresh()
  await h.watch.refresh()
  assert.deepEqual(problemCodes(h), ['unavailable', 'host-unavailable'])
  h.workspaces.local = async () => {
    throw new Error('the worker channel closed')
  }
  await assert.rejects(h.watch.refresh())
  assert.deepEqual(problemCodes(h), ['unavailable', 'unknown'])
  h.workspaces.local = local
  await h.watch.refresh()
  assert.deepEqual(problemCodes(h), ['unavailable'])
})

test('a listing refused after the token changed is not published', async () => {
  const h = harness()
  await h.watch.restore()
  h.workspaces.local = async () => {
    await h.credentials.store('mut_b', 'octo-dev')
    return refuse('host-unavailable')
  }
  let heard = 0
  h.watch.subscribe(() => {
    heard += 1
  })
  await h.watch.refresh()
  assert.equal(heard, 0)
  assert.deepEqual(h.watch.state().problems, [])
})

test('failed runs back off and a completed one resets them', async () => {
  const h = harness({ read: ok(readingOf(entry412)) })
  const { local } = h.workspaces
  h.workspaces.local = listingRefused
  await h.watch.refresh()
  assert.equal(h.watch.nextDelayMs(), 60_000)
  await h.watch.refresh() // asked for, so it runs at once
  assert.equal(h.watch.nextDelayMs(), 120_000)
  h.clock.advance(20_000)
  assert.equal(h.watch.nextDelayMs(), 100_000)
  h.workspaces.local = local
  await h.watch.refresh()
  assert.equal(h.watch.nextDelayMs(), 30_000)
  h.workspaces.local = listingRefused
  await h.watch.refresh()
  assert.equal(h.watch.nextDelayMs(), 60_000)
})

test('a run that throws backs off too, keeps the state it had, and rejects', async () => {
  const h = harness({ tracking: stored412Queued })
  await h.watch.restore()
  h.mergeQueue.read = async () => {
    throw new Error('socket closed')
  }
  await assert.rejects(h.watch.refresh(), /socket closed/)
  assert.deepEqual(h.watch.state().tracking, stored412Queued)
  assert.deepEqual(h.store.current(), stored412Queued)
  assert.deepEqual(h.watch.state().problems, [{ code: 'unknown', detail: null }])
  assert.equal(h.watch.nextDelayMs(), 60_000)
})

test('runs that fail before the intervals were ever read back off as well', async () => {
  const h = harness({
    intervals: async () => {
      throw new Error('settings unavailable')
    }
  })
  await assert.rejects(h.watch.refresh())
  await assert.rejects(h.watch.refresh())
  assert.equal(h.watch.nextDelayMs(), 4_000)
  assert.deepEqual(problemCodes(h), ['unknown'])
})

test('a caller waiting on a run that fails still gets the next one', async () => {
  const h = harness()
  const read = held(h)
  const first = h.watch.refresh()
  await read.started
  const second = h.watch.refresh({ full: true })
  h.mergeQueue.read = async () => emptyQueue
  read.release(Promise.reject(new Error('socket closed')))
  await Promise.all([first, second])
  assert.equal(queueReads(h), 2)
  assert.deepEqual(h.watch.state().problems, [])
})

test('a full refresh that fails is made good by the run a plain caller was waiting for', async () => {
  const h = harness()
  await h.watch.refresh()
  const read = held(h)
  const full = h.watch.refresh({ full: true })
  await read.started
  const plain = h.watch.refresh()
  h.mergeQueue.read = async () => emptyQueue
  read.release(Promise.reject(new Error('socket closed')))
  await Promise.all([full, plain])
  assert.equal(queueReads(h), 3) // the queue is not due, so a plain run would have left it unread
})

test('the flight rejects when the run that followed fails as well', async () => {
  const h = harness()
  const read = held(h)
  const first = h.watch.refresh()
  await read.started
  const second = h.watch.refresh()
  read.release(Promise.reject(new Error('socket closed')))
  const outcomes = await Promise.allSettled([first, second])
  assert.deepEqual(outcomes.map((outcome) => outcome.status), ['rejected', 'rejected'])
  assert.equal(queueReads(h), 2)
})

test('subscribers told of a completed run already see its schedule', async () => {
  const h = harness()
  const { local } = h.workspaces
  h.workspaces.local = listingRefused
  await h.watch.refresh()
  h.workspaces.local = local
  const delays: number[] = []
  h.watch.subscribe(() => delays.push(h.watch.nextDelayMs()))
  await h.watch.refresh()
  await h.credentials.clear()
  await h.watch.refresh()
  assert.deepEqual(delays, [300_000, 300_000])
})

test('runs that throw after publishing count as failed in a row too', async () => {
  const h = harness({ tracking: stored409Queued, departures: ok([leave409]) })
  h.notifier.notify = async () => {
    throw new Error('notifications unavailable')
  }
  await assert.rejects(h.watch.refresh())
  await h.store.update(() => stored409Queued)
  await assert.rejects(h.watch.refresh({ full: true }))
  assert.equal(h.watch.nextDelayMs(), 120_000)
})

const web = { owner: 'acme', name: 'web' }
const reposRead = (h: Harness) => readArgs(h).map(([repository]) => repository)

/** As `harness`, with the #418 workspace checked out from a second repository, which no project holds. */
function twoRepositories(over: Parameters<typeof harness>[0] = {}) {
  const h = harness({ workspaces: [ws412, { ...ws418, projectId: null }], ...over })
  h.locator.repository = async (path) => ok({ repository: path === ws418.path ? web : repo, defaultBranch: 'main' })
  return h
}

test('a named repository is read now though it is not due', async () => {
  const h = harness()
  await h.watch.refresh()
  h.clock.advance(10_000)
  await h.watch.refresh({ repository: repo })
  assert.equal(queueReads(h), 2)
})

test('naming a repository that is backing off does not read it', async () => {
  const h = harness({ read: refuse('unavailable') })
  await h.watch.refresh()
  await h.watch.refresh({ repository: repo })
  assert.equal(queueReads(h), 1)
  h.clock.advance(600_000)
  await h.watch.refresh({ repository: repo })
  assert.equal(queueReads(h), 2)
})

test('naming a repository that has no queue, or is out of reach, leaves it marked', async () => {
  for (const code of ['no-merge-queue', 'repository-inaccessible'] as const) {
    const h = harness({ read: refuse(code) })
    await h.watch.refresh()
    h.clock.advance(600_000)
    await h.watch.refresh({ repository: repo })
    assert.equal(queueReads(h), 1)
  }
})

test('naming a repository leaves the others to their own schedule', async () => {
  const h = twoRepositories()
  await h.watch.refresh()
  h.clock.advance(10_000)
  await h.watch.refresh({ repository: web })
  assert.deepEqual(reposRead(h).slice(2), [web])
})

test('repositories named during a run are all read by the one run that follows', async () => {
  const h = twoRepositories()
  const read = held(h)
  const calls = [h.watch.refresh(), h.watch.refresh({ repository: repo }), h.watch.refresh({ repository: web }), h.watch.refresh()]
  read.release(emptyQueue)
  await Promise.all(calls)
  assert.deepEqual(reposRead(h).slice(2).map((r) => repositoryKey(r as typeof repo)).sort(), ['acme/api', 'acme/web'])
})

test('a repository named by a run that fails is read by the one a waiting caller gets', async () => {
  const h = harness()
  await h.watch.refresh()
  const read = held(h)
  const named = h.watch.refresh({ repository: repo })
  await read.started
  const plain = h.watch.refresh()
  h.mergeQueue.read = async () => emptyQueue
  read.release(Promise.reject(new Error('socket closed')))
  await Promise.all([named, plain])
  assert.equal(queueReads(h), 3)
})

/** A run that names `repository` fails before it reads any queue, with nobody waiting for the next one. */
async function failNaming(h: Harness, repository: typeof repo) {
  const { local } = h.workspaces
  h.workspaces.local = listingRefused
  await h.watch.refresh({ repository })
  h.workspaces.local = local
}

test('a repository named by a run that failed is read by the next plain one, once, and no other is', async () => {
  const h = twoRepositories()
  await h.watch.refresh()
  await failNaming(h, web)
  await failNaming(h, web)
  assert.equal(queueReads(h), 2)
  await h.watch.refresh()
  assert.deepEqual(reposRead(h).slice(2), [web])
  await h.watch.refresh()
  assert.equal(queueReads(h), 3)
})

test('a repository named by a run that failed keeps its back-off', async () => {
  const h = harness({ read: refuse('unavailable') })
  await h.watch.refresh()
  await failNaming(h, repo)
  await h.watch.refresh()
  assert.equal(queueReads(h), 1)
})

const queueOf = (h: Harness) => h.watch.state().repositories[0]?.queue

test('the whole queue of a repository is held as last read, whoever the pull requests are from', async () => {
  const reading = { ...readingOf(entry412, { ...entry412, number: 700, position: 2 }), pause: { reason: 'Release in progress' } }
  const h = harness({ read: ok(reading) })
  await h.watch.refresh()
  assert.deepEqual(queueOf(h), reading)
  h.clock.advance(10_000)
  await h.watch.refresh()
  assert.equal(queueReads(h), 1)
  assert.deepEqual(queueOf(h), reading)
})

test('a queue that cannot be read for now stays as last read, even on a full refresh; one that was never read is unknown', async () => {
  for (const code of ['unavailable', 'rate-limited'] as const) {
    const h = harness({ read: ok(readingOf(entry412)) })
    await h.watch.refresh()
    h.mergeQueue.read = async () => refuse(code)
    await h.watch.refresh({ full: true })
    assert.deepEqual([statusOf(h), queueOf(h)], ['failing', readingOf(entry412)])
  }
  const never = harness({ read: refuse('unavailable') })
  await never.watch.refresh()
  assert.equal(queueOf(never), null)
})

test('a queue that is gone, out of reach or of another account is not held on to', async () => {
  for (const code of ['no-merge-queue', 'repository-inaccessible'] as const) {
    const h = harness({ read: ok(readingOf(entry412)) })
    await h.watch.refresh()
    h.mergeQueue.read = async () => refuse(code)
    await h.watch.refresh({ full: true })
    assert.equal(queueOf(h), null)
  }
  const h = harness({ read: ok(readingOf(entry412)) })
  await h.watch.refresh()
  await h.credentials.store('mut_b', 'octo-dev')
  h.mergeQueue.read = async () => refuse('unavailable')
  await h.watch.refresh()
  assert.equal(queueOf(h), null)
})

/** The branches whose pull request may have been asked about again, with how old an answer was allowed to be. */
const agedLookups = (h: Harness) =>
  h.locator.calls.flatMap(({ method, args }) => {
    const { maxAgeMs } = (args[2] as { maxAgeMs?: number } | undefined) ?? {}
    return method === 'pullRequest' && maxAgeMs !== undefined ? [[args[1], maxAgeMs]] : []
  })

test('what GitHub says of the open pull requests of the focused repository is at most a minute old after a refresh', async () => {
  const rows = { ...stored412.pullRequests, ...stored418Ready.pullRequests }
  const h = twoRepositories({ shown: repo, tracking: { ...EMPTY_TRACKING, pullRequests: rows }, workspaces: [ws412, { ...ws418, projectId: null }, { ...ws409, branch: 'main' }] })
  await h.watch.refresh()
  assert.deepEqual(agedLookups(h), [['fix/cache-eviction', 60_000]])
  const nowhere = harness({ tracking: stored412 })
  await nowhere.watch.refresh()
  assert.deepEqual(agedLookups(nowhere), [])
})

test('a pull request that has merged or was closed is not asked about again', async () => {
  const row = stored412.pullRequests['acme/api#412']
  for (const state of ['merged', 'closed', 'draft'] as const) {
    const h = harness({ shown: repo, workspaces: [ws412], tracking: { ...EMPTY_TRACKING, pullRequests: { 'acme/api#412': { ...row, state } } } })
    await h.watch.refresh()
    assert.equal(agedLookups(h).length, state === 'draft' ? 1 : 0)
  }
})

test('a row takes the facts of the latest lookup, and keeps those it has while gh cannot answer', async () => {
  const h = harness({ shown: repo, tracking: stored412, workspaces: [ws412] })
  const facts = { title: 'Evict entries', updatedAt: h.clock.now(), checks: { passed: 4, failed: 0, running: 0 } }
  h.locator.pullRequest = async (_, branch) => ok({ ...openPullRequest(412, branch), ...facts })
  await h.watch.refresh()
  const factsOf = () => {
    const { title, updatedAt, checks } = h.watch.state().tracking.pullRequests['acme/api#412'] ?? {}
    return { title, updatedAt, checks }
  }
  assert.deepEqual(factsOf(), facts)
  h.locator.pullRequest = async () => refuse('unavailable')
  await h.watch.refresh()
  assert.deepEqual(factsOf(), facts)
})

const branchesRead = (h: Harness) => readArgs(h).map(([, branch]) => branch)
const intoRelease = (number: number, branch: string) => ({ ...openPullRequest(number, branch), base: 'release' })
/** #418 is to merge into `release`; the queue of each branch answers with these. */
function twoQueues(queues: Record<string, Result<QueueReading>>, over: Parameters<typeof harness>[0] = {}) {
  const h = harness({ workspaces: [ws418], pullRequests: { 'chore/bump-deps': intoRelease(418, 'chore/bump-deps') }, ...over })
  h.mergeQueue.read = async (_, branch) => queues[branch ?? ''] ?? emptyQueue
  return h
}
const entry418 = { ...entry412, number: 418 }

test('a pull request is looked for in the queue of the branch it is to merge into, and the queue on show is that of the default branch', async () => {
  const h = twoQueues({ main: ok(readingOf(entry412)), release: ok(readingOf(entry418)) })
  await h.watch.refresh()
  assert.deepEqual(standingOf(h, 'acme/api#418'), { kind: 'queued', entry: entry418 })
  assert.deepEqual(queueOf(h), readingOf(entry412))
})

test('a pull request of the user that is not checked out is followed through the queue of its branch, and its merge notified', async () => {
  const queues: Record<string, Result<QueueReading>> = { release: ok(readingOf(entry418)) }
  const h = twoQueues(queues, { workspaces: [], mine: [intoRelease(418, 'octo-dev-patch-1')] })
  await h.watch.refresh()
  assert.deepEqual(standingOf(h, 'acme/api#418'), { kind: 'queued', entry: entry418 })
  queues.release = emptyQueue
  h.mergeQueue.departuresSince = async () => ok([{ ...leave409, number: 418, at: h.clock.now(), merged: true, checksFailed: false }])
  h.clock.advance(30_000)
  await h.watch.refresh()
  assert.deepEqual(h.notifier.notices, [{ kind: 'merged', pullRequest: ref418, branch: 'octo-dev-patch-1' }])
})

test('a pull request that was taken to have left is back once the queue of its branch lists it', async () => {
  const h = twoQueues({ release: ok(readingOf(entry418)) })
  await h.watch.refresh()
  await setStanding(h, 'acme/api#418', { kind: 'left', at: h.clock.now(), checksFailed: false, reason: null, batchId: null, failedChecks: [], seen: true })
  h.clock.advance(300_000)
  await h.watch.refresh()
  assert.equal(standingOf(h, 'acme/api#418')?.kind, 'queued')
})

test('while the queue of its branch cannot be read, a queued pull request keeps its standing', async () => {
  const queues: Record<string, Result<QueueReading>> = { release: ok(readingOf(entry418)) }
  const h = twoQueues(queues)
  await h.watch.refresh()
  queues.release = refuse('unavailable')
  h.clock.advance(30_000)
  await h.watch.refresh()
  assert.deepEqual([standingOf(h, 'acme/api#418')?.kind, h.watch.state().repositories[0]?.status, h.notifier.notices], ['queued', 'failing', []])
})

test('the queue of each branch is read once, and none for a pull request that is closed', async () => {
  const h = twoQueues({}, {
    workspaces: [ws409, ws412, ws418],
    pullRequests: { 'chore/bump-deps': intoRelease(418, 'chore/bump-deps'), 'fix/cache-eviction': intoRelease(412, 'fix/cache-eviction'), 'fix/login-timeout': { ...openPullRequest(409, 'fix/login-timeout'), state: 'closed', base: 'old-release' } }
  })
  await h.watch.refresh()
  assert.deepEqual(branchesRead(h), ['main', 'release'])
})

test('with the default branch unknown, the queue on show is the one Mergify chooses, not that of a pull request', async () => {
  const h = twoQueues({ '': ok(readingOf(entry412)), release: ok(readingOf(entry418)) })
  h.locator.repository = async () => ok({ repository: repo, defaultBranch: '' })
  await h.watch.refresh()
  assert.deepEqual(branchesRead(h), [null, 'release'])
  assert.deepEqual([queueOf(h), standingOf(h, 'acme/api#418')?.kind], [readingOf(entry412), 'queued'])
})

const listing = (readiness: [number, 'ready' | 'waiting'][]) => async () => ok(new Map(readiness))
const readinessOf = (h: ReturnType<typeof harness>) => Object.fromEntries(Object.values(h.store.current().pullRequests).map(({ ref, readiness }) => [ref.number, readiness]))

test('a pull request that is not queued is known to be ready or to wait, by its base branch, in one request for each', async () => {
  const h = harness({ pullRequests: { 'chore/bump-deps': intoRelease(418, 'chore/bump-deps') } })
  h.mergeQueue.unqueued = async (_, base) => ok(new Map(base === 'main' ? [[412, 'ready' as const]] : [[418, 'waiting' as const]]))
  await h.watch.refresh()
  assert.deepEqual(readinessOf(h), { 412: 'ready', 418: 'waiting' })
  assert.deepEqual(h.mergeQueue.calls.filter(({ method }) => method === 'unqueued').map(({ args }) => args[1]).sort(), ['main', 'release'])
})

test('with nothing to know it of, Mergify is not asked; a refusal is no problem, and leaves it unknown', async () => {
  const h = harness({ workspaces: [ws412], read: ok(readingOf(entry412)) })
  await h.watch.refresh()
  assert.ok(!h.mergeQueue.calls.some(({ method }) => method === 'unqueued'))
  const refused = harness({ workspaces: [ws418] })
  refused.mergeQueue.unqueued = async () => refuse('rate-limited')
  await refused.watch.refresh()
  assert.deepEqual([readinessOf(refused), refused.watch.state().problems], [{ 418: null }, []])
})

test('a request that waits for the conditions of the queue stays, is read at the idle interval, and ends when Mergify does not know of it', async () => {
  const h = harness({ workspaces: [ws418] })
  await h.watch.refresh()
  await setStanding(h, 'acme/api#418', { kind: 'requested', at: h.clock.now() })
  const kind = () => h.store.current().pullRequests['acme/api#418']?.standing.kind
  h.clock.advance(300_000)
  await h.watch.refresh()
  assert.deepEqual([kind(), h.watch.nextDelayMs()], ['requested', 300_000])
  h.mergeQueue.unqueued = listing([])
  h.clock.advance(300_000)
  await h.watch.refresh()
  assert.equal(kind(), 'requested')
  h.mergeQueue.unqueued = listing([[418, 'waiting']])
  h.clock.advance(300_000)
  await h.watch.refresh()
  assert.deepEqual([kind(), readinessOf(h)], ['not-queued', { 418: 'waiting' }])
})

test('a request that Mergify has cancelled is notified once', async () => {
  const h = harness({ workspaces: [ws418] })
  await h.watch.refresh()
  await setStanding(h, 'acme/api#418', { kind: 'requested', at: h.clock.now() })
  h.mergeQueue.unqueued = listing([[418, 'waiting']])
  h.clock.advance(300_000)
  await h.watch.refresh()
  h.clock.advance(300_000)
  await h.watch.refresh()
  assert.deepEqual(h.notifier.notices, [{ kind: 'cancelled', pullRequest: ref418, branch: 'chore/bump-deps' }])
})

for (const [state, standing, notices] of [['merged', 'merged', ['merged']], ['closed', 'not-queued', []]] as const) {
  test(`a request whose pull request was ${state} by hand ends, once Mergify has had its time`, async () => {
    const h = harness({ workspaces: [ws418], freshState: { 'chore/bump-deps': state } })
    await h.watch.refresh()
    await setStanding(h, 'acme/api#418', { kind: 'requested', at: h.clock.now() })
    await h.watch.refresh({ full: true })
    assert.deepEqual([standingOf(h, 'acme/api#418')?.kind, freshLookups(h).length], ['requested', 0])
    h.clock.advance(300_000)
    await h.watch.refresh()
    assert.deepEqual([standingOf(h, 'acme/api#418')?.kind, h.notifier.notices.map(({ kind }) => kind)], [standing, notices])
  })
}

test('a request is given up when no checkout of its repository is left to follow it from, and its repository with it', async () => {
  const h = harness({ workspaces: [], projects: [], tracking: stored409Requested })
  await h.watch.refresh()
  assert.equal(standingOf(h, 'acme/api#409')?.kind, 'requested')
  h.clock.advance(300_000)
  await h.watch.refresh()
  await h.watch.refresh()
  assert.deepEqual([h.watch.state().tracking.pullRequests, h.watch.state().repositories], [{}, []])
})

test('an interval that is changed counts from the last read, for repositories that are not due yet as well', async () => {
  let idleMs = 3_600_000
  const h = harness({ intervals: async () => ({ activeMs: 30_000, idleMs }) })
  await h.watch.refresh()
  assert.equal(h.watch.nextDelayMs(), 3_600_000)
  h.clock.advance(20_000)
  idleMs = 60_000
  await h.watch.refresh()
  assert.equal(h.mergeQueue.calls.filter(({ method }) => method === 'read').length, 1)
  assert.equal(h.watch.nextDelayMs(), 40_000)
})

const othersOf = (h: Harness) => Object.values(h.watch.state().others).map(({ ref, standing, readiness }) => [ref.number, standing.kind, readiness])

test('the pull requests of others show how they stand in the queue of their branch, but are not stored, told of or polled for', async () => {
  const queues: Record<string, Result<QueueReading>> = { release: ok(readingOf(entry418)) }
  const h = twoQueues(queues, { workspaces: [], shown: repo, others: [intoRelease(418, 'renovate/linter'), openPullRequest(430, 'renovate/base')] })
  h.mergeQueue.unqueued = async (_, base) => ok(new Map(base === 'main' ? [[430, 'waiting' as const]] : []))
  await h.watch.refresh()
  assert.deepEqual(othersOf(h), [[418, 'queued', null], [430, 'not-queued', 'waiting']])
  assert.deepEqual([h.store.current().pullRequests, h.watch.nextDelayMs()], [{}, 300_000])
  queues.release = emptyQueue
  h.clock.advance(300_000)
  await h.watch.refresh()
  assert.deepEqual([othersOf(h)[0], h.notifier.notices], [[418, 'not-queued', null], []])
  assert.ok(!h.mergeQueue.calls.some(({ method }) => method === 'departuresSince'))
})

test('between two readings the pull requests of others stay as they stood', async () => {
  const h = twoQueues({ release: ok(readingOf(entry418)) }, { workspaces: [], shown: repo, others: [intoRelease(418, 'renovate/linter')] })
  await h.watch.refresh()
  await h.watch.refresh()
  assert.deepEqual([othersOf(h), branchesRead(h)], [[[418, 'queued', null]], ['main', 'release']])
})

test('when the pull requests of others are first asked for, the queues are read at once to tell how they stand', async () => {
  const over: Parameters<typeof harness>[0] = { workspaces: [], shown: repo }
  const h = harness(over)
  h.mergeQueue.read = async (_, branch) => (branch === 'release' ? ok(readingOf(entry418)) : emptyQueue)
  await h.watch.refresh()
  over.others = [intoRelease(418, 'renovate/linter')]
  await h.watch.refresh()
  assert.deepEqual(othersOf(h), [[418, 'queued', null]])
  over.others = undefined
  await h.watch.refresh()
  assert.deepEqual([othersOf(h), branchesRead(h)], [[], ['main', 'main', 'release']])
})

test('a pull request of others that merged after the user queued it is not offered again while GitHub still lists it', async () => {
  const h = harness({ workspaces: [], tracking: stored412Queued, shown: repo, others: [openPullRequest(412, 'fix/cache-eviction')] })
  h.mergeQueue.departuresSince = async () => ok([{ ...leave409, number: 412, at: h.clock.now(), merged: true, checksFailed: false }])
  for (let run = 0; run < 3; run += 1) {
    await h.watch.refresh({ full: true })
    h.clock.advance(30_000)
  }
  assert.deepEqual([h.watch.state().tracking.pullRequests, othersOf(h)], [{}, [[412, 'merged', null]]])
})

test('a pull request of others that the user queues during a refresh is shown once, as followed', async () => {
  const h = harness({ workspaces: [], shown: repo, others: [openPullRequest(412, 'fix/cache-eviction')] })
  h.mergeQueue.read = async () => {
    await h.store.update((latest) => ({ ...latest, pullRequests: stored412Queued.pullRequests }))
    return emptyQueue
  }
  await h.watch.refresh()
  assert.deepEqual([Object.keys(h.watch.state().tracking.pullRequests), othersOf(h)], [['acme/api#412'], []])
})

test('a branch that only pull requests of others are to merge into, and whose queue cannot be read, leaves the rest as read', async () => {
  const h = twoQueues({ main: ok(readingOf(entry412)), stack: refuse('rate-limited'), release: ok(readingOf(entry418)) }, {
    workspaces: [ws412], shown: repo,
    others: [{ ...openPullRequest(430, 'stack/2'), base: 'stack' }, openPullRequest(431, 'renovate/base')]
  })
  h.mergeQueue.unqueued = async () => ok(new Map([[430, 'waiting' as const], [431, 'waiting' as const]]))
  await h.watch.refresh()
  assert.equal(standingOf(h, 'acme/api#412')?.kind, 'queued')
  assert.deepEqual([h.watch.state().repositories[0]?.status, h.watch.state().problems], ['ok', []])
  assert.deepEqual(othersOf(h), [[430, 'not-queued', null], [431, 'not-queued', 'waiting']])
})

test('after one refusal no more branches are asked about for the pull requests of others', async () => {
  const h = twoQueues({ 'stack/1': refuse('rate-limited') }, { workspaces: [], shown: repo, others: ['stack/1', 'stack/2'].map((base, i) => ({ ...openPullRequest(430 + i, `stack/${i + 2}`), base })) })
  await h.watch.refresh()
  assert.deepEqual(branchesRead(h), ['main', 'stack/1'])
})
