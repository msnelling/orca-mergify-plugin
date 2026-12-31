import type { Health } from './test-health.ts'

// What Mergify knows of one test. Times are in epoch milliseconds, rates are shares from 0 to 1.
export type HealthChange = { at: number; health: Health; exceptionType: string | null; pullRequest: { number: number; title: string } | null }
export type TestFailure = { exceptionType: string; message: string; count: number; lastAt: number }
export type TestProfile = {
  failureRate: number
  successRate: number
  lastFailureAt: number | null
  lastSuccessAt: number | null
  file: string | null
  functionName: string | null
  framework: string | null
  frameworkVersion: string | null
  language: string | null
}
/** What Mergify did not tell is null, or empty. `changes` are oldest first: the first is where what is known begins. */
export type TestFacts = { profile: TestProfile | null; changes: HealthChange[]; failures: TestFailure[] }

/** The change into the health it has now. */
export function latestChange({ changes }: TestFacts): HealthChange | null {
  return changes.at(-1) ?? null
}

export function latestFailure({ failures }: TestFacts): TestFailure | null {
  return failures.reduce<TestFailure | null>((latest, failure) => (latest === null || failure.lastAt > latest.lastAt ? failure : latest), null)
}

/** To one decimal, but never "0%" or "100%" of what is not quite that. */
export function rateText(rate: number): string {
  if (rate > 0 && rate < 0.001) return 'under 0.1%'
  if (rate > 0.999 && rate < 1) return 'over 99.9%'
  return `${Number((rate * 100).toFixed(1))}%`
}
