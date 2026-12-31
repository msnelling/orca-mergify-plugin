import { assert, test } from 'orca/testing'
import type { BacklogView } from '../application/test-backlog.ts'
import { repo } from '../application/watch-harness.ts'
import type { TestFacts, TestFailure } from '../domain/test-facts.ts'
import { type Quarantine, type TestReading, trackedTests } from '../domain/tracked-test.ts'
import { figuresOf, trackedTestRow } from './tests-presenter.ts'

const AT = Date.parse('2026-12-31T02:25:46Z')
const NAME = 'tests/audit.spec.ts > Audit log > opens the details'
const reading = (over: Partial<TestReading> = {}): TestReading => ({ testId: 't-1', name: NAME, health: 'flaky', impact: 'low', since: AT, place: { pipeline: 'Nightly', job: 'e2e' }, state: null, ...over })
const held = (over: Partial<Quarantine> = {}): Quarantine => ({ id: 'q-1', testId: 't-1', name: NAME, health: 'flaky', byHand: true, reason: 'Times out', at: 500, endsWhenHealthy: false, branch: null, pipeline: null, job: null, ...over })
const view = (over: Partial<BacklogView> = {}): BacklogView => ({
  repository: repo, availability: 'available', tests: trackedTests([reading()], []), truncated: { unhealthy: false, dormant: false, quarantined: false }, healthy: 1284, quarantineProblem: null, facts: new Map(), problem: null, ...over
})
const offer = { key: 'test:acme/api:x', canFix: true, fix: null }
const rowOf = (over: Partial<BacklogView> = {}) => {
  const shown = view(over)
  return trackedTestRow(shown, shown.tests[0], offer)
}

test('the figures count each kind, a flaky and quarantined test in both', () => {
  const readings = [reading({ state: 'quarantined' }), reading({ testId: 't-2' }), reading({ testId: 't-3', health: 'broken' }), reading({ testId: 't-4', health: 'dormant' })]
  const tests = trackedTests(readings, [held({ testId: 't-5', health: 'healthy' })])
  assert.deepEqual(figuresOf(view({ tests, truncated: { unhealthy: true, dormant: false, quarantined: false } })), {
    broken: { count: 1, isMore: true }, flaky: { count: 2, isMore: true }, quarantined: { count: 2, isMore: false }, dormant: { count: 1, isMore: false }, healthy: 1284
  })
})

test('a figure that is not known is null', () => {
  const figures = figuresOf(view({ healthy: null, quarantineProblem: { code: 'unavailable', detail: null }, truncated: { unhealthy: false, dormant: null, quarantined: false } }))
  assert.deepEqual([figures.quarantined, figures.dormant, figures.healthy], [null, null, null])
})

test('a row tells the test by its short name, where it runs and since when', () => {
  assert.deepEqual(rowOf(), {
    ...offer, repository: 'acme/api', testName: NAME, testId: 't-1', shortName: 'opens the details', file: 'audit.spec.ts', group: 'Audit log', health: 'flaky', impact: 'low', since: AT,
    places: ['Nightly, e2e'], state: 'active', quarantines: [], canQuarantine: true, canLift: false, facts: null
  })
})

test('a quarantine says who, when, why and what it covers', () => {
  const scopes = [held(), held({ pipeline: 'Nightly', job: 'e2e', byHand: false, endsWhenHealthy: true }), held({ pipeline: 'Nightly' }), held({ job: 'e2e', reason: ' Times\n`out` ' })]
  const row = rowOf({ tests: trackedTests([reading({ state: 'quarantined' })], scopes) })
  assert.deepEqual(row.quarantines[1], { byHand: false, at: 500, reason: 'Times out', endsWhenHealthy: true, covers: 'Nightly, e2e' })
  assert.deepEqual(row.quarantines.map(({ covers }) => covers), [null, 'Nightly, e2e', 'Nightly', 'every pipeline, e2e'])
  assert.deepEqual([row.quarantines[3].reason, row.canLift, row.canQuarantine], ['Times out', true, false])
})

test('without quarantine in the plan none is offered', () => {
  assert.equal(rowOf({ quarantineProblem: { code: 'quarantine-not-in-plan', detail: null } }).canQuarantine, false)
  assert.equal(rowOf({ quarantineProblem: { code: 'unavailable', detail: null } }).canQuarantine, true)
})

const failure = (over: Partial<TestFailure> = {}): TestFailure => ({ exceptionType: 'Error', message: 'Expected: "d2"', count: 1, lastAt: AT, ...over })
const factsOf = (over: Partial<TestFacts> = {}) => rowOf({ facts: new Map([['t-1', { profile: null, changes: [], failures: [], ...over }]]) }).facts

test('the facts name the pull request of the latest change, and the latest failure', () => {
  const profile = { failureRate: 0.006, successRate: 0.994, lastFailureAt: AT, lastSuccessAt: null, file: null, functionName: null, framework: null, frameworkVersion: null, language: null }
  const changes = [
    { at: 1, health: 'flaky' as const, exceptionType: null, pullRequest: { number: 512, title: 'Older' } },
    { at: AT, health: 'broken' as const, exceptionType: 'Error', pullRequest: { number: 580, title: 'Regenerate the release notes' } }
  ]
  assert.deepEqual(factsOf({ profile, changes, failures: [failure({ exceptionType: 'Old', lastAt: 1 }), failure({ count: 3 })] }), {
    failureRate: 0.006, lastFailureAt: AT, since: { key: 'acme/api#580', number: 580, title: 'Regenerate the release notes', url: 'https://github.com/acme/api/pull/580' },
    changes: [{ at: 1, health: 'flaky' }, { at: AT, health: 'broken' }], failure: { type: 'Error', message: 'Expected: "d2"', count: 3 }, otherFailures: 1
  })
})

test('facts that Mergify does not tell are null; those that could not be read are told as such', () => {
  assert.deepEqual(factsOf(), { failureRate: null, lastFailureAt: null, since: null, changes: [], failure: null, otherFailures: 0 })
  assert.equal(rowOf({ facts: new Map([['t-1', 'unreadable']]) }).facts, 'unreadable')
})

test('a long message is cut to its first lines, and says so', () => {
  const messageOf = (message: string) => {
    const facts = factsOf({ failures: [failure({ message })] })
    return facts !== null && facts !== 'unreadable' && facts.failure?.message
  }
  assert.equal(messageOf('1\n2\n3\n4\n5\n6\n'), '1\n2\n3\n4\n5\n6')
  assert.equal(messageOf('1\n2\n3\n4\n5\n6\n7'), '1\n2\n3\n4\n5\n6…')
  assert.equal(messageOf('m'.repeat(401)), `${'m'.repeat(399)}…`)
})
