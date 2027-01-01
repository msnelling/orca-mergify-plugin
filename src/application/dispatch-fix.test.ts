import { assert, test } from 'orca/testing'

import { testReading } from '../domain/fixtures.ts'
import type { FixTarget } from '../domain/fix-dispatch.ts'
import type { TestFacts } from '../domain/test-facts.ts'
import { createFixDispatcher } from './dispatch-fix.ts'
import { fakeClock, fakeLauncher, fakeLocator, fakeStore, fakeTestHealth, fakeWorkspaces } from './fakes.ts'
import { EMPTY_TRACKING, type FixAgentLauncher, type LaunchedFix, type LocalProject, ok, type Result, refuse, type TestHealth, type TrackingState } from './ports.ts'
import { dispatchLogin, project, ref409, repo } from './watch-harness.ts'

const pApiAgain: LocalProject = { id: 'p-api-2', path: '/work/api-2' }
const pOther: LocalProject = { id: 'p-web', path: '/work/web' }
const testLogin = dispatchLogin.target
const checkLint: FixTarget = { kind: 'check', pullRequest: ref409, checkName: 'build / lint' }
const launched: LaunchedFix = { workspaceId: 'identity:ws-fix', branch: 'fix/flaky-test-login-timeout', agentStarted: true }

const at = Date.parse('2026-12-31T02:25:46Z')
const SENT_AT = at + 3_600_000
const loginReading = testReading({ since: at })
const loginFacts: TestFacts = {
  profile: { failureRate: 0.082, successRate: 0.918, lastFailureAt: at, lastSuccessAt: at, file: null, functionName: null, framework: null, frameworkVersion: null, language: null },
  changes: [{ at, health: 'flaky', exceptionType: null, pullRequest: { number: 405, title: 'Change 405' } }],
  failures: [{ exceptionType: 'TimeoutError', message: 'login took 31s', count: 14, lastAt: at }]
}

type Answer<M extends keyof TestHealth> = Awaited<ReturnType<TestHealth[M]>>
type Request = Parameters<FixAgentLauncher['launch']>[0]

type Overrides = {
  projects?: LocalProject[]
  projectsRefusal?: Result<never>
  /** By project path, in place of the repository that path holds. */
  lookups?: Record<string, Result<never>>
  defaultBranch?: string
  asDraft?: boolean
  tracking?: TrackingState
  launch?: Result<LaunchedFix>
  /** Holds the launch until `release` is called. */
  slowLaunch?: boolean
  tests?: Answer<'tests'>
  facts?: Answer<'facts'>
}

function make(over: Overrides = {}) {
  const testHealth = fakeTestHealth()
  testHealth.tests = async () => over.tests ?? ok({ readings: [loginReading], truncated: false })
  testHealth.facts = async () => over.facts ?? ok(loginFacts)

  const launcher = fakeLauncher()
  let release = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  launcher.launch = async () => {
    if (over.slowLaunch) await gate
    return over.launch ?? ok(launched)
  }

  const workspaces = fakeWorkspaces()
  workspaces.projects = async () => over.projectsRefusal ?? ok(over.projects ?? [project])

  const locator = fakeLocator()
  locator.repository = async (path) => {
    const refused = over.lookups?.[path]
    if (refused) return refused
    return ok({ repository: path === pOther.path ? { owner: 'acme', name: 'web' } : repo, defaultBranch: over.defaultBranch ?? 'main' })
  }

  const store = fakeStore(over.tracking)
  let refreshes = 0
  const fix = createFixDispatcher({
    testHealth,
    launcher,
    workspaces,
    locator,
    store,
    clock: fakeClock(SENT_AT),
    preferences: async () => ({ agent: 'claude', asDraft: over.asDraft ?? false }),
    refresh: async () => {
      refreshes += 1
    }
  })
  const sent = () => launcher.calls[0]?.args[0] as Request
  return { fix, testHealth, launcher, store, release, sent, refreshes: () => refreshes }
}

test('a backlog test is fixed in the first local project of its repository, from the default branch', async () => {
  const m = make()
  const r = await m.fix.dispatch(testLogin, null)
  const sent = m.sent()
  assert.deepEqual({ ...sent, brief: undefined }, { projectId: 'p-api', name: 'fix-flaky-test-login-timeout', baseBranch: 'main', agent: 'claude', brief: undefined })
  for (const part of ['test_login_timeout', 'Now: flaky, high impact', 'TimeoutError', 'CI, unit', '8.2%', 'Since: 2026-12-31T02:25:46.000Z', '#405']) assert.ok(sent.brief.includes(part), part)
  const record = { key: 'test:acme/api:test_login_timeout', target: testLogin, workspaceId: 'identity:ws-fix', branch: 'fix/flaky-test-login-timeout', agentStarted: true, workspace: 'awaited', at: SENT_AT, pullRequest: null }
  assert.deepEqual(r, ok(record))
  assert.deepEqual(m.store.current().dispatches, [record])
  assert.equal(m.refreshes(), 1)
})

test('a project of another repository is passed over', async () => {
  const m = make({ projects: [pOther, project] })
  await m.fix.dispatch(testLogin, null)
  assert.equal(m.sent().projectId, 'p-api')
})

test("a failed pull request row is fixed in that row's project", async () => {
  const m = make({ projects: [project, pApiAgain] })
  await m.fix.dispatch(testLogin, 'p-api-2')
  assert.equal(m.sent().projectId, 'p-api-2')
})

test('a failed check is briefed with the pull request and the check', async () => {
  const m = make()
  await m.fix.dispatch(checkLint, 'p-api')
  const { brief } = m.sent()
  assert.ok(brief.includes('#409') && brief.includes('build / lint'))
  assert.equal(m.testHealth.calls.length, 0)
})

test('the agent is told to open a draft when that is preferred', async () => {
  const m = make({ asDraft: true })
  await m.fix.dispatch(testLogin, null)
  assert.ok(m.sent().brief.includes('open a draft pull request'))
})

test('a second dispatch at the same target is refused without launching', async () => {
  const m = make({ tracking: { ...EMPTY_TRACKING, dispatches: [dispatchLogin] } })
  assert.deepEqual(await m.fix.dispatch(testLogin, null), refuse('duplicate-dispatch'))
  assert.equal(m.launcher.calls.length, 0)
})

test('another agent is sent in place of an attempt that was abandoned, which is then forgotten', async () => {
  const m = make({ tracking: { ...EMPTY_TRACKING, dispatches: [{ ...dispatchLogin, workspaceId: 'identity:ws-old', workspace: 'gone' }] } })
  assert.equal((await m.fix.dispatch(testLogin, null)).ok, true)
  assert.deepEqual(m.store.current().dispatches.map(({ workspaceId, workspace, at: sentAt }) => [workspaceId, workspace, sentAt]), [['identity:ws-fix', 'awaited', SENT_AT]])
})

for (const [mergedAt, allowed] of [[at - 1, true], [at, false]] as const) {
  test(`after a fix merged, another agent is ${allowed ? 'sent once the test has failed since' : 'refused while the test has not failed since'}`, async () => {
    const m = make({ tracking: { ...EMPTY_TRACKING, dispatches: [{ ...dispatchLogin, pullRequest: { number: 431, state: 'merged', mergedAt } }] } })
    const result = await m.fix.dispatch(testLogin, null)
    assert.deepEqual(allowed ? result.ok : result, allowed ? true : refuse('duplicate-dispatch'))
    assert.equal(m.launcher.calls.length, allowed ? 1 : 0)
    // What Mergify knows of the test is read once, for the decision and for the brief.
    assert.equal(m.testHealth.calls.filter(({ method }) => method === 'facts').length, 1)
  })
}

const mergedLogin: TrackingState = { ...EMPTY_TRACKING, dispatches: [{ ...dispatchLogin, pullRequest: { number: 431, state: 'merged', mergedAt: at - 1 } }] }

for (const [unread, over, testId, refusal] of [
  ['the facts of the test', { facts: refuse('rate-limited', null, 5000) }, 't-login', refuse('rate-limited', null, 5000)],
  ['when it last failed', { facts: ok({ ...loginFacts, profile: null }) }, 't-login', refuse('unavailable')],
  ['which test it is', { tests: refuse('unavailable') }, null, refuse('unavailable')]
] as const) {
  test(`after a fix merged, Mergify not telling ${unread} is the reason nothing is sent`, async () => {
    const m = make({ ...over, tracking: mergedLogin })
    assert.deepEqual(await m.fix.dispatch({ ...testLogin, testId } as FixTarget, null), refusal)
    assert.equal(m.launcher.calls.length, 0)
  })
}

test('Mergify is not asked about a test whose attempt is still under way', async () => {
  const m = make({ tracking: { ...EMPTY_TRACKING, dispatches: [dispatchLogin] } })
  await m.fix.dispatch(testLogin, null)
  assert.equal(m.testHealth.calls.length, 0)
})

test('two presses at once launch one workspace', async () => {
  const m = make({ slowLaunch: true })
  const a = m.fix.dispatch(testLogin, null)
  const b = m.fix.dispatch(testLogin, null)
  m.release()
  assert.deepEqual([(await a).ok, await b], [true, refuse('duplicate-dispatch')])
  assert.equal(m.launcher.calls.length, 1)
})

test('when the agent fails after the workspace exists, the dispatch is recorded against it, not retried', async () => {
  const m = make({ launch: ok({ workspaceId: 'identity:ws-fix', branch: null, agentStarted: false }) })
  const r = await m.fix.dispatch(testLogin, null)
  assert.equal(r.ok && r.value.agentStarted, false)
  assert.equal(m.store.current().dispatches.length, 1)
  assert.deepEqual(await m.fix.dispatch(testLogin, null), refuse('duplicate-dispatch'))
})

test('a setup failure is the refusal reason and records nothing, so the press can be repeated', async () => {
  const m = make({ launch: refuse('setup-failed', 'setup script exited with 1') })
  assert.deepEqual(await m.fix.dispatch(testLogin, null), refuse('setup-failed', 'setup script exited with 1'))
  assert.deepEqual(m.store.current().dispatches, [])
  m.launcher.launch = async () => ok(launched)
  assert.equal((await m.fix.dispatch(testLogin, null)).ok, true)
})

test('no local project for the repository, or no default branch, is refused before launching', async () => {
  const none = make({ projects: [] })
  assert.deepEqual(await none.fix.dispatch(testLogin, null), refuse('no-project'))
  const unnamed = make({ defaultBranch: '' })
  assert.deepEqual(await unnamed.fix.dispatch(testLogin, null), refuse('no-default-branch'))
  assert.equal(none.launcher.calls.length + unnamed.launcher.calls.length, 0)
})

test('a host that does not list its projects is the reason, and nothing is launched', async () => {
  const m = make({ projectsRefusal: refuse('host-unavailable') })
  assert.deepEqual(await m.fix.dispatch(testLogin, null), refuse('host-unavailable'))
  assert.equal(m.launcher.calls.length, 0)
})

test('a project that cannot be looked up does not hide the one that can', async () => {
  const m = make({ projects: [project, pApiAgain], lookups: { '/work/api': refuse('cli-not-logged-in') } })
  await m.fix.dispatch(testLogin, null)
  assert.equal(m.sent().projectId, 'p-api-2')
})

test('when no project is found and a lookup was refused, that refusal is the reason', async () => {
  const m = make({ lookups: { '/work/api': refuse('cli-missing') } })
  assert.deepEqual(await m.fix.dispatch(testLogin, null), refuse('cli-missing'))
})

test('what Mergify will not tell does not stop the dispatch', async () => {
  const silent = make({ tests: refuse('unavailable'), facts: refuse('unavailable') })
  assert.equal((await silent.fix.dispatch(testLogin, null)).ok, true)
  assert.ok(silent.sent().brief.startsWith('Fix the test `test_login_timeout`'))
  const factless = make({ facts: refuse('unavailable') })
  await factless.fix.dispatch(testLogin, null)
  assert.ok(factless.sent().brief.includes('Now: flaky, high impact'))
  const unlisted = make({ tests: ok({ readings: [], truncated: false }) })
  await unlisted.fix.dispatch(testLogin, null)
  assert.ok(unlisted.sent().brief.includes('TimeoutError'))
})

test('a target that does not say which test it is gets the facts of the one with its name', async () => {
  const m = make()
  await m.fix.dispatch({ ...testLogin, testId: null } as FixTarget, null)
  assert.deepEqual(m.testHealth.calls.map(({ method, args }) => [method, args]), [['tests', [repo, { name: 'test_login_timeout' }]], ['facts', [repo, 't-login']]])
  assert.ok(m.sent().brief.includes('TimeoutError'))
})

test('clear removes the record by key and refreshes', async () => {
  const m = make({ tracking: { ...EMPTY_TRACKING, dispatches: [dispatchLogin] } })
  await m.fix.clear(dispatchLogin.key)
  assert.deepEqual(m.store.current().dispatches, [])
  assert.equal(m.refreshes(), 1)
})
