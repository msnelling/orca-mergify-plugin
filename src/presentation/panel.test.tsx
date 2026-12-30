import { assert, type MockHost, type MockRequests, mockHost, mount, test } from 'orca/testing'
import { throwing, unavailable } from '../adapters/orca/mount.ts'
import * as fixtures from './fixtures.ts'
import * as panel from './panel.tsx'
import type { QueueRow, RepositoryView, Snapshot } from './protocol.ts'

const TOKEN = 'mut_test_0000'

const notConnected = (requests: MockRequests = {}) =>
  mount(panel, { host: mockHost({ requests: { 'state.get': fixtures.disconnected, ...requests } }) })

test('before the worker answers, the panel shows a loading placeholder and no controls', async () => {
  const view = await mount(panel.default)
  assert.ok(view.find({ type: 'Skeleton' }))
  assert.equal(view.findAll({ type: 'Button' }).length, 0)
  await view.unmount()
})

test('not connected shows only the two ways to connect', async () => {
  const view = await notConnected()
  assert.deepEqual(view.findAll({ type: 'Button' }).map((button) => button.text), ['Use Mergify CLI login', 'Save'])
  assert.ok(view.find({ type: 'Text', text: 'or paste a token' }))
  assert.equal(view.find({ type: 'Input', label: 'Mergify token' })?.props.type, 'password')
  assert.equal(view.findAll({ type: 'Heading' }).length, 0)
  assert.equal(view.findAll({ type: 'Callout' }).length, 0)
  assert.deepEqual([view.errors, view.refusals, view.warnings], [[], [], []])
  await view.unmount()
})

test('not connected because Mergify rejected the token says so once, above the two ways to connect', async () => {
  const view = await notConnected({ 'state.get': fixtures.rejected, 'connection.saveToken': { ok: false, message: 'Mergify rejected the token.' } })
  const reasons = () => view.findAll({ type: 'Callout' }).map((callout) => callout.text)
  assert.deepEqual(reasons(), ['Mergify rejected the token.'])
  const drawn = JSON.stringify(view.tree())
  assert.ok(drawn.indexOf('Mergify rejected the token.') < drawn.indexOf('Use Mergify CLI login'))
  await view.type({ type: 'Input' }, TOKEN)
  await view.press({ text: 'Save' })
  assert.deepEqual(reasons(), ['Mergify rejected the token.'])
  await view.unmount()
})

test('saving a token sends it to the worker once and clears the field; the token is never persisted or drawn', async () => {
  const sent: string[] = []
  const view = await notConnected({
    'connection.saveToken': ({ token }) => {
      sent.push(token)
      return { ok: true }
    }
  })
  await view.type({ type: 'Input' }, TOKEN)
  await view.press({ text: 'Save' })
  assert.deepEqual(sent, [TOKEN])
  assert.equal(view.valueOf({ type: 'Input' }), '')
  assert.ok(!JSON.stringify([view.persisted, view.tree()]).includes(TOKEN))
  await view.unmount()
})

test('Enter in the token field saves too', async () => {
  const sent: string[] = []
  const view = await notConnected({
    'connection.saveToken': ({ token }) => {
      sent.push(token)
      return { ok: true }
    }
  })
  await view.type({ type: 'Input' }, TOKEN, { submit: true })
  assert.deepEqual(sent, [TOKEN])
  assert.equal(view.valueOf({ type: 'Input' }), '')
  await view.unmount()
})

test("a refused token shows the worker's message inline and keeps the field for another try", async () => {
  const view = await notConnected({ 'connection.saveToken': { ok: false, message: 'Mergify rejected this token.' } })
  await view.type({ type: 'Input' }, TOKEN)
  await view.press({ text: 'Save' })
  assert.equal(view.findAll({ type: 'Callout', text: /Mergify rejected this token\./ }).length, 1)
  assert.equal(view.valueOf({ type: 'Input' }), TOKEN)
  await view.unmount()
})

test('the next try takes the last refusal away', async () => {
  let refused = true
  const view = await notConnected({
    'connection.saveToken': () => (refused ? { ok: false, message: 'Mergify rejected this token.' } : { ok: true })
  })
  await view.type({ type: 'Input' }, TOKEN)
  await view.press({ text: 'Save' })
  assert.ok(view.find({ type: 'Callout' }))
  refused = false
  await view.press({ text: 'Save' })
  assert.equal(view.find({ type: 'Callout' }), null)
  await view.unmount()
})

test('the CLI login button asks the worker and shows its refusal', async () => {
  const view = await notConnected({ 'connection.useCli': { ok: false, message: 'The mergify CLI is not logged in.' } })
  await view.press({ text: 'Use Mergify CLI login' })
  assert.ok(view.find({ type: 'Callout', text: /not logged in/ }))
  await view.unmount()
})

test('connecting through the CLI drops a token that was typed but not saved', async () => {
  const view = await notConnected({ 'connection.useCli': { ok: true } })
  await view.type({ type: 'Input' }, TOKEN)
  await view.press({ text: 'Use Mergify CLI login' })
  assert.equal(view.valueOf({ type: 'Input' }), '')
  await view.unmount()
})

test('a rejected request is shown, not thrown', async () => {
  const view = await notConnected({ 'connection.useCli': throwing('timeout') })
  await view.press({ text: 'Use Mergify CLI login' })
  assert.ok(view.find({ type: 'Callout', text: "Orca could not reach the plugin's worker." }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('a failing state.get shows a retry instead of loading for ever', async () => {
  let fail = true
  const view = await notConnected({
    'state.get': () => {
      if (fail) return unavailable()
      return fixtures.disconnected
    }
  })
  assert.ok(view.find({ text: 'Retry' }))
  assert.equal(view.find({ type: 'Skeleton' }), null)
  fail = false
  await view.press({ text: 'Retry' })
  assert.ok(view.find({ text: 'Save' }))
  assert.equal(view.find({ text: 'Retry' }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('a state.changed post replaces what is shown', async () => {
  const view = await notConnected()
  assert.ok(view.find({ text: 'Save' }))
  await view.post('state.changed', fixtures.empty)
  assert.equal(view.find({ text: 'Save' }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test("a press's refusal and an unsaved token go when the connection changes", async () => {
  const view = await notConnected({ 'connection.saveToken': throwing('timeout') })
  await view.type({ type: 'Input' }, TOKEN)
  await view.press({ text: 'Save' })
  assert.ok(view.find({ type: 'Callout' }))
  await view.post('state.changed', fixtures.empty)
  assert.equal(view.find({ type: 'Callout' }), null)
  await view.post('state.changed', fixtures.disconnected)
  assert.equal(view.find({ type: 'Callout' }), null)
  assert.equal(view.valueOf({ type: 'Input' }), '')
  await view.unmount()
})

test('they stay while the connection does', async () => {
  const view = await notConnected({ 'connection.saveToken': { ok: false, message: 'Mergify rejected this token.' } })
  await view.type({ type: 'Input' }, TOKEN)
  await view.press({ text: 'Save' })
  await view.post('state.changed', fixtures.disconnected)
  assert.ok(view.find({ type: 'Callout' }))
  assert.equal(view.valueOf({ type: 'Input' }), TOKEN)
  await view.unmount()
})

test('a changed connection learnt from state.get takes the refusal away too', async () => {
  let answer: Snapshot = fixtures.failed
  const view = await connected(fixtures.failed, { 'state.get': () => answer, 'queue.add': { ok: false, message: 'Mergify cannot queue this pull request.' } })
  await view.press({ testId: 'queue:acme/api#418' })
  assert.ok(view.find({ type: 'Callout', text: /cannot queue/ }))
  answer = fixtures.disconnected
  await view.post('state.changed', fixtures.failed)
  assert.ok(view.find({ text: 'Save' }))
  assert.equal(view.find({ type: 'Callout' }), null)
  await view.unmount()
})

const connectedTo = (view: RepositoryView, requests: MockRequests = {}) => connected(fixtures.connectedTo(view), requests)
const connected = (snapshot: Snapshot, requests: MockRequests = {}) => mount(panel, { host: mockHost({ requests: { 'state.get': snapshot, ...requests } }) })

type Sent = { name: string; input?: unknown; timeoutMs?: number }
const sentBy = (host: MockHost) => host.callsOf('plugin.request') as Sent[]

/** Answers ok to each named request and records what it was sent. */
function recording(...names: string[]): { calls: unknown[]; requests: MockRequests } {
  const calls: unknown[] = []
  const record = (name: string) => (input: unknown) => {
    calls.push([name, input])
    return { ok: true as const }
  }
  return { calls, requests: Object.fromEntries(names.map((name) => [name, record(name)])) }
}

test('an empty connected panel says so once, under the name of the repository', async () => {
  const view = await connected(fixtures.empty)
  assert.deepEqual(view.findAll({ type: 'EmptyState' }).map(({ label }) => label), ['Nothing queued or ready'])
  assert.deepEqual(view.findAll({ type: 'Heading' }).map(({ text }) => text), ['acme/api'])
  assert.deepEqual([view.errors, view.refusals, view.warnings], [[], [], []])
  await view.unmount()
})

for (const [scenario, snapshot, title, headings] of [
  ['a repository without a Mergify queue', fixtures.noQueue, 'No Mergify queue', ['acme/web']],
  ['no GitHub repository in focus', fixtures.noRepository, 'No local GitHub repository in focus', []]
] as const) {
  test(`${scenario} is said in an empty state, with no warning and nothing to press`, async () => {
    const view = await connected(snapshot)
    assert.deepEqual(view.findAll({ type: 'EmptyState' }).map(({ label }) => label), [title])
    assert.deepEqual(view.findAll({ type: 'Heading' }).map(({ text }) => text), headings)
    assert.deepEqual([view.findAll({ type: 'Callout' }), view.findAll({ type: 'Button' })], [[], []])
    assert.deepEqual([view.errors, view.refusals, view.warnings], [[], [], []])
    await view.unmount()
  })
}

test('until the repository is found and its queue read, a loading placeholder stands in, unless a note says why not', async () => {
  const unread: RepositoryView = { ...fixtures.emptyView, placeholder: 'loading', tests: null }
  const unknown: Snapshot = { status: 'connected', notes: [], repository: 'unknown' }
  const noted: Snapshot = { ...unknown, notes: ['Orca is not answering; retrying.'] }
  for (const [snapshot, loading] of [[fixtures.connectedTo(unread), 1], [unknown, 1], [noted, 0]] as const) {
    const view = await connected(snapshot)
    assert.equal(view.findAll({ type: 'Skeleton' }).length, loading)
    assert.equal(view.find({ type: 'EmptyState' }), null)
    await view.unmount()
  }
})

test('the queue section draws each row with its summary and its own controls, naming the repository once', async () => {
  const view = await connected(fixtures.queued)
  assert.deepEqual(view.findAll({ type: 'Heading' }).map((heading) => heading.text), ['acme/api', 'Queue', 'Ready to queue'])
  assert.equal(view.findAll({ text: /acme\/api/, type: 'Text' }).length, 0)
  assert.ok(view.find({ text: /1st · CI 45\/67 · ~12 min/ }))
  assert.ok(view.find({ testId: 'dequeue:acme/api#412' }))
  assert.ok(view.find({ testId: 'queue:acme/api#418' }))
  assert.equal(view.find({ type: 'EmptyState' }), null)
  assert.deepEqual([view.errors, view.refusals, view.warnings], [[], [], []])
  await view.unmount()
})

test('a queued row offers Dequeue, one that left Requeue, Open PR and Dismiss, and a requested one nothing', async () => {
  const kinds = ['queued', 'requested', 'left'] as const
  const queue = kinds.map((kind): QueueRow => ({ ...fixtures.queuedView.queue[0], key: kind, kind }))
  const view = await connectedTo({ ...fixtures.emptyView, queue, placeholder: null, tests: null })
  assert.deepEqual(view.findAll({ type: 'Button' }).map((button) => button.key), ['dequeue:queued', 'requeue:left', 'open-pr:left', 'dismiss:left'])
  await view.unmount()
})

test('Dequeue, Queue and Requeue each send their pull request', async () => {
  const { calls, requests } = recording('queue.add', 'queue.remove')
  const view = await connected(fixtures.failed, requests)
  await view.press({ testId: 'dequeue:acme/api#412' })
  await view.press({ testId: 'queue:acme/api#418' })
  await view.press({ testId: 'requeue:acme/api#409' })
  assert.deepEqual(calls, [
    ['queue.remove', { pullRequest: 'acme/api#412' }],
    ['queue.add', { pullRequest: 'acme/api#418' }],
    ['queue.add', { pullRequest: 'acme/api#409' }]
  ])
  await view.unmount()
})

test('a refusal from Mergify is shown inline once and the rows stay as the worker last reported them', async () => {
  const view = await connected(fixtures.queued, { 'queue.add': { ok: false, message: 'Mergify cannot queue this pull request.' } })
  await view.press({ testId: 'queue:acme/api#418' })
  assert.equal(view.findAll({ type: 'Callout', text: /cannot queue/ }).length, 1)
  assert.ok(view.find({ testId: 'queue:acme/api#418' }))
  await view.unmount()
})

test('the refusal of a press goes with the repository it was about', async () => {
  const view = await connected(fixtures.queued, { 'queue.add': { ok: false, message: 'Mergify cannot queue this pull request.' } })
  await view.press({ testId: 'queue:acme/api#418' })
  await view.post('state.changed', fixtures.queued)
  assert.ok(view.find({ type: 'Callout' }))
  await view.post('state.changed', fixtures.noQueue)
  assert.equal(view.find({ type: 'Callout' }), null)
  await view.unmount()
})

test("the worker's notes share one callout, a line each", async () => {
  const notes = ['Mergify is not answering; retrying.', 'The gh CLI is not logged in.']
  const view = await connected({ status: 'connected', notes, repository: fixtures.queuedView })
  assert.equal(view.findAll({ type: 'Callout' }).length, 1)
  for (const text of notes) assert.equal(view.findAll({ type: 'Text', text }).length, 1)
  await view.unmount()
})

test('a note that says the same as the refusal of a press is shown once', async () => {
  const message = 'Orca cannot reach its secret storage.'
  const view = await connected({ status: 'connected', notes: [message, 'Not everything is shown.'], repository: fixtures.queuedView }, { 'queue.add': { ok: false, message } })
  await view.press({ testId: 'queue:acme/api#418' })
  assert.deepEqual(view.findAll({ type: 'Callout' }).map((callout) => callout.text), [message, 'Not everything is shown.'])
  await view.unmount()
})

test("a failed row shows Mergify's verdict beside Quarantine, and offers Fix only where the snapshot allows", async () => {
  const view = await connected(fixtures.failed)
  assert.ok(view.find({ text: /flaky · high impact/ }))
  assert.ok(view.find({ testId: 'quarantine:test:acme/api:test_login_timeout' }))
  assert.ok(view.find({ testId: 'fix:test:acme/api:test_login_timeout' }))
  assert.ok(view.find({ text: 'build / lint' }))
  assert.equal(view.find({ testId: 'fix:check:acme/api#409:build / lint' }), null)
  assert.deepEqual([view.errors, view.refusals, view.warnings], [[], [], []])
  await view.unmount()
})

test('Quarantine and Fix with agent send the row', async () => {
  const host = mockHost({ requests: { 'state.get': fixtures.failed, 'test.quarantine': { ok: true }, 'fix.dispatch': { ok: true } } })
  const view = await mount(panel, { host })
  await view.press({ testId: 'quarantine:test:acme/api:test_login_timeout' })
  await view.press({ testId: 'fix:test:acme/api:test_login_timeout' })
  const sent = sentBy(host)
  const fix = sent.find((call) => call.name === 'fix.dispatch')
  assert.deepEqual(sent.find((call) => call.name === 'test.quarantine')?.input, { repository: 'acme/api', testName: 'test_login_timeout' })
  assert.deepEqual(fix?.input, { kind: 'test', repository: 'acme/api', testName: 'test_login_timeout', testId: 't-1', projectId: 'p-api' })
  await view.unmount()
})

test('every press waits up to the host maximum for the worker', async () => {
  const accepted = { ok: true } as const
  const login = mockHost({ requests: { 'state.get': fixtures.disconnected, 'connection.useCli': accepted, 'connection.saveToken': accepted } })
  const notConnectedView = await mount(panel, { host: login })
  await notConnectedView.press({ text: 'Use Mergify CLI login' })
  await notConnectedView.type({ type: 'Input' }, TOKEN)
  await notConnectedView.press({ text: 'Save' })
  await notConnectedView.unmount()
  const work = mockHost({ requests: { 'state.get': fixtures.failed, 'queue.add': accepted, 'queue.remove': accepted, 'test.quarantine': accepted, 'fix.dispatch': accepted } })
  const connectedView = await mount(panel, { host: work })
  await connectedView.press({ testId: 'queue:acme/api#418' })
  await connectedView.press({ testId: 'dequeue:acme/api#412' })
  await connectedView.press({ testId: 'quarantine:test:acme/api:test_login_timeout' })
  await connectedView.press({ testId: 'fix:test:acme/api:test_login_timeout' })
  await connectedView.unmount()
  const presses = [...sentBy(login), ...sentBy(work)].filter(({ name }) => name !== 'state.get')
  assert.deepEqual(
    presses.map(({ name, timeoutMs }) => [name, timeoutMs]),
    ['connection.useCli', 'connection.saveToken', 'queue.add', 'queue.remove', 'test.quarantine', 'fix.dispatch'].map((name) => [name, 120_000])
  )
})

test('Fix with agent on a check names its pull request and the check', async () => {
  const key = 'check:acme/api#409:build / lint'
  const queue: QueueRow[] = fixtures.failedView.queue.map((row) => ({ ...row, checks: row.checks.map((check) => ({ ...check, canFix: true })) }))
  const { calls, requests } = recording('fix.dispatch')
  const view = await connectedTo({ ...fixtures.failedView, queue }, requests)
  await view.press({ testId: `fix:${key}` })
  assert.deepEqual(calls, [['fix.dispatch', { kind: 'check', pullRequest: 'acme/api#409', checkName: 'build / lint', projectId: 'p-api' }]])
  await view.unmount()
})

test('Open PR opens the pull request in the browser as the first thing the press does', async () => {
  const host = mockHost({ requests: { 'state.get': fixtures.failed } })
  const view = await mount(panel, { host })
  await view.press({ testId: 'open-pr:acme/api#409' })
  assert.deepEqual(host.callsOf('shell.openExternal'), [{ url: 'https://github.com/acme/api/pull/409' }])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('a browser Orca cannot open is shown, not thrown', async () => {
  const host = mockHost({
    requests: { 'state.get': fixtures.failed },
    results: { 'shell.openExternal': unavailable }
  })
  const view = await mount(panel, { host })
  await view.press({ testId: 'open-pr:acme/api#409' })
  assert.ok(view.find({ type: 'Callout', text: 'Orca could not open the pull request.' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('Dismiss, Open workspace and Clear send their keys', async () => {
  const { calls, requests } = recording('departure.dismiss', 'fix.open', 'fix.clear')
  const departed = await connected(fixtures.failed, requests)
  await departed.press({ testId: 'dismiss:acme/api#409' })
  await departed.unmount()
  const atWork = await connected(fixtures.backlog, requests)
  await atWork.press({ testId: 'open-ws:test:acme/api:test_login_timeout' })
  await atWork.press({ testId: 'clear:test:acme/api:test_login_timeout' })
  await atWork.unmount()
  assert.deepEqual(calls, [
    ['departure.dismiss', { pullRequest: 'acme/api#409' }],
    ['fix.open', { workspaceId: 'identity:ws-fix' }],
    ['fix.clear', { key: 'test:acme/api:test_login_timeout' }]
  ])
})

const SHOW_TESTS = 'Show flaky and broken tests'

test('until they are loaded the tests are one button, which asks the worker for those of the repository', async () => {
  const { calls, requests } = recording('backlog.select')
  const view = await connected(fixtures.queued, requests)
  assert.equal(view.findAll({ text: /flaky and broken tests/i, type: 'Heading' }).length, 0)
  await view.press({ text: SHOW_TESTS, type: 'Button' })
  assert.deepEqual(calls, [['backlog.select', { repository: 'acme/api' }]])
  await view.unmount()
})

test('tests that could not be loaded say why and can be asked for again', async () => {
  const note = 'Mergify is not answering.'
  const view = await connectedTo({ ...fixtures.queuedView, tests: { offersLoad: true, note, rows: [] } })
  assert.equal(view.findAll({ type: 'Text', text: note }).length, 1)
  assert.ok(view.find({ text: SHOW_TESTS, type: 'Button' }))
  await view.unmount()
})

test('an agent that did not start is said so, with the workspace still to open or clear', async () => {
  const { tests } = fixtures.backlogView
  assert.ok(tests)
  const rows = tests.rows.map((row) => (row.fix ? { ...row, fix: { ...row.fix, agentStarted: false } } : row))
  const view = await connectedTo({ ...fixtures.backlogView, tests: { ...tests, rows } })
  assert.equal(view.findAll({ text: 'agent did not start', type: 'Badge' }).length, 1)
  assert.equal(view.find({ text: 'agent working', type: 'Badge' }), null)
  assert.ok(view.find({ testId: 'open-ws:test:acme/api:test_login_timeout' }))
  assert.ok(view.find({ testId: 'clear:test:acme/api:test_login_timeout' }))
  await view.unmount()
})

test('the backlog draws verdict, quarantine state and the agent at work, each once per row', async () => {
  const view = await connected(fixtures.backlog)
  assert.equal(view.findAll({ text: 'quarantined', type: 'Badge' }).length, 1)
  assert.equal(view.findAll({ text: 'agent working', type: 'Badge' }).length, 1)
  assert.ok(view.find({ testId: 'open-ws:test:acme/api:test_login_timeout' }))
  assert.equal(view.find({ testId: 'fix:test:acme/api:test_login_timeout' }), null)
  assert.ok(view.find({ testId: 'fix:test:acme/api:test_invoice_totals' }))
  assert.equal(view.findAll({ text: 'Flaky and broken tests', type: 'Heading' }).length, 1)
  assert.equal(view.find({ text: SHOW_TESTS }), null)
  assert.deepEqual([view.errors, view.refusals, view.warnings], [[], [], []])
  await view.unmount()
})

test('feature absent shows the one-line note and no test rows or test buttons', async () => {
  const view = await connected(fixtures.featureAbsent)
  assert.equal(view.findAll({ text: /not part of this organisation's Mergify plan/ }).length, 1)
  assert.equal(view.findAll({ type: 'ListItem' }).length, 0)
  assert.equal(view.findAll({ type: 'Button' }).filter((button) => button.key?.startsWith('quarantine:')).length, 0)
  await view.unmount()
})

test('a post with an unseen departure while the panel is visible asks state.get again, which is the seen signal; hidden, it does not', async () => {
  const host = mockHost({ requests: { 'state.get': fixtures.queued } })
  const view = await mount(panel, { host })
  const gets = () => sentBy(host).filter((call) => call.name === 'state.get').length
  await view.post('state.changed', fixtures.failed)
  assert.equal(gets(), 2)
  await view.setVisible(false)
  await view.post('state.changed', fixtures.failed)
  assert.equal(gets(), 2)
  await view.post('state.changed', fixtures.queued)
  assert.equal(gets(), 2)
  await view.unmount()
})
