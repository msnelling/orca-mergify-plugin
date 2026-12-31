import { assert, test } from 'orca/testing'

import type { RepositoryRef } from '../domain/queue.ts'
import { fakeClock, fakeCredentials, fakeLocator, fakeMergeQueue, fakeStore, fakeWorkspaces } from './fakes.ts'
import { type Credentials, EMPTY_TRACKING, type LocalWorkspace, type MergeQueue, ok, type Result, refuse, type TrackingState } from './ports.ts'
import { createQueueActions } from './queue-pull-request.ts'
import { harness, leave409, openPullRequest, ref409, ref412, ref418, repo, stored409Left, stored409Queued, stored409Requested, stored412Queued, stored418Ready, ws409, ws418 } from './watch-harness.ts'

function make(tracking: TrackingState, over: { others?: TrackingState['pullRequests']; focused?: LocalWorkspace | null; focusedRefusal?: Result<never>; queue?: MergeQueue['queue'] } = {}) {
  const mergeQueue = fakeMergeQueue()
  const workspaces = fakeWorkspaces()
  const locator = fakeLocator()
  const store = fakeStore(tracking)
  const credentials = fakeCredentials('mut_test_0000')
  const clock = fakeClock()
  if (over.queue) mergeQueue.queue = over.queue
  workspaces.focused = async () => over.focusedRefusal ?? ok(over.focused ?? null)
  const refreshed: RepositoryRef[] = []
  const actions = createQueueActions({
    credentials,
    mergeQueue,
    workspaces,
    locator,
    store,
    clock,
    otherPullRequest: (key) => over.others?.[key],
    refresh: async (repository) => {
      refreshed.push(repository)
    }
  })
  return { actions, workspaces, locator, credentials, mergeQueue, store, clock, refreshed }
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
  const { credentials, mergeQueue, workspaces, locator, store, clock, watch } = h
  const actions = createQueueActions({ credentials, mergeQueue, workspaces, locator, store, clock, otherPullRequest: (key) => watch.state().others[key], refresh: (repository) => watch.refresh({ repository }) })
  await watch.refresh()
  assert.equal(watch.nextDelayMs(), 300_000)
  await actions.queue('acme/api#418')
  assert.equal(watch.nextDelayMs(), 30_000)
})

test('queueing a pull request of someone else has it followed from then on; a refusal does not', async () => {
  const others = stored418Ready.pullRequests
  const m = make(EMPTY_TRACKING, { others })
  assert.deepEqual(await m.actions.queue('acme/api#418'), ok(undefined))
  assert.deepEqual(m.store.current().pullRequests, { 'acme/api#418': { ...others['acme/api#418'], standing: { kind: 'requested', at: m.clock.now() } } })
  const refused = make(EMPTY_TRACKING, { others, queue: async () => refuse('not-queueable') })
  await refused.actions.queue('acme/api#418')
  assert.deepEqual(refused.store.current(), EMPTY_TRACKING)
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

test('a departed row dismissed while Mergify is asked is tracked again once the request is accepted, even without its workspace', async () => {
  const h = harness({ tracking: stored409Left, workspaces: [] })
  const { credentials, mergeQueue, workspaces, locator, store, clock, watch } = h
  const actions = createQueueActions({ credentials, mergeQueue, workspaces, locator, store, clock, otherPullRequest: (key) => watch.state().others[key], refresh: (repository) => watch.refresh({ repository }) })
  await watch.restore()
  mergeQueue.queue = async () => {
    await watch.dismiss('acme/api#409')
    assert.deepEqual(store.current().pullRequests, {})
    return ok(undefined)
  }
  assert.deepEqual(await actions.queue('acme/api#409'), ok(undefined))
  assert.deepEqual(store.current().pullRequests['acme/api#409']?.standing, { kind: 'requested', at: clock.now() })
  assert.deepEqual(watch.state().tracking, store.current())
})

test('a row dismissed while Mergify is asked stays dismissed when the request is refused', async () => {
  const m = make(stored409Left, {
    queue: async () => {
      await m.store.update(() => EMPTY_TRACKING)
      return refuse('not-queueable')
    }
  })
  await m.actions.queue('acme/api#409')
  assert.deepEqual(m.store.current(), EMPTY_TRACKING)
})

const accountChanges: Record<string, (credentials: Credentials) => void> = {
  'the user disconnects': (credentials) => void credentials.clear(),
  'the user connects with another token': (credentials) => void credentials.store('mut_b', 'octo-dev'),
  'the token becomes unreadable': (credentials) => {
    credentials.token = async () => refuse('secrets-unavailable')
  }
}
for (const [change, apply] of Object.entries(accountChanges)) {
  test(`a row that is gone is not put back when ${change} while Mergify is asked`, async () => {
    const m = make(stored418Ready, {
      queue: async () => {
        apply(m.credentials)
        await m.store.update(() => EMPTY_TRACKING)
        return ok(undefined)
      }
    })
    assert.deepEqual(await m.actions.queue('acme/api#418'), ok(undefined))
    assert.deepEqual(m.store.current(), EMPTY_TRACKING)
  })
}

test('a request whose row is still there is recorded though the token cannot be read', async () => {
  const m = make(stored418Ready)
  m.credentials.token = async () => refuse('secrets-unavailable')
  await m.actions.queue('acme/api#418')
  assert.equal(m.store.current().pullRequests['acme/api#418']?.standing.kind, 'requested')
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

test('the focused commands act on the focused workspace and answer its pull request', async () => {
  const m = make(stored418Ready, { focused: ws418 })
  assert.deepEqual(await m.actions.queueFocused(), ok(ref418))
})

test('a draft is refused before Mergify is asked, unless it has been marked ready since', async () => {
  const row = stored418Ready.pullRequests['acme/api#418']
  assert.ok(row)
  const m = make({ ...stored418Ready, pullRequests: { 'acme/api#418': { ...row, state: 'draft' } } }, { focused: ws418 })
  const now = (state: 'draft' | 'open') => async () => ok({ ...openPullRequest(418, 'chore/bump-deps'), state })
  m.locator.pullRequestByNumber = now('draft')
  assert.deepEqual(await m.actions.queueFocused(), refuse('draft-pull-request'))
  // The panel's button has the same rule as the command.
  assert.deepEqual(await m.actions.queue('acme/api#418'), refuse('draft-pull-request'))
  m.locator.pullRequestByNumber = async () => refuse('unavailable')
  assert.deepEqual(await m.actions.queueFocused(), refuse('unavailable'))
  assert.equal(m.mergeQueue.calls.length, 0)
  m.locator.pullRequestByNumber = now('open')
  assert.deepEqual(await m.actions.queueFocused(), ok(ref418))
})

test('a draft that no workspace has checked out can be queued once it is marked ready', async () => {
  const row = { ...stored418Ready.pullRequests['acme/api#418'], workspaceId: null, state: 'draft' as const }
  const m = make({ ...EMPTY_TRACKING, pullRequests: { 'acme/api#418': row } })
  m.locator.pullRequestByNumber = async () => ok(openPullRequest(418, 'chore/bump-deps'))
  assert.deepEqual(await m.actions.queue('acme/api#418'), ok(undefined))
})

test('a departure left behind by another branch is not the focused pull request', async () => {
  const workspace = { ...ws418, id: 'identity:ws-409' }
  const m = make(stored409Left, { focused: workspace })
  assert.deepEqual(await m.actions.queueFocused(), refuse('no-pull-request'))
  assert.equal(m.mergeQueue.calls.length, 0)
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

test('the focused commands answer why they could not act', async () => {
  const none = make(stored418Ready, { focused: null })
  assert.deepEqual(await none.actions.dequeueFocused(), refuse('no-workspace'))
  const noPr = make(EMPTY_TRACKING, { focused: ws418 })
  assert.deepEqual(await noPr.actions.queueFocused(), refuse('no-pull-request'))
  const refused = make(stored418Ready, { focused: ws418, queue: async () => refuse('already-queued') })
  assert.deepEqual(await refused.actions.queueFocused(), refuse('already-queued'))
})

test('the focused commands relay a host that does not answer', async () => {
  const m = make(stored418Ready, { focusedRefusal: refuse('host-unavailable') })
  assert.deepEqual(await m.actions.queueFocused(), refuse('host-unavailable'))
  assert.deepEqual(await m.actions.dequeueFocused(), refuse('host-unavailable'))
  assert.equal(m.mergeQueue.calls.length, 0)
})

for (const [age, elapsedMs] of [['within its first five minutes', 0], ['after them', 300_000]] as const) {
  test(`taking back a request that Mergify has cancelled itself, as it does on a push, ends it too: ${age}`, async () => {
    const m = make(stored409Requested)
    m.clock.advance(elapsedMs)
    m.mergeQueue.dequeue = async () => refuse('not-queued')
    // Neither an earlier stay of its own nor another pull request's departure is this request's.
    const events = [leave409, { ...leave409, number: 412, at: m.clock.now() }]
    m.mergeQueue.departuresSince = async (_, since) => ok(events.filter((event) => event.at >= since))
    assert.deepEqual(await m.actions.dequeue('acme/api#409'), ok(undefined))
    assert.deepEqual(m.store.current().pullRequests['acme/api#409']?.standing, { kind: 'not-queued' })
    assert.deepEqual(m.refreshed, [repo])
  })
}

test('a request whose pull request has left the queue since, or may have, is kept for the refresh to resolve', async () => {
  const departed = make(stored409Requested)
  departed.mergeQueue.departuresSince = async (_, since) => ok([{ ...leave409, at: departed.clock.now() }].filter((event) => event.at >= since))
  const unanswered = make(stored409Requested)
  unanswered.mergeQueue.departuresSince = async () => refuse('unavailable')
  for (const m of [departed, unanswered]) {
    m.mergeQueue.dequeue = async () => refuse('not-queued')
    assert.deepEqual(await m.actions.dequeue('acme/api#409'), refuse('not-queued'))
    assert.deepEqual(m.store.current(), stored409Requested)
  }
})

test('a pull request that has left the queue meanwhile is refused, and followed to its end', async () => {
  const m = make(stored409Queued)
  m.mergeQueue.dequeue = async () => refuse('not-queued')
  assert.deepEqual(await m.actions.dequeue('acme/api#409'), refuse('not-queued'))
  assert.equal(m.store.current().pullRequests['acme/api#409']?.standing.kind, 'queued')
})

test('a request that is taken back ends at once; a pull request in the queue is followed out of it', async () => {
  const m = make(stored409Requested)
  assert.deepEqual(await m.actions.dequeue('acme/api#409'), ok(undefined))
  assert.deepEqual(m.store.current().pullRequests['acme/api#409']?.standing, { kind: 'not-queued' })
  const queued = make(stored409Queued)
  await queued.actions.dequeue('acme/api#409')
  assert.equal(queued.store.current().pullRequests['acme/api#409']?.standing.kind, 'queued')
  const refused = make(stored409Requested)
  refused.mergeQueue.dequeue = async () => refuse('unavailable')
  await refused.actions.dequeue('acme/api#409')
  assert.equal(refused.store.current().pullRequests['acme/api#409']?.standing.kind, 'requested')
})
