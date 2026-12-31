// Tests as Mergify tells of them, for the tests of every layer.
import type { Quarantine, TestReading } from './tracked-test.ts'

export function testReading(over: Partial<TestReading> = {}): TestReading {
  return { testId: 't-login', name: 'test_login_timeout', health: 'flaky', impact: 'high', since: 1000, place: { pipeline: 'CI', job: 'unit' }, state: null, ...over }
}

/** By hand, on every branch, pipeline and job. */
export function quarantined(over: Partial<Quarantine> = {}): Quarantine {
  return { id: 'q-1', testId: 't-login', name: 'test_login_timeout', health: 'flaky', byHand: true, reason: 'Times out', at: 500, endsWhenHealthy: false, branch: null, pipeline: null, job: null, ...over }
}
