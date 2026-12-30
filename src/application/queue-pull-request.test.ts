import { assert, test } from 'orca/testing'

import { fakeClock, fakeMergeQueue, fakeNotifier, fakeStore, fakeWorkspaces } from './fakes.ts'
import { EMPTY_TRACKING, type LocalWorkspace, type MergeQueue, ok, refuse, type TrackingState } from './ports.ts'
import { createQueueActions } from './queue-pull-request.ts'
import { ref412, ref418, stored409Left, stored412Queued, stored418Ready, ws418 } from './watch-harness.ts'

function make(tracking: TrackingState, over: { focused?: LocalWorkspace | null; queue?: MergeQueue['queue'] } = {}) {
  const mergeQueue = fakeMergeQueue()
  const workspaces = fakeWorkspaces()
  const store = fakeStore(tracking)
  const notifier = fakeNotifier()
  const clock = fakeClock()
  if (over.queue) mergeQueue.queue = over.queue
  workspaces.focused = async () => over.focused ?? null
  let refreshes = 0
  const actions = createQueueActions({
    mergeQueue,
    workspaces,
    store,
    notifier,
    clock,
    refresh: async () => {
      refreshes += 1
    }
  })
  return { actions, mergeQueue, store, notifier, clock, refreshes: () => refreshes }
}

test('queue asks Mergify, records the pending request, and refreshes', async () => {
  const m = make(stored418Ready)
  assert.deepEqual(await m.actions.queue('acme/api#418'), ok(undefined))
  assert.deepEqual(m.mergeQueue.calls, [{ method: 'queue', args: [ref418] }])
  assert.deepEqual(m.store.current().pullRequests['acme/api#418']?.standing, { kind: 'requested', at: m.clock.now() })
  assert.equal(m.refreshes(), 1)
})

test('requeue is queue on a left row: the left standing gives way to the request', async () => {
  const m = make(stored409Left)
  await m.actions.queue('acme/api#409')
  assert.equal(m.store.current().pullRequests['acme/api#409']?.standing.kind, 'requested')
})

test("a refusal is relayed with Mergify's code, changes nothing, and still refreshes", async () => {
  const m = make(stored418Ready, { queue: async () => refuse('not-queueable', 'The pull request is closed.') })
  assert.deepEqual(await m.actions.queue('acme/api#418'), refuse('not-queueable', 'The pull request is closed.'))
  assert.deepEqual(m.store.current(), stored418Ready)
  assert.equal(m.refreshes(), 1)
})

test('a row that is gone by the time Mergify answers is not written back', async () => {
  const m = make(stored418Ready, {
    queue: async () => {
      await m.store.update(() => EMPTY_TRACKING)
      return ok(undefined)
    }
  })
  assert.deepEqual(await m.actions.queue('acme/api#418'), ok(undefined))
  assert.deepEqual(m.store.current(), EMPTY_TRACKING)
})

test('an unknown key is refused without calling Mergify', async () => {
  const m = make(EMPTY_TRACKING)
  assert.deepEqual(await m.actions.queue('acme/api#1'), refuse('no-pull-request'))
  assert.equal(m.mergeQueue.calls.length, 0)
})

test('dequeue asks Mergify and refreshes; it does not invent a standing', async () => {
  const m = make(stored412Queued)
  assert.deepEqual(await m.actions.dequeue('acme/api#412'), ok(undefined))
  assert.deepEqual(m.mergeQueue.calls, [{ method: 'dequeue', args: [ref412] }])
  assert.deepEqual(m.store.current(), stored412Queued)
  assert.equal(m.refreshes(), 1)
})

test('the focused commands act on the focused workspace and report by notice', async () => {
  const m = make(stored418Ready, { focused: ws418 })
  await m.actions.queueFocused()
  assert.deepEqual(m.notifier.notices, [{ kind: 'command', command: 'queue', result: ok(ref418) }])
})

test('a departure left behind by another branch is not the focused pull request', async () => {
  const workspace = { ...ws418, id: 'identity:ws-409' }
  const m = make(stored409Left, { focused: workspace })
  await m.actions.queueFocused()
  assert.equal(m.mergeQueue.calls.length, 0)
  assert.deepEqual(m.notifier.notices, [{ kind: 'command', command: 'queue', result: refuse('no-pull-request') }])
})

test('the focused commands report why they could not act', async () => {
  const none = make(stored418Ready, { focused: null })
  await none.actions.dequeueFocused()
  assert.deepEqual(none.notifier.notices, [{ kind: 'command', command: 'dequeue', result: refuse('no-workspace') }])
  const noPr = make(EMPTY_TRACKING, { focused: ws418 })
  await noPr.actions.queueFocused()
  assert.deepEqual(noPr.notifier.notices, [{ kind: 'command', command: 'queue', result: refuse('no-pull-request') }])
  const refused = make(stored418Ready, { focused: ws418, queue: async () => refuse('already-queued') })
  await refused.actions.queueFocused()
  assert.deepEqual(refused.notifier.notices, [{ kind: 'command', command: 'queue', result: refuse('already-queued') }])
})
