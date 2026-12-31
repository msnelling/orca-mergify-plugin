import { assert, test } from 'orca/testing'
import { appliesOn, isIn, mayFix, mayLift, mayQuarantine, type Quarantine, type TestFilter, type TestReading, trackedTests } from './tracked-test.ts'

const reading = (over: Partial<TestReading> = {}): TestReading => ({
  testId: 't-1', name: 'test_login_timeout', health: 'flaky', impact: 'high', since: 1000, place: { pipeline: 'CI', job: 'unit' }, state: null, ...over
})
const held = (over: Partial<Quarantine> = {}): Quarantine => ({
  id: 'q-1', testId: 't-1', name: 'test_login_timeout', health: 'flaky', byHand: true, reason: 'Times out', at: 500, endsWhenHealthy: false, branch: null, pipeline: null, job: null, ...over
})

test('the rows of one test merge to its worst health since the first job had it, its highest impact and all its places', () => {
  const rows = [
    reading({ health: 'flaky', since: 100 }),
    reading({ health: 'broken', impact: 'low', since: 900, place: { pipeline: 'CI', job: 'e2e' } }),
    reading({ health: 'broken', impact: null, since: 700, place: { pipeline: 'Nightly', job: 'e2e' } })
  ]
  const [merged] = trackedTests(rows, [])
  assert.deepEqual([merged.health, merged.impact, merged.since, merged.places.length], ['broken', 'high', 700, 3])
})

test('a test is quarantined when all its rows are, partly when some are, skipped when one is and none is quarantined', () => {
  const stateOf = (...states: TestReading['state'][]) => trackedTests(states.map((state) => reading({ state })), [])[0].state
  assert.deepEqual([stateOf('quarantined', 'quarantined'), stateOf('quarantined', null), stateOf('skipped', null), stateOf(null)], ['quarantined', 'partly-quarantined', 'skipped', 'active'])
})

test('a quarantined test that no row tells of is listed with the health its quarantine gives', () => {
  const [only] = trackedTests([], [held({ testId: 't-9', name: 'test_webhook', health: 'healthy' })])
  assert.deepEqual([only.name, only.health, only.state, only.since, only.places], ['test_webhook', 'healthy', 'quarantined', null, []])
})

test('quarantines are held by the test they are for', () => {
  const [merged] = trackedTests([reading({ state: 'quarantined' })], [held(), held({ id: 'q-2', job: 'e2e' })])
  assert.deepEqual(merged.quarantines.map(({ id }) => id), ['q-1', 'q-2'])
})

test('a quarantine for a job that no row tells of makes it partly quarantined: Mergify would refuse another one', () => {
  const [merged] = trackedTests([reading()], [held({ job: 'e2e' })])
  assert.deepEqual([merged.state, mayQuarantine(merged), mayLift(merged)], ['partly-quarantined', false, true])
})

test('healthy ones come first, then broken, flaky, dormant and unknown; then by impact, then the longest', () => {
  const rows = [
    reading({ testId: 'dormant', health: 'dormant', impact: null }),
    reading({ testId: 'low', impact: 'low' }),
    reading({ testId: 'undated', since: null }),
    reading({ testId: 'new', since: 900 }),
    reading({ testId: 'old', since: 100 }),
    reading({ testId: 'broken', health: 'broken', impact: 'low' })
  ]
  const lone = [held({ testId: 'unknown', health: null }), held({ testId: 'healthy', health: 'healthy' })]
  assert.deepEqual(trackedTests(rows, lone).map(({ testId }) => testId), ['healthy', 'broken', 'old', 'new', 'undated', 'low', 'dormant', 'unknown'])
})

test('a quarantine applies on its own branch or on every one; on a branch not known, only the latter', () => {
  assert.deepEqual(
    [appliesOn(held(), 'main'), appliesOn(held({ branch: 'main' }), 'main'), appliesOn(held({ branch: 'release' }), 'main'), appliesOn(held({ branch: 'main' }), ''), appliesOn(held(), '')],
    [true, true, false, false, true]
  )
})

test('the filters: unhealthy without one, by health, and quarantined in full or in part', () => {
  const filters: (TestFilter | null)[] = [null, 'broken', 'flaky', 'quarantined', 'dormant']
  assert.deepEqual(filters.map((filter) => isIn({ health: 'flaky', state: 'partly-quarantined' }, filter)), [true, false, true, true, false])
  assert.deepEqual(filters.map((filter) => isIn({ health: 'healthy', state: 'quarantined' }, filter)), [false, false, false, true, false])
  assert.deepEqual(filters.map((filter) => isIn({ health: 'dormant', state: 'active' }, filter)), [false, false, false, false, true])
})

test('Quarantine is offered for a failing test in no state, Lift where a quarantine is known, Fix for any failing one', () => {
  const [active] = trackedTests([reading()], [])
  const [partly] = trackedTests([reading({ state: 'quarantined' }), reading()], [held({ job: 'unit' })])
  const [skipped] = trackedTests([reading({ state: 'skipped' })], [])
  const [recovered] = trackedTests([], [held({ health: 'healthy' })])
  const [dormant] = trackedTests([reading({ health: 'dormant' })], [])
  assert.deepEqual(
    [active, partly, skipped, recovered, dormant].map((t) => [mayQuarantine(t), mayLift(t), mayFix(t)]),
    [[true, false, true], [false, true, true], [false, false, true], [false, true, false], [false, false, false]]
  )
})
