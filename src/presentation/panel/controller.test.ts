import { assert, test } from 'orca/testing'
import { DEFAULT_SETTINGS } from '../../application/settings.ts'
import * as fixtures from '../fixtures.ts'
import type { Snapshot } from '../protocol.ts'
import { createController, type Host } from './controller.ts'
import { CONNECTION, INITIAL, type PanelModel, type Press } from './model.ts'

const TOKEN = 'mut_test_0000'
type Sent = { name: string; input: unknown; timeoutMs: number | undefined }

async function open(snapshot: Snapshot = fixtures.queued, answers: Record<string, unknown> = {}) {
  const sent: Sent[] = []
  const scheduled: (() => void)[] = []
  const m = { answers: { 'state.get': snapshot, ...answers } as Record<string, unknown>, opened: async () => ({ opened: true }) as { opened: boolean; reason?: string } }
  const drawn: PanelModel[] = [INITIAL]
  const host: Host = {
    request: async (name, input, options) => {
      sent.push({ name, input, timeoutMs: options?.timeoutMs })
      const answer = name in m.answers ? m.answers[name] : { ok: true }
      return typeof answer === 'function' ? answer() : answer
    },
    openExternal: () => m.opened(),
    draw: (model) => void drawn.push(model),
    schedule: (run) => void scheduled.push(run)
  }
  const controller = createController(host)
  await controller.load()
  sent.length = 0
  return Object.assign(m, { controller, sent, scheduled, drawn, model: () => drawn.at(-1) ?? INITIAL })
}

const unreachable = () => {
  throw new Error('timeout')
}
const queue418: Press = { do: 'request', name: 'queue.add', input: { pullRequest: 'acme/api#418' }, subject: 'acme/api#418' }
const useCli: Press = { do: 'request', name: 'connection.useCli', subject: CONNECTION }

test('opening asks for the state; when the worker does not answer that is shown, until it does', async () => {
  const p = await open()
  assert.deepEqual(p.model().snapshot, fixtures.queued)
  p.answers['state.get'] = unreachable
  await p.controller.press({ do: 'load' })
  assert.equal(p.model().unreachable, true)
  p.answers['state.get'] = fixtures.empty
  await p.controller.press({ do: 'load' })
  assert.deepEqual([p.model().unreachable, p.model().snapshot], [false, fixtures.empty])
})

test('a press is pending from the moment it is made until it is answered, and cannot be made twice meanwhile', async () => {
  let answer = (_: unknown) => {}
  const p = await open(fixtures.queued, { 'queue.add': () => new Promise((resolve) => { answer = resolve }) })
  const before = p.drawn.length
  const pressing = p.controller.press(queue418)
  // The first thing drawn already has it pending: a choice drawn as settled would snap back.
  assert.deepEqual([...p.drawn[before].pending], [JSON.stringify(queue418)])
  await p.controller.press(queue418)
  answer({ ok: true })
  await pressing
  assert.equal(p.model().pending.size, 0)
  assert.deepEqual(p.sent, [{ name: 'queue.add', input: { pullRequest: 'acme/api#418' }, timeoutMs: 120_000 }])
})

test('a refusal, or a worker that cannot be reached, is shown where the press was made, and goes with the next press', async () => {
  const p = await open(fixtures.queued, { 'queue.add': { ok: false, message: 'Mergify cannot queue this pull request.' } })
  await p.controller.press(queue418)
  assert.deepEqual(p.model().refusal, { subject: 'acme/api#418', message: 'Mergify cannot queue this pull request.' })
  p.answers['queue.add'] = unreachable
  await p.controller.press(queue418)
  assert.deepEqual(p.model().refusal, { subject: 'acme/api#418', message: "Orca could not reach the plugin's worker." })
  p.answers['queue.add'] = { ok: true }
  await p.controller.press(queue418)
  assert.equal(p.model().refusal, null)
})

test('a refusal and the full list of tests go with the repository they are about, and stay while it does', async () => {
  const p = await open(fixtures.queued, { 'queue.add': { ok: false, message: 'No.' } })
  await p.controller.press({ do: 'all-tests' })
  await p.controller.press(queue418)
  p.controller.show(fixtures.ready)
  assert.deepEqual([p.model().refusal?.message, p.model().allTests], ['No.', true])
  p.controller.show(fixtures.noQueue)
  assert.deepEqual([p.model().refusal, p.model().allTests], [null, false])
})

test('why connecting failed is left to the snapshot; only an unreachable worker is told beside it', async () => {
  const p = await open(fixtures.disconnected, { 'connection.useCli': { ok: false, message: 'The mergify CLI is not logged in.' } })
  await p.controller.press(useCli)
  assert.equal(p.model().refusal, null)
  p.answers['connection.useCli'] = unreachable
  await p.controller.press(useCli)
  assert.equal(p.model().refusal?.subject, CONNECTION)
})

test('a refused disconnect is told', async () => {
  const p = await open(fixtures.empty, { 'connection.disconnect': { ok: false, message: 'Orca cannot reach its secret storage.' } })
  await p.controller.press({ do: 'request', name: 'connection.disconnect', subject: CONNECTION })
  assert.deepEqual(p.model().refusal, { subject: CONNECTION, message: 'Orca cannot reach its secret storage.' })
})

const stoppedAt = (canRetry: boolean) => fixtures.connecting({ means: 'token', step: 'account', failure: { title: 'Mergify is not answering.', remedy: 'Nothing was saved.', canRetry } })

test('a pasted token is kept to try again with, and dropped once connected', async () => {
  const p = await open(fixtures.disconnected, { 'connection.saveToken': { ok: false, message: 'Mergify is not answering.' } })
  await p.controller.press({ do: 'paste-token' })
  p.controller.typed(TOKEN)
  await p.controller.submitToken()
  p.controller.show(stoppedAt(true))
  await p.controller.press({ do: 'retry-connect' })
  assert.deepEqual(p.sent.map(({ name, input }) => [name, input]), [['connection.saveToken', { token: TOKEN }], ['connection.saveToken', { token: TOKEN }]])
  p.controller.show(fixtures.scanning)
  assert.deepEqual([p.model().draft, p.model().pasting], ['', false])
})

test('trying again after the CLI failed asks the CLI again', async () => {
  const p = await open(fixtures.connecting({ means: 'cli', step: 'credential', failure: { title: 'The mergify CLI is not logged in.', remedy: '', canRetry: true } }))
  await p.controller.press({ do: 'retry-connect' })
  assert.deepEqual(p.sent.map(({ name }) => name), ['connection.useCli'])
})

test('leaving a connection abandons it and drops the token; using another one opens the empty field', async () => {
  for (const [pressed, pasting] of [['leave-connect', false], ['paste-token', true]] as const) {
    const p = await open(stoppedAt(false))
    p.controller.typed(TOKEN)
    await p.controller.press({ do: pressed })
    assert.deepEqual([p.model().draft, p.model().pasting, p.sent.map(({ name }) => name)], ['', pasting, ['connection.abandon']])
  }
})

test('with no connection under way, opening the token field asks the worker nothing', async () => {
  const p = await open(fixtures.disconnected)
  await p.controller.press({ do: 'paste-token' })
  assert.deepEqual([p.model().pasting, p.sent], [true, []])
})

const askedForTests = (sent: Sent[]) => sent.filter(({ name }) => name === 'backlog.select').map(({ input }) => input)

test('the tests of a repository are read once when it comes on show, and again on a press', async () => {
  const p = await open(fixtures.scanning)
  p.controller.show(fixtures.empty)
  assert.equal(p.model().pending.size, 1)
  await new Promise((resolve) => setImmediate(resolve))
  p.controller.show(fixtures.empty)
  assert.deepEqual(askedForTests(p.sent), [{ repository: 'acme/api' }])
  await p.controller.press({ do: 'load-tests', repository: 'acme/api' })
  assert.equal(askedForTests(p.sent).length, 2)
})

test('tests that are loaded, or that there are none of without a queue, are not asked for', async () => {
  const p = await open(fixtures.scanning)
  p.controller.show(fixtures.ready)
  p.controller.show(fixtures.noQueue)
  assert.deepEqual(askedForTests(p.sent), [])
})

test('a post with an unseen departure asks for the state again, which is the seen signal', async () => {
  const p = await open()
  p.answers['state.get'] = fixtures.connectedTo({ ...fixtures.failedView, unseenDepartures: 0 })
  p.controller.show(fixtures.failed)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(p.sent.map(({ name }) => name), ['state.get'])
})

test('a merge in the repository on show is shown for a while; one elsewhere is not', async () => {
  const p = await open()
  p.controller.merged({ repository: 'acme/web', number: 77 })
  assert.equal(p.model().merged, null)
  p.controller.merged({ repository: 'acme/api', number: 412 })
  assert.equal(p.model().merged, 412)
  p.scheduled[0]()
  assert.equal(p.model().merged, null)
})

test('a merge that is no longer the latest does not take the latest away', async () => {
  const p = await open()
  p.controller.merged({ repository: 'acme/api', number: 412 })
  p.controller.merged({ repository: 'acme/api', number: 415 })
  p.scheduled[0]()
  assert.equal(p.model().merged, 415)
})

test('a pull request is opened as the first thing the press does; only a failure to is told', async () => {
  const p = await open(fixtures.failed)
  const press: Press = { do: 'open', pullRequest: 'acme/api#409', url: 'https://github.com/acme/api/pull/409' }
  const before = p.drawn.length
  let drawnAtOpen = -1
  p.opened = async () => {
    drawnAtOpen = p.drawn.length
    return { opened: true }
  }
  await p.controller.press(press)
  assert.deepEqual([drawnAtOpen, p.model().refusal], [before, null])
  p.opened = async () => ({ opened: false, reason: 'cancelled' })
  await p.controller.press(press)
  assert.equal(p.model().refusal, null)
  for (const fails of [async () => ({ opened: false, reason: 'consent-unavailable' }), async () => unreachable()]) {
    p.opened = fails
    await p.controller.press(press)
    assert.deepEqual(p.model().refusal, { subject: 'acme/api#409', message: 'Orca could not open the pull request.' })
  }
})

test('a refusal that comes once another repository is on show is not told there', async () => {
  let answer = (_: unknown) => {}
  const p = await open(fixtures.queued, { 'queue.add': () => new Promise((resolve) => { answer = resolve }) })
  const pressing = p.controller.press(queue418)
  p.controller.show(fixtures.noQueue)
  answer({ ok: false, message: 'Mergify cannot queue this pull request.' })
  await pressing
  assert.deepEqual([p.model().refusal, p.model().pending.size], [null, 0])
})

test('trying a token again that is no longer held asks for it, never for the CLI login', async () => {
  const p = await open(stoppedAt(true))
  await p.controller.press({ do: 'retry-connect' })
  assert.deepEqual([p.model().pasting, p.sent.map(({ name }) => name)], [true, ['connection.abandon']])
})

const withOrcaBrowser: Snapshot = { ...(fixtures.queued as Extract<Snapshot, { status: 'connected' }>), settings: { ...DEFAULT_SETTINGS, openPullRequestsIn: 'orca browser' } }

test("with Orca's browser chosen, the worker opens the pull request and the system's stays shut", async () => {
  const p = await open(withOrcaBrowser, { 'pull-request.open': { ok: false, message: 'The orca CLI was not found.' } })
  p.opened = async () => assert.ok(false) as never
  await p.controller.press({ do: 'open', pullRequest: 'acme/api#412', url: 'https://github.com/acme/api/pull/412' })
  assert.deepEqual(p.sent.map(({ name, input }) => [name, input]), [['pull-request.open', { pullRequest: 'acme/api#412' }]])
  assert.deepEqual(p.model().refusal, { subject: 'acme/api#412', message: 'The orca CLI was not found.' })
})

test('a setting is sent in its own type, and one there is not is not sent', async () => {
  const p = await open()
  await p.controller.changeSetting('activePollSeconds', '60')
  await p.controller.changeSetting('fixAgent', 'codex')
  await p.controller.changeSetting('toString', 'x')
  assert.deepEqual(p.sent.map(({ input }) => input), [{ key: 'activePollSeconds', value: 60 }, { key: 'fixAgent', value: 'codex' }])
})

test('the settings open and close, stay open while another repository comes on show, and close with the connection', async () => {
  const p = await open()
  await p.controller.press({ do: 'show-settings' })
  p.controller.show(fixtures.noQueue)
  assert.equal(p.model().settingsOpen, true)
  await p.controller.press({ do: 'hide-settings' })
  assert.equal(p.model().settingsOpen, false)
  await p.controller.press({ do: 'show-settings' })
  p.controller.show(fixtures.disconnected)
  assert.equal(p.model().settingsOpen, false)
})

test('the tab stays while another repository comes on show, and goes with the connection', async () => {
  const p = await open()
  await p.controller.press({ do: 'show-tab', tab: 'tests' })
  p.controller.show(fixtures.noQueue)
  assert.equal(p.model().tab, 'tests')
  p.controller.show(fixtures.disconnected)
  assert.equal(p.model().tab, 'queue')
})
