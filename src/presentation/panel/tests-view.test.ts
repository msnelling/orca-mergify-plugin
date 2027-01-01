import { assert, test } from 'orca/testing'
import * as fixtures from '../fixtures.ts'
import type { FactsRow, FixAttempt, TestFigures, TestsSection, TrackedTestRow } from '../protocol.ts'
import { count, draw, drawView, plain } from './draw-panel.ts'
import type { PanelModel } from './model.ts'

const { NOW, fix: fixAt, fixPullRequest, knownTest, quarantinedTest, testsLoaded } = fixtures
const DAY = 86_400_000
const show = (tests: Partial<TestsSection> = {}, over: Partial<PanelModel> = {}) => drawView({ ...fixtures.emptyView, tests: { ...testsLoaded, ...tests } }, { tab: 'tests', ...over })
/** One test by itself, under the figures. */
const only = (row: TrackedTestRow, over: Partial<PanelModel> = {}) => {
  const drawn = show({ rows: [row] }, over)
  return { ...drawn, text: drawn.text.split('Healthy | ')[1] }
}
const withFacts = (over: Partial<FactsRow>) => only({ ...knownTest, facts: { ...(knownTest.facts as FactsRow), ...over } })
const figures = (over: Partial<TestFigures>) => ({ ...(testsLoaded.figures as TestFigures), ...over })
const QUARANTINED = { testFilter: 'quarantined' } as const

test('the queue and the tests each have a tab, with how many there are', () => {
  const queue = draw(fixtures.queued)
  assert.match(queue.text, /^api \| Queue \| 4 \| Tests \| 4 \| #412/)
  assert.match(queue.markup, /aria-current="true"[^>]*>Queue/)
  assert.ok(!queue.text.includes('totals include the late fee'))
  const tests = draw(fixtures.queued, { tab: 'tests' })
  assert.match(tests.markup, /aria-current="true"[^>]*>Tests/)
  assert.ok(!tests.text.includes('Evict cache entries') && !tests.markup.includes('<details open'))
  assert.deepEqual(tests.buttons.filter(({ look }) => look === 'tab').map(({ press }) => press), [{ do: 'show-tab', tab: 'queue' }, { do: 'show-tab', tab: 'tests' }])
})

test('the figures come first, each in its colour', () => {
  const { text, markup } = show()
  assert.match(text, /^api \| Queue \| 0 \| Tests \| 4 \| 1 \| Broken \| 3 \| Flaky \| 2 \| Quarantined \| 1 \| Dormant \| 1,284 \| Healthy \| totals/)
  assert.deepEqual([...markup.matchAll(/class="number (\w+)"/g)].map(([, look]) => look), ['broken', 'flaky', 'quarantined', 'dormant', 'healthy'])
})

test('all but the healthy ones can be pressed to filter by; the one that is, says so', () => {
  const { buttons, markup } = show({}, QUARANTINED)
  assert.deepEqual(buttons.filter(({ look }) => look === 'figure').map(({ press }) => press), (['broken', 'flaky', 'quarantined', 'dormant'] as const).map((filter) => ({ do: 'filter-tests', filter })))
  assert.deepEqual([...markup.matchAll(/aria-pressed="(\w+)"/g)].map(([, pressed]) => pressed), ['false', 'false', 'true', 'false'])
})

test('a figure of zero is grey and cannot be pressed, one that was cut says so, one that is not known is left out', () => {
  const { text, markup, buttons } = show({ figures: figures({ broken: { count: 0, isMore: false }, flaky: { count: 200, isMore: true }, dormant: null, healthy: null }) })
  assert.match(text, /Tests \| 200\+ \| 0 \| Broken \| 200\+ \| Flaky \| 2 \| Quarantined \| totals/)
  assert.ok(markup.includes('class="number none">0<'))
  assert.equal(buttons.filter(({ look }) => look === 'figure').length, 2)
})

const names = (text: string) => ['retries a failed webhook', 'totals include the late fee', 'expires after the login timeout', 'paginates past the last page', 'opens the details of that row', 'imports a legacy report'].filter((name) => text.includes(name))

test('unfiltered it lists the broken and the flaky; a figure lists its own', () => {
  assert.deepEqual(names(show().text), ['totals include the late fee', 'expires after the login timeout', 'paginates past the last page', 'opens the details of that row'])
  assert.deepEqual(names(show({}, { testFilter: 'broken' }).text), ['totals include the late fee'])
  assert.deepEqual(names(show({}, QUARANTINED).text), ['retries a failed webhook', 'expires after the login timeout'])
  assert.deepEqual(names(show({}, { testFilter: 'dormant' }).text), ['imports a legacy report'])
})

test('a filter that nothing is left of shows what no filter does', () => {
  const drawn = show({ figures: figures({ quarantined: { count: 0, isMore: false } }) }, QUARANTINED)
  assert.equal(names(drawn.text).length, 4)
  assert.ok(!drawn.markup.includes('aria-pressed="true"'))
})

test('a row tells the test, its file, since when, and its impact', () => {
  const { text } = show()
  assert.ok(text.includes('totals include the late fee | invoice-totals.test.ts, broken for 2d | High impact'))
  assert.match(only({ ...knownTest, file: null }).text, /^opens the details of that row \| Flaky for 9h \| Low impact/)
  assert.ok(show({}, { testFilter: 'dormant' }).text.includes('imports a legacy report | legacy-import.test.ts, last ran 21d ago'))
  assert.match(only({ ...quarantinedTest, health: null, since: null, quarantines: [] }, QUARANTINED).text, /^expires after the login timeout \| login.spec.ts, no recent runs/)
})

test('on the right stands what matters most: the agent, then the state, then the impact', () => {
  const asideOf = (over: Partial<TrackedTestRow>, model?: Partial<PanelModel>) => only({ ...knownTest, ...over }, model).text.split(' | ')[2]
  const fix = fixAt('working')
  assert.deepEqual(
    [asideOf({ state: 'quarantined', fix }), asideOf({ state: 'quarantined' }), asideOf({ state: 'partly-quarantined' }), asideOf({ state: 'partly-quarantined' }, QUARANTINED), asideOf({ state: 'skipped' }), asideOf({ state: 'quarantined' }, QUARANTINED)],
    ['Agent working', 'Quarantined', 'Partly quarantined', 'Partly quarantined', 'Skipped', 'Low impact']
  )
  assert.ok(show({}, QUARANTINED).text.includes('retries a failed webhook | webhook.test.ts | Healthy again'))
})

const open431 = { ...fixPullRequest, state: 'open', mergedAt: null } as const
const closed431 = { ...open431, state: 'closed' } as const
const attempted = (fix: FixAttempt, canFix = false) => only({ ...knownTest, canFix, fix })
/** What an open row says of the attempt, which stands before the facts. */
const attemptOf = (fix: FixAttempt) => attempted(fix).text.split(' | Fails | ')[0].split(' | ').slice(3).join(' | ')

test('a fix is told by how far it has come', () => {
  const badgeOf = (fix: FixAttempt) => attempted(fix).text.split(' | ')[2]
  assert.deepEqual(
    [fixAt('working'), fixAt('not-started'), fixAt('open', { pullRequest: open431 }), fixAt('merged', { pullRequest: fixPullRequest }), fixAt('failed-again', { pullRequest: fixPullRequest }), fixAt('abandoned')].map(badgeOf),
    ['Agent working', 'Agent did not start', 'Fix open', 'Fix merged', 'Fix did not hold', 'Fix abandoned']
  )
})

test('while a fix may still succeed, the open row says when it was sent and what would have another agent sent, in place of the button', () => {
  assert.equal(attemptOf(fixAt('working')), 'Sent to an agent 3d ago. Another can be sent if its workspace is removed before it opens a pull request.')
  assert.equal(attemptOf(fixAt('not-started')), 'Sent to an agent 3d ago. Start it in its workspace, or clear this attempt to send another.')
  assert.equal(attemptOf(fixAt('open', { pullRequest: open431 })), 'Sent to an agent 3d ago, which opened | #431 | . Another can be sent if that is closed unmerged, or the test fails after it merges.')
  assert.equal(attemptOf(fixAt('merged', { pullRequest: fixPullRequest })), 'Sent to an agent 3d ago, which opened | #431 | , merged 2d ago. Another can be sent if the test fails again.')
  for (const fix of [fixAt('working'), fixAt('not-started'), fixAt('open', { pullRequest: open431 }), fixAt('merged', { pullRequest: fixPullRequest })]) {
    assert.deepEqual(attempted(fix).labels.filter((label) => /agent|again/i.test(label)), [])
  }
})

test('a fix that is over without success says what became of it, and another agent can be sent', () => {
  assert.equal(attemptOf(fixAt('failed-again', { pullRequest: fixPullRequest })), 'Sent to an agent 3d ago, which opened | #431 | , merged 2d ago.')
  assert.equal(attemptOf(fixAt('abandoned', { pullRequest: closed431 })), 'Sent to an agent 3d ago, which opened | #431 | , closed unmerged.')
  assert.equal(attemptOf(fixAt('abandoned', { workspaceId: null })), 'Sent to an agent 3d ago. Its workspace was removed before it opened a pull request.')
  const again = attempted(fixAt('abandoned', { workspaceId: null }), true)
  assert.deepEqual(again.labels.slice(-3), ['Send again', 'Clear', 'Quarantine'])
  assert.deepEqual(again.buttons.find(({ label }) => label === 'Send again')?.press, {
    do: 'request', name: 'fix.dispatch', input: { kind: 'test', repository: 'acme/api', testName: knownTest.testName, testId: 't-4', projectId: null }, subject: `tests ${knownTest.key}`
  })
})

test('times that were not recorded are left out of what is said of a fix', () => {
  assert.equal(attemptOf(fixAt('merged', { at: null, pullRequest: { ...fixPullRequest, mergedAt: null } })), 'Sent to an agent, which opened | #431 | , merged. Another can be sent if the test fails again.')
})

test('the pull request of a fix opens, and its workspace does while it is there', () => {
  const merged = attempted(fixAt('merged', { pullRequest: fixPullRequest }))
  assert.deepEqual(merged.buttons.filter(({ look }) => look === 'open').map(({ press }) => press)[0], { do: 'open', pullRequest: 'acme/api#431', url: 'https://github.com/acme/api/pull/431' })
  assert.ok(merged.labels.includes('Open its workspace'))
  assert.ok(!attempted(fixAt('merged', { pullRequest: fixPullRequest, workspaceId: null })).labels.includes('Open its workspace'))
})

test('an open row tells how often it fails, since what, where, its history and its latest error', () => {
  assert.equal(only(knownTest).text, [
    'opens the details of that row', 'audit-log.spec.ts, flaky for 9h', 'Low impact', 'Fails', '0.6% of runs, last 9h ago', 'Last passed', '20m ago', 'Since', '#580', 'Regenerate the release notes', 'In', 'Audit-log row activation',
    'Runs in', 'Nightly, e2e-flaky-detection', 'Healthy from 20 Oct, flaky from 30 Dec', '20 Oct', 'today', 'Error', 'once', 'expect(locator).toHaveText(expected) failed Expected: "d2" Received: "d1"', 'Fix with agent', 'Quarantine'
  ].join(' | '))
})

test('what is not known of a test is left out', () => {
  const { text } = withFacts({ failureRate: null, lastFailureAt: null, lastSuccessAt: null, since: null, changes: [], failure: null })
  assert.equal(text, 'opens the details of that row | audit-log.spec.ts, flaky for 9h | Low impact | In | Audit-log row activation | Runs in | Nightly, e2e-flaky-detection | Fix with agent | Quarantine')
  assert.ok(withFacts({ failureRate: null }).text.includes('Fails | Last 9h ago'))
})

test('many places and errors are counted', () => {
  assert.ok(only({ ...knownTest, places: ['CI, unit', 'CI, e2e', 'Nightly, e2e'] }).text.includes('Runs in | CI, unit; CI, e2e and 1 more'))
  const failure = { type: 'Error', message: 'late', count: 3 }
  assert.ok(withFacts({ failure, otherFailures: 2 }).text.includes('Error | 3 times | late | and 2 other errors'))
  assert.ok(withFacts({ failure, otherFailures: 1 }).text.includes('and 1 other error |'))
})

test('the pull request it is since opens', () => {
  const press = only(knownTest).buttons.find(({ look }) => look === 'open')?.press
  assert.deepEqual(press, { do: 'open', pullRequest: 'acme/api#580', url: 'https://github.com/acme/api/pull/580' })
})

test('the history is drawn to scale, and not at all when it has no length', () => {
  const changes: FactsRow['changes'] = [{ at: NOW - 4 * DAY, health: 'healthy' }, { at: NOW - 3 * DAY, health: 'broken' }, { at: NOW - 2 * DAY, health: 'flaky' }]
  assert.deepEqual([...withFacts({ changes }).markup.matchAll(/class="(\w+)" style="--share:([\d.]+)"/g)].map(([, health, share]) => [health, share]), [['healthy', '0.250'], ['broken', '0.250'], ['flaky', '0.500']])
  for (const none of [[], [{ at: NOW, health: 'flaky' as const }], [{ at: NOW + DAY, health: 'flaky' as const }]]) {
    const { markup, text } = withFacts({ changes: none })
    assert.ok(!markup.includes('--share') && !text.includes('today') && !/NaN|Infinity/.test(markup))
  }
})

test('a quarantine says by whom, since when, why, how it ends and what it covers', () => {
  const [byMergify] = quarantinedTest.quarantines
  assert.ok(only(quarantinedTest).text.includes('By Mergify, 12d ago: "Flaky". Ends when the test is healthy. |'))
  const byHand = { byHand: true, at: NOW - 11 * DAY, reason: '', endsWhenHealthy: false, covers: 'Nightly, e2e' }
  assert.ok(only({ ...quarantinedTest, quarantines: [byMergify, byHand] }).text.includes('is healthy. | By hand, 11d ago. Stays until lifted. Covers Nightly, e2e. |'))
  assert.match(only({ ...quarantinedTest, canFix: false, fix: fixAt('working') }).text, /Agent working \| Sent to an agent 3d ago\. [^|]+ \| Quarantined by Mergify, 12d ago/)
})

test('a quarantine can be lifted, and says that it is being', () => {
  const press = { do: 'request', name: 'test.lift', input: { repository: 'acme/api', testId: 't-2' }, subject: `tests ${quarantinedTest.key}` } as const
  const { labels, buttons } = only(quarantinedTest)
  assert.ok(!labels.includes('Quarantine'))
  assert.deepEqual(buttons.find(({ label }) => label === 'Lift quarantine')?.press, press)
  const pending = new Set([JSON.stringify(press)])
  assert.ok(only(quarantinedTest, { pending }).labels.includes('Lifting…'))
  const { subject } = press
  assert.ok(only(quarantinedTest, { refusal: { subject, message: 'This needs write access to the repository.' } }).text.endsWith('This needs write access to the repository.'))
})

test('quarantining and fixing name the test', () => {
  const { buttons } = only(knownTest)
  const { testName, key } = knownTest
  assert.deepEqual(buttons.filter(({ look }) => look === 'primary' || look === 'secondary').map(({ press }) => press), [
    { do: 'request', name: 'fix.dispatch', input: { kind: 'test', repository: 'acme/api', testName, testId: 't-4', projectId: null }, subject: `tests ${key}` },
    { do: 'request', name: 'test.quarantine', input: { repository: 'acme/api', testName }, subject: `tests ${key}` }
  ])
})

const read = { do: 'request', name: 'test.read', input: { repository: 'acme/api', testId: 't-4' }, subject: `tests ${knownTest.key}` } as const

test('opening a row asks what is known of the test, once', () => {
  const opens = (row: TrackedTestRow) => /data-opens="([^"]*)"/.exec(only(row).markup)?.[1]
  assert.deepEqual(JSON.parse(plain(opens({ ...knownTest, facts: null }) ?? '')), read)
  assert.deepEqual([opens(knownTest), opens({ ...knownTest, facts: 'unreadable' })], [undefined, undefined])
})

test('details that cannot be read say so, and can be asked for again', () => {
  const { text, buttons } = only({ ...knownTest, facts: 'unreadable' })
  assert.ok(text.includes('The details could not be read.'))
  assert.deepEqual(buttons.find(({ label }) => label === 'Try again')?.press, read)
})

test('details are said to be read only while they are; a row left without them offers to read them', () => {
  const unread = { ...knownTest, facts: null }
  const reading = only(unread, { pending: new Set([JSON.stringify(read)]) })
  assert.ok(reading.text.includes('Reading the details') && !reading.labels.includes('Read the details'))
  const idle = only(unread)
  assert.ok(!idle.text.includes('Reading the details'))
  assert.deepEqual(idle.buttons.find(({ label }) => label === 'Read the details')?.press, read)
})

test('a long list is cut until it is asked for', () => {
  const rows = Array.from({ length: 20 }, (_, n) => ({ ...knownTest, key: `test:${n}`, shortName: `test_${n}` }))
  assert.ok(show({ rows }).labels.includes('Show all 20') && !show({ rows }).text.includes('test_19'))
  const all = show({ rows }, { allTests: true })
  assert.ok(all.text.includes('test_19') && !all.labels.includes('Show all 20'))
})

test('tests that are being read, are none, or cannot be read are said to be so', () => {
  const pending = new Set([JSON.stringify({ do: 'load-tests', repository: 'acme/api' })])
  assert.ok(draw(fixtures.empty, { tab: 'tests', pending }).text.includes('Reading the test results'))
  assert.ok(draw(fixtures.empty, { tab: 'tests' }).text.includes('The test results have not been read'))
  assert.match(show({ rows: [] }).text, /1,284 \| Healthy \| No flaky or broken tests\.$/)
  const note = 'Test Engine is not set up for this repository.'
  assert.equal(show({ figures: null, note, rows: [] }).text, `api | Queue | 0 | Tests | ${note}`)
})

test('a note stands above the figures, once', () => {
  const note = "Test Engine quarantine is not part of this organisation's Mergify plan."
  const { text } = show({ note, figures: figures({ quarantined: null }) })
  assert.ok(text.includes(`Tests | 4 | ${note} | 1 | Broken`))
  assert.equal(count(text, note), 1)
})

test('nothing that is recorded from CI can put markup in the page', () => {
  const evil = '<img src=x>'
  const row = { ...knownTest, testName: evil, shortName: evil, file: evil, group: evil, places: [evil], quarantines: [{ byHand: true, at: NOW, reason: evil, endsWhenHealthy: false, covers: evil }] }
  const facts = { ...(knownTest.facts as FactsRow), since: { key: evil, number: 1, title: evil, url: evil }, failure: { type: evil, message: evil, count: 1 } }
  assert.ok(!only({ ...row, facts }).markup.includes('<img'))
})
