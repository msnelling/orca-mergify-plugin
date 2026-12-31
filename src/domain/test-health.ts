export type Health = 'healthy' | 'flaky' | 'broken' | 'dormant'
export type Impact = 'low' | 'medium' | 'high'
export type TestVerdict = { testId: string; name: string; health: Health; impact: Impact | null; quarantined: boolean }
export type FailureSample = { exceptionType: string; message: string; count: number }
export type TestAvailability = 'available' | 'quarantine-not-in-plan' | 'test-engine-not-set-up' | 'branch-not-tracked'
export type RowContext = 'failed-pull-request' | 'backlog'

/** The worse, the higher. */
export const HEALTH_RANK: Record<Health, number> = { healthy: 0, dormant: 1, flaky: 2, broken: 3 }
const IMPACT_RANK: Record<Impact, number> = { low: 1, medium: 2, high: 3 }

export function offersQuarantine(v: TestVerdict): boolean {
  return !v.quarantined && isFailing(v.health)
}

export function offersFix(v: TestVerdict, context: RowContext): boolean {
  return context === 'backlog' ? isFailing(v.health) : v.health === 'flaky'
}

/** A failed check is offered a fix only when its failure has no named tests to offer one instead. */
export function offersCheckFix({ checksFailed, failedTests }: { checksFailed: boolean; failedTests: readonly TestVerdict[] | null }): boolean {
  return checksFailed && failedTests?.length === 0
}

/** Healthy only if every verdict under the name is: one name can be several tests, one per job. */
export function isHealthyTest(testName: string, verdicts: readonly TestVerdict[]): boolean {
  const named = verdicts.filter(({ name }) => name === testName)
  return named.length > 0 && named.every(({ health }) => health === 'healthy')
}

export function mergeVerdicts(rows: readonly TestVerdict[]): TestVerdict[] {
  const byTest = new Map<string, TestVerdict>()
  for (const row of rows) {
    const merged = byTest.get(row.testId)
    byTest.set(row.testId, merged ? combine(merged, row) : row)
  }
  return [...byTest.values()]
}

export function quarantineReason(fixBranch: string | null): string {
  const origin = 'Quarantined from the Mergify plugin for Orca'
  return fixBranch === null ? `${origin}.` : `${origin}; a fix is in progress on ${fixBranch}.`
}

export function isFailing(health: Health): boolean {
  return health === 'flaky' || health === 'broken'
}

function combine(a: TestVerdict, b: TestVerdict): TestVerdict {
  return {
    ...a,
    health: HEALTH_RANK[b.health] > HEALTH_RANK[a.health] ? b.health : a.health,
    impact: impactRank(b.impact) > impactRank(a.impact) ? b.impact : a.impact,
    quarantined: a.quarantined || b.quarantined
  }
}

export function impactRank(impact: Impact | null): number {
  return impact === null ? 0 : IMPACT_RANK[impact]
}
