import { assert, test } from 'orca/testing'
import { isHealthyTest, mergeVerdicts, offersCheckFix, offersFix, offersQuarantine, quarantineReason, type TestVerdict } from './test-health.ts'

const v = (o: Partial<TestVerdict>): TestVerdict => ({
  testId: 't-1', name: 'test_login_timeout', health: 'flaky', impact: 'high', quarantined: false, ...o
})

test('Quarantine is offered for flaky and broken tests that are not quarantined', () => {
  assert.equal(offersQuarantine(v({})), true)
  assert.equal(offersQuarantine(v({ health: 'broken', impact: null })), true)
  assert.equal(offersQuarantine(v({ quarantined: true })), false)
  for (const health of ['healthy', 'dormant'] as const) assert.equal(offersQuarantine(v({ health })), false)
})

test('Fix is offered for flaky tests on a failed pull request, and for flaky and broken ones in the backlog', () => {
  assert.equal(offersFix(v({}), 'failed-pull-request'), true)
  assert.equal(offersFix(v({ health: 'broken' }), 'failed-pull-request'), false)
  assert.equal(offersFix(v({ health: 'broken' }), 'backlog'), true)
  assert.equal(offersFix(v({ quarantined: true }), 'backlog'), true) // quarantine does not fix the fault
  for (const health of ['healthy', 'dormant'] as const) assert.equal(offersFix(v({ health }), 'backlog'), false)
})

test('Fix is offered for a failed check only when checks failed and no failed test is known to offer it for instead', () => {
  assert.equal(offersCheckFix({ checksFailed: true, failedTests: [] }), true)
  assert.equal(offersCheckFix({ checksFailed: true, failedTests: [v({})] }), false)
  assert.equal(offersCheckFix({ checksFailed: false, failedTests: [] }), false)
  assert.equal(offersCheckFix({ checksFailed: true, failedTests: null }), false)
})

test('a test name is healthy only if every verdict under it is, and there is one', () => {
  const healthy = v({ testId: 't-2', health: 'healthy' })
  assert.equal(isHealthyTest('test_login_timeout', [healthy, v({ testId: 't-3', name: 'test_other' })]), true)
  assert.equal(isHealthyTest('test_login_timeout', [healthy, v({})]), false)
  assert.equal(isHealthyTest('test_login_timeout', [v({ name: 'test_other', health: 'healthy' })]), false)
})

test('rows of one test merge to its worst health, highest impact and any quarantine, in first-seen order', () => {
  assert.deepEqual(mergeVerdicts([
    v({ health: 'flaky', impact: 'low' }), v({ testId: 't-2', name: 'test_invoice_totals', health: 'broken', impact: null }),
    v({ health: 'broken', impact: 'high', quarantined: true }), v({ health: 'healthy', impact: 'medium' })
  ]), [v({ health: 'broken', impact: 'high', quarantined: true }), v({ testId: 't-2', name: 'test_invoice_totals', health: 'broken', impact: null })])
})

test('the quarantine reason names the plugin and the fix branch when there is one', () => {
  assert.equal(quarantineReason(null), 'Quarantined from the Mergify plugin for Orca.')
  assert.equal(quarantineReason('fix/flaky-test-login-timeout'), 'Quarantined from the Mergify plugin for Orca; a fix is in progress on fix/flaky-test-login-timeout.')
})
