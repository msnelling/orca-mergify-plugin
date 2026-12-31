import { assert, test } from 'orca/testing'
import { type HealthChange, latestChange, latestFailure, rateText, type TestFacts, type TestFailure } from './test-facts.ts'

const facts = (over: Partial<TestFacts> = {}): TestFacts => ({ profile: null, changes: [], failures: [], ...over })
const change = (at: number, health: HealthChange['health']): HealthChange => ({ at, health, exceptionType: null, pullRequest: null })
const failure = (message: string, lastAt: number): TestFailure => ({ exceptionType: 'Error', message, count: 1, lastAt })

for (const [rate, text] of [[0.006, '0.6%'], [0.0004, 'under 0.1%'], [0, '0%'], [0.5, '50%'], [1, '100%'], [0.9996, 'over 99.9%'], [0.0823, '8.2%']] as const) {
  test(`a rate of ${rate} reads ${text}`, () => assert.equal(rateText(rate), text))
}

test('the latest change is the last one, the latest failure the one seen last', () => {
  assert.equal(latestChange(facts({ changes: [change(1, 'flaky'), change(2, 'broken')] }))?.health, 'broken')
  assert.equal(latestFailure(facts({ failures: [failure('a', 5), failure('b', 9), failure('c', 7)] }))?.message, 'b')
  assert.deepEqual([latestChange(facts()), latestFailure(facts())], [null, null])
})
