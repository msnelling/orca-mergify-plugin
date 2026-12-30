import { assert, test } from 'orca/testing'

import type { RepositoryRef } from '../domain/queue.ts'
import type { TestVerdict } from '../domain/test-health.ts'
import { fakeStore, fakeTestHealth } from './fakes.ts'
import { EMPTY_TRACKING, ok, refuse, type TestHealth, type TrackingState } from './ports.ts'
import { createTestBacklog } from './test-backlog.ts'
import { dispatchLogin, flakyLogin, repo } from './watch-harness.ts'

const brokenInvoice: TestVerdict = { testId: 't-invoice', name: 'test_invoice_totals', health: 'broken', impact: null, quarantined: false }
const otherRepo = { owner: 'acme', name: 'web' }

type Answer<M extends keyof TestHealth> = Awaited<ReturnType<TestHealth[M]>>

function make(over: { tracking?: TrackingState; backlog?: Answer<'backlog'>; verdicts?: Answer<'verdicts'>; quarantine?: Answer<'quarantine'> } = {}) {
  const testHealth = fakeTestHealth()
  const store = fakeStore(over.tracking)
  const { backlog: backlogAnswer, verdicts, quarantine } = over
  if (backlogAnswer) testHealth.backlog = async () => backlogAnswer
  if (verdicts) testHealth.verdicts = async () => verdicts
  if (quarantine) testHealth.quarantine = async () => quarantine
  const refreshed: RepositoryRef[] = []
  const backlog = createTestBacklog({
    testHealth,
    store,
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

test('selecting a repository loads its flaky and broken tests', async () => {
  const m = make({ backlog: ok({ tests: [flakyLogin, brokenInvoice], truncated: false }) })
  await m.backlog.select(repo)
  assert.deepEqual(m.backlog.current(), { repository: repo, availability: 'available', tests: [flakyLogin, brokenInvoice], truncated: false, problem: null })
})

for (const [code, availability] of [
  ['quarantine-not-in-plan', 'quarantine-not-in-plan'],
  ['test-engine-not-set-up', 'not-set-up'],
  ['branch-not-tracked', 'branch-not-tracked']
] as const) {
  test(`${code} is its own empty state`, async () => {
    const m = make({ backlog: refuse(code) })
    await m.backlog.select(repo)
    assert.deepEqual(m.backlog.current(), { repository: repo, availability, tests: [], truncated: false, problem: null })
  })
}

test('any other refusal is shown as a problem, not as an empty state', async () => {
  const m = make({ backlog: refuse('unavailable') })
  await m.backlog.select(repo)
  assert.deepEqual([m.backlog.current()?.availability, m.backlog.current()?.problem], ['available', { code: 'unavailable', detail: null }])
})

test('quarantine sends the plugin reason, reloads the backlog and refreshes', async () => {
  const m = make({ backlog: ok({ tests: [flakyLogin], truncated: false }) })
  await m.backlog.select(repo)
  assert.deepEqual(await m.backlog.quarantine(repo, 'test_login_timeout'), ok(undefined))
  assert.deepEqual(m.callsTo('quarantine')[0]?.args, [repo, 'test_login_timeout', 'Quarantined from the Mergify plugin for Orca.'])
  assert.equal(m.callsTo('backlog').length, 2)
  assert.deepEqual(m.refreshed, [repo])
})

test('the reason names the branch of an agent already dispatched at that test', async () => {
  const m = make({ tracking: { ...EMPTY_TRACKING, dispatches: [dispatchLogin] } })
  await m.backlog.quarantine(repo, 'test_login_timeout')
  assert.equal(m.callsTo('quarantine')[0]?.args[2], 'Quarantined from the Mergify plugin for Orca; a fix is in progress on fix/flaky-test-login-timeout.')
})

test("a 402 on quarantine turns the repository's test section into the plan note", async () => {
  const m = make({ backlog: ok({ tests: [flakyLogin], truncated: false }), quarantine: refuse('quarantine-not-in-plan') })
  await m.backlog.select(repo)
  assert.deepEqual(await m.backlog.quarantine(repo, 'test_login_timeout'), refuse('quarantine-not-in-plan'))
  assert.equal(m.backlog.current()?.availability, 'quarantine-not-in-plan')
})

test('a repository without quarantine in its plan stays so until reset', async () => {
  const m = make({ quarantine: refuse('quarantine-not-in-plan') })
  await m.backlog.quarantine(repo, 'test_login_timeout')
  await m.backlog.select(repo)
  assert.equal(m.backlog.current()?.availability, 'quarantine-not-in-plan')
  m.backlog.reset()
  await m.backlog.select(repo)
  assert.equal(m.backlog.current()?.availability, 'available')
})

test('loading a backlog ends the dispatches whose test Mergify now calls healthy', async () => {
  const m = make({ tracking: { ...EMPTY_TRACKING, dispatches: [dispatchLogin] }, backlog: ok({ tests: [], truncated: false }), verdicts: ok([{ ...flakyLogin, health: 'healthy' }]) })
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
  m.testHealth.backlog = async (repository) => {
    if (repository.name === repo.name) await released
    return ok({ tests: [], truncated: false })
  }
  const first = m.backlog.select(repo)
  await m.backlog.select(otherRepo)
  release()
  await first
  assert.deepEqual(m.backlog.current()?.repository, otherRepo)
})

test('reset forgets the selection', async () => {
  const m = make()
  await m.backlog.select(repo)
  m.backlog.reset()
  assert.equal(m.backlog.current(), null)
})

/** An answer the test releases, once it has been asked for. */
function held<T>(answer: T) {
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

for (const method of ['select', 'quarantine'] as const) {
  test(`a plan answer to a ${method} asked before a reset does not mark the repository`, async () => {
    const m = make()
    const late = held(refuse('quarantine-not-in-plan'))
    if (method === 'select') m.testHealth.backlog = late.ask
    else m.testHealth.quarantine = late.ask
    const before = method === 'select' ? m.backlog.select(repo) : m.backlog.quarantine(repo, 'test_login_timeout')
    await late.wasAsked
    m.backlog.reset()
    late.release()
    await before
    let asked = 0
    m.testHealth.backlog = async () => {
      asked += 1
      return ok({ tests: [flakyLogin], truncated: false })
    }
    await m.backlog.select(repo)
    assert.equal(asked, 1)
    assert.deepEqual(m.backlog.current(), { repository: repo, availability: 'available', tests: [flakyLogin], truncated: false, problem: null })
  })
}
