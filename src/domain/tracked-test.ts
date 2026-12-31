import { type Health, higherImpact, type Impact, impactRank, isFailing, worseHealth } from './test-health.ts'

export type TestPlace = { pipeline: string; job: string }
export const placeText = ({ pipeline, job }: TestPlace) => `${pipeline}, ${job}`

/** One of Mergify's rows: a test in one pipeline and job of the default branch. `since` is in epoch milliseconds. */
export type TestReading = { testId: string; name: string; health: Health; impact: Impact | null; since: number | null; place: TestPlace; state: 'quarantined' | 'skipped' | null }
/** Without a `branch`, `pipeline` or `job` it covers every one. `health` is null without recent runs; `at` is in epoch milliseconds. */
export type Quarantine = {
  id: string
  testId: string
  name: string
  health: Health | null
  byHand: boolean
  reason: string
  at: number
  endsWhenHealthy: boolean
  branch: string | null
  pipeline: string | null
  job: string | null
}
/** Partly quarantined, it can still fail a build through its other jobs. */
export type TestState = 'active' | 'quarantined' | 'partly-quarantined' | 'skipped'
export type TrackedTest = {
  testId: string
  name: string
  health: Health | null
  impact: Impact | null
  since: number | null
  places: TestPlace[]
  state: TestState
  quarantines: Quarantine[]
}
export type TestFilter = 'broken' | 'flaky' | 'quarantined' | 'dormant'

/** As they are shown: those that are healthy again are only listed for their quarantine, which waits to be lifted. */
const ORDER: Record<Health, number> = { healthy: 0, broken: 1, flaky: 2, dormant: 3 }
const UNKNOWN_LAST = 4

const isHeld = ({ state }: Pick<TrackedTest, 'state'>) => state === 'quarantined' || state === 'partly-quarantined'

/** An empty `branch` is one that is not known. */
export function appliesOn(quarantine: Quarantine, branch: string): boolean {
  return quarantine.branch === null || (branch !== '' && quarantine.branch === branch)
}

function stateOf(rows: readonly TestReading[], quarantines: readonly Quarantine[]): TestState {
  if (rows.every(({ state }) => state === 'quarantined')) return 'quarantined'
  if (quarantines.length > 0 || rows.some(({ state }) => state === 'quarantined')) return 'partly-quarantined'
  return rows.some(({ state }) => state === 'skipped') ? 'skipped' : 'active'
}

/** A job in which the test is dormant runs without it, so its row counts only when no job runs the test. */
function rowsThatCount(rows: readonly TestReading[]): readonly TestReading[] {
  const running = rows.filter(({ health }) => health !== 'dormant')
  return running.length > 0 ? running : rows
}

function fromRows(all: readonly TestReading[], quarantines: Quarantine[]): TrackedTest {
  const rows = rowsThatCount(all)
  const [first] = rows
  const health = rows.map((row) => row.health).reduce(worseHealth)
  const impact = rows.map((row) => row.impact).reduce(higherImpact)
  const starts = rows.flatMap((row) => (row.health === health && row.since !== null ? [row.since] : []))
  return {
    testId: first.testId,
    name: first.name,
    health,
    impact,
    since: starts.length === 0 ? null : Math.min(...starts),
    places: rows.map(({ place }) => place),
    state: stateOf(rows, quarantines),
    quarantines
  }
}

function fromQuarantines(quarantines: Quarantine[]): TrackedTest {
  const [{ testId, name, health }] = quarantines
  return { testId, name, health, impact: null, since: null, places: [], state: 'quarantined', quarantines }
}

function byId<T extends { testId: string }>(items: readonly T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>()
  for (const item of items) groups.set(item.testId, [...(groups.get(item.testId) ?? []), item])
  return groups
}

const orderOf = ({ health }: TrackedTest) => (health === null ? UNKNOWN_LAST : ORDER[health])
const startOf = ({ since }: TrackedTest) => since ?? Number.MAX_SAFE_INTEGER

/** One of each test, in the order they are shown. */
export function trackedTests(readings: readonly TestReading[], quarantines: readonly Quarantine[]): TrackedTest[] {
  const rows = byId(readings)
  const held = byId(quarantines)
  const read = [...rows].map(([testId, own]) => fromRows(own, held.get(testId) ?? []))
  const unread = [...held].filter(([testId]) => !rows.has(testId)).map(([, own]) => fromQuarantines(own))
  return [...read, ...unread].sort((a, b) => orderOf(a) - orderOf(b) || impactRank(b.impact) - impactRank(a.impact) || startOf(a) - startOf(b))
}

/** No filter takes the broken and the flaky ones. */
export function isIn(test: Pick<TrackedTest, 'health' | 'state'>, filter: TestFilter | null): boolean {
  if (filter === 'quarantined') return isHeld(test)
  return filter === null ? test.health !== null && isFailing(test.health) : test.health === filter
}

/** Mergify allows a test one state at a time. */
export const mayQuarantine = (test: TrackedTest) => test.state === 'active' && isIn(test, null)
export const mayLift = ({ quarantines }: TrackedTest) => quarantines.length > 0
/** A quarantine does not fix the fault. */
export const mayFix = (test: TrackedTest) => isIn(test, null)
