import { assert, test } from 'orca/testing'

import type { RepositoryRef } from '../domain/queue.ts'
import { fakeClock, fakeMergeQueue, fakeNotifier, fakeStore, fakeWorkspaces } from './fakes.ts'
import { EMPTY_TRACKING, type LocalWorkspace, type MergeQueue, ok, type Result, refuse, type TrackingState } from './ports.ts'
import { createQueueActions } from './queue-pull-request.ts'
import { harness, ref409, ref412, ref418, repo, stored409Left, stored409Queued, stored412Queued, stored418Ready, ws409, ws418 } from './watch-harness.ts'

function make(tracking: TrackingState, over: { focused?: LocalWorkspace | null; focusedRefusal?: Result<never>; queue?: MergeQueue['queue'] } = {}) {
  const mergeQueue = fakeMergeQueue()
  const workspaces = fakeWorkspaces()
  const store = fakeStore(tracking)
  const notifier = fakeNotifier()
  const clock = fakeClock()
  if (over.queue) mergeQueue.queue = over.queue
  workspaces.focused = async () => over.focusedRefusal ?? ok(over.focused ?? null)
  const refreshed: RepositoryRef[] = []
  const actions = createQueueActions({
    mergeQueue,
    workspaces,
    store,
    notifier,
    clock,
    refresh: async (repository) => {
      refreshed.push(repository)
    }
  })
  return { actions, mergeQueue, store, notifier, clock, refreshed }
}

test('queue asks Mergify, records the pending request, and refreshes', async () => {
  const m = make(stored418Ready)
  assert.deepEqual(await m.actions.queue('acme/api#418'), ok(undefined))
  assert.deepEqual(m.mergeQueue.calls, [{ method: 'queue', args: [ref418] }])
  assert.deepEqual(m.store.current().pullRequests['acme/api#418']?.standing, { kind: 'requested', at: m.clock.now() })
  assert.deepEqual(m.refreshed, [repo])
})

test('a request the store saves later keeps the time it was made', async () => {
  const m = make(stored418Ready)
  const requestedAt = m.clock.now()
  const changes: Parameters<typeof m.store.update>[0][] = []
  const update = m.store.update
  m.store.update = (change) => {
    changes.push(change)
    return update(change)
  }
  await m.actions.queue('acme/api#418')
  m.clock.advance(60_000)
  assert.deepEqual(changes[0]?.(stored418Ready).pullRequests['acme/api#418']?.standing, { kind: 'requested', at: requestedAt })
})

test('queueing on an idle repository brings its next read to the active interval', async () => {
  const h = harness({ tracking: stored418Ready })
  const { mergeQueue, workspaces, store, notifier, clock, watch } = h
  const actions = createQueueActions({ mergeQueue, workspaces, store, notifier, clock, refresh: (repository) => watch.refresh({ repository }) })
  await watch.refresh()
  assert.equal(watch.nextDelayMs(), 300_000)
  await actions.queue('acme/api#418')
  assert.equal(watch.nextDelayMs(), 30_000)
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
  assert.deepEqual(m.refreshed, [repo])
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
  assert.deepEqual(m.refreshed, [repo])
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

const ref420 = { ...ref409, number: 420 }

/** The #409 row of `first`, then that of `second` as a newer #420: one workspace and branch, the older first in key order. */
function with420(first: TrackingState, second: TrackingState): TrackingState {
  const row = second.pullRequests['acme/api#409']
  assert.ok(row)
  return { ...first, pullRequests: { ...first.pullRequests, 'acme/api#420': { ...row, ref: ref420 } } }
}

test('a departed pull request gives way to a newer one on the same branch', async () => {
  const m = make(with420(stored409Left, stored409Queued), { focused: ws409 })
  await m.actions.dequeueFocused()
  assert.deepEqual(m.mergeQueue.calls, [{ method: 'dequeue', args: [ref420] }])
})

test('a pull request that has not left the queue wins over a newer departed one', async () => {
  const m = make(with420(stored409Queued, stored409Left), { focused: ws409 })
  await m.actions.dequeueFocused()
  assert.deepEqual(m.mergeQueue.calls, [{ method: 'dequeue', args: [ref409] }])
})

test('of two departed pull requests on the branch, the newer is requeued', async () => {
  const m = make(with420(stored409Left, stored409Left), { focused: ws409 })
  await m.actions.queueFocused()
  assert.deepEqual(m.mergeQueue.calls, [{ method: 'queue', args: [ref420] }])
})

test('a departed pull request that is alone on the branch can be requeued', async () => {
  const m = make(stored409Left, { focused: ws409 })
  await m.actions.queueFocused()
  assert.deepEqual(m.mergeQueue.calls, [{ method: 'queue', args: [ref409] }])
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

test('the focused commands relay a host that does not answer', async () => {
  const m = make(stored418Ready, { focusedRefusal: refuse('host-unavailable') })
  await m.actions.queueFocused()
  await m.actions.dequeueFocused()
  assert.deepEqual(m.notifier.notices, [
    { kind: 'command', command: 'queue', result: refuse('host-unavailable') },
    { kind: 'command', command: 'dequeue', result: refuse('host-unavailable') }
  ])
  assert.equal(m.mergeQueue.calls.length, 0)
})
