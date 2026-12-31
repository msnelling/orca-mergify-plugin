import { assert, test } from 'orca/testing'
import { quarantined, testReading } from './fixtures.ts'
import { appliesOn, isIn, mayFix, mayLift, mayQuarantine, type TestFilter, type TestReading, trackedTests } from './tracked-test.ts'

test('the rows of one test merge to its worst health since the first job had it, its highest impact and all its places', () => {
  const rows = [
    testReading({ health: 'flaky', since: 100 }),
    testReading({ health: 'broken', impact: 'low', since: 900, place: { pipeline: 'CI', job: 'e2e' } }),
    testReading({ health: 'broken', impact: null, since: 700, place: { pipeline: 'Nightly', job: 'e2e' } })
  ]
  const [merged] = trackedTests(rows, [])
  assert.deepEqual([merged.health, merged.impact, merged.since, merged.places.length], ['broken', 'high', 700, 3])
})

test('a test is quarantined when all its rows are, partly when some are, skipped when one is and none is quarantined', () => {
  const stateOf = (...states: TestReading['state'][]) => trackedTests(states.map((state) => testReading({ state })), [])[0].state
  assert.deepEqual([stateOf('quarantined', 'quarantined'), stateOf('quarantined', null), stateOf('skipped', null), stateOf(null)], ['quarantined', 'partly-quarantined', 'skipped', 'active'])
})

const dormantInNightly = testReading({ health: 'dormant', place: { pipeline: 'Nightly', job: 'e2e' } })

test('a job in which a test is dormant is none of its places while it runs in another', () => {
  const [merged] = trackedTests([dormantInNightly, testReading()], [])
  assert.deepEqual([merged.health, merged.places], ['flaky', [{ pipeline: 'CI', job: 'unit' }]])
})

test('a test quarantined in every job that runs it is quarantined, though it is not where it is dormant', () => {
  const [merged] = trackedTests([dormantInNightly, testReading({ state: 'quarantined' })], [quarantined({ job: 'unit' })])
  assert.equal(merged.state, 'quarantined')
})

test('a test keeps the places of all its failing jobs, and those of its dormant ones when it runs in no other', () => {
  const e2e = { pipeline: 'CI', job: 'e2e' }
  const placesOf = (...healths: [TestReading['health'], TestReading['health']]) =>
    trackedTests([testReading({ health: healths[0] }), testReading({ health: healths[1], place: e2e })], [])[0].places
  const both = [{ pipeline: 'CI', job: 'unit' }, e2e]
  assert.deepEqual([placesOf('broken', 'flaky'), placesOf('dormant', 'dormant')], [both, both])
})

test('a quarantined test that no row tells of is listed with the health its quarantine gives', () => {
  const [only] = trackedTests([], [quarantined({ testId: 't-9', name: 'test_webhook', health: 'healthy' })])
  assert.deepEqual([only.name, only.health, only.state, only.since, only.places], ['test_webhook', 'healthy', 'quarantined', null, []])
})

test('quarantines are held by the test they are for', () => {
  const [merged] = trackedTests([testReading({ state: 'quarantined' })], [quarantined(), quarantined({ id: 'q-2', job: 'e2e' })])
  assert.deepEqual(merged.quarantines.map(({ id }) => id), ['q-1', 'q-2'])
})

test('a quarantine for a job that no row tells of makes it partly quarantined: Mergify would refuse another one', () => {
  const [merged] = trackedTests([testReading()], [quarantined({ job: 'e2e' })])
  assert.deepEqual([merged.state, mayQuarantine(merged), mayLift(merged)], ['partly-quarantined', false, true])
})

test('healthy ones come first, then broken, flaky, dormant and unknown; then by impact, then the longest', () => {
  const rows = [
    testReading({ testId: 'dormant', health: 'dormant', impact: null }),
    testReading({ testId: 'low', impact: 'low' }),
    testReading({ testId: 'undated', since: null }),
    testReading({ testId: 'new', since: 900 }),
    testReading({ testId: 'old', since: 100 }),
    testReading({ testId: 'broken', health: 'broken', impact: 'low' })
  ]
  const lone = [quarantined({ testId: 'unknown', health: null }), quarantined({ testId: 'healthy', health: 'healthy' })]
  assert.deepEqual(trackedTests(rows, lone).map(({ testId }) => testId), ['healthy', 'broken', 'old', 'new', 'undated', 'low', 'dormant', 'unknown'])
})

test('a quarantine applies on its own branch or on every one; on a branch not known, only the latter', () => {
  assert.deepEqual(
    [appliesOn(quarantined(), 'main'), appliesOn(quarantined({ branch: 'main' }), 'main'), appliesOn(quarantined({ branch: 'release' }), 'main'), appliesOn(quarantined({ branch: 'main' }), ''), appliesOn(quarantined(), '')],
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
  const [active] = trackedTests([testReading()], [])
  const [partly] = trackedTests([testReading({ state: 'quarantined' }), testReading()], [quarantined({ job: 'unit' })])
  const [skipped] = trackedTests([testReading({ state: 'skipped' })], [])
  const [recovered] = trackedTests([], [quarantined({ health: 'healthy' })])
  const [dormant] = trackedTests([testReading({ health: 'dormant' })], [])
  assert.deepEqual(
    [active, partly, skipped, recovered, dormant].map((t) => [mayQuarantine(t), mayLift(t), mayFix(t)]),
    [[true, false, true], [false, true, true], [false, false, true], [false, true, false], [false, false, false]]
  )
})
