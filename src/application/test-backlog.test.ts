import { assert, test } from 'orca/testing'

import { quarantined, testReading } from '../domain/fixtures.ts'
import type { RepositoryRef } from '../domain/queue.ts'
import type { TestFacts } from '../domain/test-facts.ts'
import type { Health, TestVerdict } from '../domain/test-health.ts'
import { type Quarantine, type TestReading, trackedTests } from '../domain/tracked-test.ts'
import { fakeStore, fakeTestHealth } from './fakes.ts'
import { EMPTY_TRACKING, ok, refuse, type TestHealth, type TrackingState } from './ports.ts'
import { createTestBacklog } from './test-backlog.ts'
import { dispatchLogin, flakyLogin, repo, webRepo } from './watch-harness.ts'

const flakyLoginTarget = { kind: 'test', repository: repo, testName: flakyLogin.name, testId: flakyLogin.testId } as const
const broken = testReading({ testId: 't-invoice', name: 'test_invoice_totals', health: 'broken' })
const dormant = testReading({ testId: 't-import', name: 'test_import', health: 'dormant' })
const list = (...readings: TestReading[]) => ok({ readings, truncated: false })
const quarantinesOf = (...quarantines: Quarantine[]) => ok({ quarantines, truncated: false })
const factsAt = (at: number): TestFacts => ({ profile: null, changes: [{ at, health: 'flaky', exceptionType: null, pullRequest: null }], failures: [] })

type Answer<M extends keyof TestHealth> = Awaited<ReturnType<TestHealth[M]>>
type Overrides = {
  tracking?: TrackingState
  unhealthy?: Answer<'tests'>
  dormant?: Answer<'tests'>
  quarantines?: Answer<'quarantines'>
  healthy?: Answer<'healthyCount'>
  verdicts?: Answer<'verdicts'>
  quarantine?: Answer<'quarantine'>
  defaultBranch?: () => string
}

const asksFor = (which: Parameters<TestHealth['tests']>[1], health: Health) => 'healths' in which && which.healths.includes(health)

function make(over: Overrides = {}) {
  const testHealth = fakeTestHealth()
  const store = fakeStore(over.tracking)
  const { verdicts, quarantine, quarantines, healthy } = over
  testHealth.tests = async (_, which) => (asksFor(which, 'dormant') ? over.dormant : over.unhealthy) ?? list()
  if (quarantines) testHealth.quarantines = async () => quarantines
  if (healthy) testHealth.healthyCount = async () => healthy
  if (verdicts) testHealth.verdicts = async () => verdicts
  if (quarantine) testHealth.quarantine = async () => quarantine
  const refreshed: RepositoryRef[] = []
  const backlog = createTestBacklog({
    testHealth,
    store,
    defaultBranch: over.defaultBranch ?? (() => 'main'),
    refresh: async (repository) => {
      refreshed.push(repository)
    }
  })
  const callsTo = (method: string) => testHealth.calls.filter((c) => c.method === method)
  return { backlog, testHealth, store, callsTo, refreshed }
}

test('nothing is loaded until a repository is selected', () => {
  const m = make()
  assert.equal(m.backlog.current(), null)
  assert.equal(m.testHealth.calls.length, 0)
})

test('selecting a repository loads its unhealthy and dormant tests, its quarantines and how many are healthy', async () => {
  const quarantine = quarantined({ testId: 't-hook', name: 'test_webhook', health: 'healthy' })
  const m = make({ unhealthy: list(testReading(), broken), dormant: list(dormant), quarantines: quarantinesOf(quarantine), healthy: ok(1284) })
  await m.backlog.select(repo)
  assert.deepEqual(m.backlog.current(), {
    repository: repo,
    availability: 'available',
    tests: trackedTests([testReading(), broken, dormant], [quarantine]),
    truncated: { unhealthy: false, dormant: false, quarantined: false },
    healthy: 1284,
    quarantineProblem: null,
    facts: new Map(),
    problem: null
  })
  assert.deepEqual(m.callsTo('tests').map(({ args }) => args), [[repo, { healths: ['flaky', 'broken'] }], [repo, { healths: ['dormant'] }]])
})

test('each list tells whether it was cut', async () => {
  const m = make({ unhealthy: ok({ readings: [], truncated: true }), quarantines: ok({ quarantines: [], truncated: true }) })
  await m.backlog.select(repo)
  assert.deepEqual(m.backlog.current()?.truncated, { unhealthy: true, dormant: false, quarantined: true })
})

test('only quarantines that apply on the default branch are held; when that is not known, those of every branch', async () => {
  const quarantines = quarantinesOf(quarantined({ id: 'q-all' }), quarantined({ id: 'q-main', branch: 'main' }), quarantined({ id: 'q-old', branch: 'release' }))
  const idsOn = async (defaultBranch: string) => {
    const m = make({ unhealthy: list(testReading()), quarantines, defaultBranch: () => defaultBranch })
    await m.backlog.select(repo)
    return m.backlog.current()?.tests[0].quarantines.map(({ id }) => id)
  }
  assert.deepEqual([await idsOn('main'), await idsOn('')], [['q-all', 'q-main'], ['q-all']])
})

test('the default branch is that of when the repository was selected, though the focus moves on while it loads and after', async () => {
  let known = 'main'
  const m = make({ unhealthy: list(testReading()), quarantines: quarantinesOf(quarantined({ id: 'q-main', branch: 'main' })), defaultBranch: () => known })
  const idsHeld = () => m.backlog.current()?.tests[0].quarantines.map(({ id }) => id)
  const loading = m.backlog.select(repo)
  known = ''
  await loading
  assert.deepEqual(idsHeld(), ['q-main'])
  await m.backlog.quarantine(repo, 'test_login_timeout')
  assert.deepEqual(idsHeld(), ['q-main'])
  await m.backlog.select(repo)
  assert.deepEqual(idsHeld(), ['q-main'])
})

for (const code of ['quarantine-not-in-plan', 'unavailable'] as const) {
  test(`quarantines refused as ${code} leave the tests on show, and are asked for again`, async () => {
    const m = make({ unhealthy: list(testReading({ state: 'quarantined' })), quarantines: refuse(code) })
    await m.backlog.select(repo)
    await m.backlog.select(repo)
    const view = m.backlog.current()
    assert.deepEqual([view?.availability, view?.problem, view?.quarantineProblem, view?.tests[0].state], ['available', null, { code, detail: null }, 'quarantined'])
    assert.equal(m.callsTo('quarantines').length, 2)
  })
}

test('dormant tests or a healthy count that cannot be read are not known, and no problem', async () => {
  const m = make({ unhealthy: list(testReading()), dormant: refuse('unavailable'), healthy: refuse('unavailable') })
  await m.backlog.select(repo)
  const view = m.backlog.current()
  assert.deepEqual([view?.tests.length, view?.truncated.dormant, view?.healthy, view?.problem], [1, null, null, null])
})

for (const code of ['quarantine-not-in-plan', 'test-engine-not-set-up', 'branch-not-tracked'] as const) {
  test(`${code} is its own empty state`, async () => {
    const m = make({ unhealthy: refuse(code), quarantines: quarantinesOf(quarantined()) })
    await m.backlog.select(repo)
    const view = m.backlog.current()
    assert.deepEqual([view?.availability, view?.tests, view?.problem], [code, [], null])
  })
}

test('any other refusal is shown as a problem, not as an empty state', async () => {
  const m = make({ unhealthy: refuse('unavailable') })
  await m.backlog.select(repo)
  assert.deepEqual([m.backlog.current()?.availability, m.backlog.current()?.problem], ['available', { code: 'unavailable', detail: null }])
})

test('quarantine sends the plugin reason, reloads the backlog and refreshes', async () => {
  const m = make({ unhealthy: list(testReading()) })
  await m.backlog.select(repo)
  assert.deepEqual(await m.backlog.quarantine(repo, 'test_login_timeout'), ok(undefined))
  assert.deepEqual(m.callsTo('quarantine')[0]?.args, [repo, 'test_login_timeout', 'Quarantined from the Mergify plugin for Orca.'])
  assert.equal(m.callsTo('quarantines').length, 2)
  assert.deepEqual(m.refreshed, [repo])
})

test('the reason names the branch of an agent already dispatched at that test', async () => {
  const m = make({ tracking: { ...EMPTY_TRACKING, dispatches: [dispatchLogin] } })
  await m.backlog.quarantine(repo, 'test_login_timeout')
  assert.equal(m.callsTo('quarantine')[0]?.args[2], 'Quarantined from the Mergify plugin for Orca; a fix is in progress on fix/flaky-test-login-timeout.')
})

for (const [what, over] of [['merged', { pullRequest: { number: 431, state: 'merged', mergedAt: 5 } }], ['was given up', { workspace: 'gone' }]] as const) {
  test(`the reason does not name the branch of a fix that ${what}`, async () => {
    const m = make({ tracking: { ...EMPTY_TRACKING, dispatches: [{ ...dispatchLogin, ...over }] } })
    await m.backlog.quarantine(repo, 'test_login_timeout')
    assert.equal(m.callsTo('quarantine')[0]?.args[2], 'Quarantined from the Mergify plugin for Orca.')
  })
}

test('lifting removes every quarantine of the test, reads the tests again and refreshes', async () => {
  const m = make({ unhealthy: list(testReading({ state: 'quarantined' })), quarantines: quarantinesOf(quarantined(), quarantined({ id: 'q-2', job: 'e2e' }), quarantined({ id: 'q-old', branch: 'release' }), quarantined({ id: 'q-9', testId: 't-9' })) })
  await m.backlog.select(repo)
  assert.deepEqual(await m.backlog.lift(repo, 't-login'), ok(undefined))
  assert.deepEqual(m.callsTo('lift').map(({ args }) => args), [[repo, 'q-1'], [repo, 'q-2']])
  assert.equal(m.callsTo('quarantines').length, 2)
  assert.deepEqual(m.refreshed, [repo])
})

test('a quarantine that cannot be lifted does not keep the others, and is the answer', async () => {
  const m = make({ unhealthy: list(testReading()), quarantines: quarantinesOf(quarantined(), quarantined({ id: 'q-2', job: 'e2e' })) })
  m.testHealth.lift = async (_, id) => (id === 'q-1' ? refuse('write-role-required') : ok(undefined))
  await m.backlog.select(repo)
  assert.deepEqual(await m.backlog.lift(repo, 't-login'), refuse('write-role-required'))
  assert.equal(m.callsTo('lift').length, 2)
  assert.equal(m.callsTo('quarantines').length, 2)
})

test('a test that is not held, or has no quarantine, has nothing to lift', async () => {
  const m = make({ unhealthy: list(testReading()) })
  assert.deepEqual(await m.backlog.lift(repo, 't-login'), refuse('not-quarantined'))
  await m.backlog.select(repo)
  assert.deepEqual(await m.backlog.lift(repo, 't-login'), refuse('not-quarantined'))
  assert.deepEqual(await m.backlog.lift(webRepo, 't-login'), refuse('not-quarantined'))
  assert.equal(m.callsTo('lift').length, 0)
})

test('the facts of a test are held once read; when they cannot be, that is held, but never over what is', async () => {
  const m = make({ unhealthy: list(testReading(), broken) })
  await m.backlog.select(repo)
  m.testHealth.facts = async (_, id) => (id === 't-login' ? ok(factsAt(1)) : refuse('unavailable'))
  await m.backlog.readFacts(repo, 't-login')
  await m.backlog.readFacts(repo, 't-invoice')
  m.testHealth.facts = async () => refuse('unavailable')
  await m.backlog.readFacts(repo, 't-login')
  assert.deepEqual([...(m.backlog.current()?.facts ?? [])], [['t-login', factsAt(1)], ['t-invoice', 'unreadable']])
})

test('reading the tests again reads the facts again of those that were asked for and are still listed', async () => {
  const m = make({ unhealthy: list(testReading(), broken) })
  await m.backlog.select(repo)
  m.testHealth.facts = async () => ok(factsAt(1))
  await m.backlog.readFacts(repo, 't-login')
  await m.backlog.readFacts(repo, 't-invoice')
  const before = m.backlog.current()?.facts
  m.testHealth.tests = async () => list(testReading())
  m.testHealth.facts = async () => {
    assert.deepEqual(m.backlog.current()?.facts, before)
    return ok(factsAt(2))
  }
  await m.backlog.select(repo)
  assert.deepEqual([...(m.backlog.current()?.facts ?? [])], [['t-login', factsAt(2)]])
  assert.deepEqual(m.callsTo('facts').map(({ args }) => args[1]), ['t-login', 't-invoice', 't-login'])
})

const mergedLogin = { ...dispatchLogin, pullRequest: { number: 431, state: 'merged', mergedAt: 5 } } as const

test('the facts of a listed test whose fix merged are read with the list, as they tell whether it has failed since', async () => {
  const m = make({ tracking: { ...EMPTY_TRACKING, dispatches: [mergedLogin] }, unhealthy: list(testReading(), broken), verdicts: ok([flakyLogin]) })
  m.testHealth.facts = async () => ok(factsAt(1))
  await m.backlog.select(repo)
  assert.deepEqual([...(m.backlog.current()?.facts ?? [])], [['t-login', factsAt(1)]])
  await m.backlog.select(repo)
  assert.deepEqual(m.callsTo('facts').map(({ args }) => args[1]), ['t-login', 't-login'])
})

test('no facts are read for a fix that has not merged, nor for one of another repository or of a test that is not listed', async () => {
  const elsewhere = { ...mergedLogin, key: 'web', target: { ...flakyLoginTarget, repository: webRepo } }
  const unlisted = { ...mergedLogin, key: 'unlisted', target: { ...flakyLoginTarget, testName: 'test_gone' } }
  const m = make({ tracking: { ...EMPTY_TRACKING, dispatches: [dispatchLogin, elsewhere, unlisted] }, unhealthy: list(testReading(), broken), verdicts: ok([flakyLogin]) })
  await m.backlog.select(repo)
  assert.equal(m.callsTo('facts').length, 0)
})

for (const leave of ['select', 'reset'] as const) {
  test(`facts that arrive after a ${leave} are dropped, as are those that were held`, async () => {
    const m = make({ unhealthy: list(testReading(), broken) })
    await m.backlog.select(repo)
    m.testHealth.facts = async () => ok(factsAt(1))
    await m.backlog.readFacts(repo, 't-invoice')
    const late = heldBack(ok(factsAt(1)))
    m.testHealth.facts = late.ask
    const reads = m.backlog.readFacts(repo, 't-login')
    await late.wasAsked
    if (leave === 'reset') m.backlog.reset()
    await m.backlog.select(webRepo)
    late.release()
    await reads
    assert.deepEqual([m.backlog.current()?.repository, m.backlog.current()?.facts.size], [webRepo, 0])
  })
}

test('loading a backlog ends the dispatches whose test Mergify now calls healthy', async () => {
  const m = make({ tracking: { ...EMPTY_TRACKING, dispatches: [dispatchLogin] }, verdicts: ok([{ ...flakyLogin, health: 'healthy' }]) })
  await m.backlog.select(repo)
  assert.deepEqual(m.store.current().dispatches, [])
  assert.deepEqual(m.callsTo('verdicts')[0]?.args, [repo, ['test_login_timeout']])
  // So that what is on show loses the ended dispatch too.
  assert.deepEqual(m.refreshed, [repo])
})

test('a test still failing under one of its identities keeps its dispatch', async () => {
  const healthy: TestVerdict = { ...flakyLogin, testId: 't-login-other-job', health: 'healthy' }
  const m = make({ tracking: { ...EMPTY_TRACKING, dispatches: [dispatchLogin] }, verdicts: ok([healthy, flakyLogin]) })
  await m.backlog.select(repo)
  assert.deepEqual(m.store.current().dispatches, [dispatchLogin])
  assert.deepEqual(m.refreshed, [])
})

test('no verdict call is made when the repository has no dispatch', async () => {
  const m = make()
  await m.backlog.select(repo)
  assert.equal(m.callsTo('verdicts').length, 0)
})

test('an answer that arrives after another repository was selected is dropped', async () => {
  const m = make()
  let release = () => {}
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  m.testHealth.tests = async (repository) => {
    if (repository.name === repo.name) await released
    return list()
  }
  const first = m.backlog.select(repo)
  await m.backlog.select(webRepo)
  release()
  await first
  assert.deepEqual(m.backlog.current()?.repository, webRepo)
})

test('reset forgets the selection', async () => {
  const m = make()
  await m.backlog.select(repo)
  m.backlog.reset()
  assert.equal(m.backlog.current(), null)
})

/** An answer the test releases, once it has been asked for. */
function heldBack<T>(answer: T) {
  let release = () => {}
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  let asked = () => {}
  const wasAsked = new Promise<void>((resolve) => {
    asked = resolve
  })
  const ask = async () => {
    asked()
    await released
    return answer
  }
  return { ask, wasAsked, release }
}

test('tests that arrive after a reset are dropped', async () => {
  const m = make()
  const late = heldBack(list(testReading()))
  m.testHealth.tests = late.ask
  const before = m.backlog.select(repo)
  await late.wasAsked
  m.backlog.reset()
  late.release()
  await before
  assert.equal(m.backlog.current(), null)
})
