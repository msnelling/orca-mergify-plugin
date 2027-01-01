import { assert, test } from 'orca/testing'
import { EMPTY_TRACKING, type TrackingState } from '../../application/ports.ts'
import { dispatchLogin, ref412, stored409Left, stored409LeftWithFlakyLogin } from '../../application/watch-harness.ts'
import type { QueueStanding } from '../../domain/queue.ts'
import { mountOrca, unavailable } from './mount.ts'
import { createTrackingStore } from './tracking-store.ts'

/** Every standing kind, both fix targets, every state of a fix and every nullable field both ways. */
function everyShape(): TrackingState {
  const base = stored409LeftWithFlakyLogin.pullRequests['acme/api#409']
  if (!base) throw new Error('the fixture has no #409')
  const standings: QueueStanding[] = [
    { kind: 'not-queued' },
    { kind: 'requested', at: 1 },
    { kind: 'queued', entry: { number: 1, position: 1, checks: null, estimatedMergeAt: null } },
    { kind: 'queued', entry: { number: 1, position: 2, checks: { passed: 1, total: 2 }, estimatedMergeAt: 3 } },
    { kind: 'merged' },
    { kind: 'left', at: 1, checksFailed: false, reason: null, batchId: null, failedChecks: [], seen: true },
    base.standing
  ]
  return {
    pullRequests: Object.fromEntries(standings.map((standing, i) => [`acme/api#${i}`, { ...base, workspaceId: i === 0 ? null : base.workspaceId, projectId: i === 0 ? null : base.projectId, updatedAt: i === 0 ? null : 1, checks: i === 0 ? null : { passed: 1, failed: 2, running: 3 }, standing }])),
    lastSeenAt: { 'acme/api': 1 },
    dispatches: [
      dispatchLogin,
      { ...dispatchLogin, key: 'check', branch: null, at: null, workspace: 'awaited', target: { kind: 'check', pullRequest: ref412, checkName: 'ci' } },
      { ...dispatchLogin, key: 'merged', workspace: 'gone', pullRequest: { number: 431, state: 'merged', mergedAt: 2 } },
      { ...dispatchLogin, key: 'open', pullRequest: { number: 432, state: 'open', mergedAt: null } }
    ]
  }
}

test('an updated state loads back equal, from a second store on the same host', async () => {
  const m = await mountOrca({})
  assert.deepEqual(await createTrackingStore(m.orca).update(() => stored409Left), stored409Left)
  assert.deepEqual(await createTrackingStore(m.orca).load(), stored409Left)
  assert.deepEqual(Object.keys(m.host.data().storage), ['tracking'])
})

test('every shape a state can take survives storage', async () => {
  const m = await mountOrca({})
  await createTrackingStore(m.orca).update(everyShape)
  assert.deepEqual(await createTrackingStore(m.orca).load(), everyShape())
})

test('a departure whose failed tests are not learnt yet survives storage', async () => {
  const m = await mountOrca({})
  const rows = Object.entries(stored409Left.pullRequests).map(([key, row]) => [key, { ...row, failedTests: null }])
  const pending = { ...stored409Left, pullRequests: Object.fromEntries(rows) }
  await createTrackingStore(m.orca).update(() => pending)
  assert.deepEqual(await createTrackingStore(m.orca).load(), pending)
})

test('what an earlier version stored still loads, its missing facts unknown', async () => {
  const older = Object.entries(stored409Left.pullRequests).map(([key, { title, updatedAt, checks, base, readiness, ...row }]) => [key, row])
  const m = await mountOrca({ storage: { tracking: { ...stored409Left, pullRequests: Object.fromEntries(older) } as never } })
  const loaded = await createTrackingStore(m.orca).load()
  const row = stored409Left.pullRequests['acme/api#409']
  assert.deepEqual(loaded, { ...stored409Left, pullRequests: { 'acme/api#409': { ...row, title: '', updatedAt: null, checks: null, base: null } } })
})

test('a fix that an earlier version stored still loads: its workspace as it was seen, and nothing known of when or of a pull request', async () => {
  const { workspace, at, pullRequest, ...older } = dispatchLogin
  const dispatches = [{ ...older, workspaceSeen: true }, { ...older, key: 'unseen', workspaceSeen: false }]
  const m = await mountOrca({ storage: { tracking: { ...EMPTY_TRACKING, dispatches } as never } })
  const loaded = await createTrackingStore(m.orca).load()
  assert.deepEqual(loaded.dispatches, [{ ...older, workspace: 'listed', at: null, pullRequest: null }, { ...older, key: 'unseen', workspace: 'awaited', at: null, pullRequest: null }])
})

test('nothing stored is the empty state', async () => {
  assert.deepEqual(await createTrackingStore((await mountOrca({})).orca).load(), EMPTY_TRACKING)
})

const row409 = stored409Left.pullRequests['acme/api#409']
for (const bad of [
  42,
  'x',
  [],
  { pullRequests: [] },
  { pullRequests: {}, lastSeenAt: {}, dispatches: 'no' },
  { pullRequests: { 'acme/api#409': { standing: { kind: 'exploded' } } }, lastSeenAt: {}, dispatches: [] },
  { pullRequests: {}, lastSeenAt: { 'acme/api': 'yesterday' }, dispatches: [] },
  { pullRequests: { 'acme/api#409': { ...row409, standing: { kind: 'exploded' } } }, lastSeenAt: {}, dispatches: [] },
  { pullRequests: { 'acme/api#409': { ...row409, standing: { kind: 'queued', entry: { number: 409 } } } }, lastSeenAt: {}, dispatches: [] },
  { pullRequests: { 'acme/api#409': { ...row409, checks: { passed: 1 } } }, lastSeenAt: {}, dispatches: [] },
  { pullRequests: {}, lastSeenAt: {}, dispatches: [{ ...dispatchLogin, target: { kind: 'toString' } }] },
  { pullRequests: {}, lastSeenAt: {}, dispatches: [{ ...dispatchLogin, workspace: 'no' }] },
  { pullRequests: {}, lastSeenAt: {}, dispatches: [(({ workspace, ...rest }) => rest)(dispatchLogin)] },
  { pullRequests: {}, lastSeenAt: {}, dispatches: [{ ...dispatchLogin, pullRequest: { number: 431, state: 'exploded', mergedAt: null } }] }
])
  test(`stored ${JSON.stringify(bad).slice(0, 120)} is discarded for the empty state`, async () => {
    const m = await mountOrca({ storage: { tracking: bad as never } })
    assert.deepEqual(await createTrackingStore(m.orca).load(), EMPTY_TRACKING)
  })

test('load reads storage once; later loads return what was last stored', async () => {
  const m = await mountOrca({ storage: { tracking: stored409Left as never } })
  const s = createTrackingStore(m.orca)
  await s.load()
  await s.load()
  assert.equal(m.host.callsOf('storage.get').length, 1)
  await s.update(() => EMPTY_TRACKING)
  assert.deepEqual(await s.load(), EMPTY_TRACKING)
})

test('a load begun before an update does not put the older state back', async () => {
  const m = await mountOrca({})
  const s = createTrackingStore(m.orca)
  await Promise.all([s.load(), s.update(() => stored409Left)])
  assert.deepEqual(await s.load(), stored409Left)
})

test('changing a loaded state has no effect until it is updated', async () => {
  const s = createTrackingStore((await mountOrca({})).orca)
  const loaded = await s.load()
  loaded.lastSeenAt['acme/api'] = 1
  assert.deepEqual(await s.load(), EMPTY_TRACKING)
})

test('a failed write does not reject, and later loads return the new state', async () => {
  const m = await mountOrca({ results: { 'storage.set': unavailable } })
  const s = createTrackingStore(m.orca)
  assert.deepEqual(await s.update(() => stored409Left), stored409Left)
  assert.deepEqual(await s.load(), stored409Left)
})

/** A host holding `stored` whose first `failures` reads are refused; writes work. */
function mountUnreadable(stored: TrackingState, failures: number) {
  let reads = 0
  return mountOrca({
    storage: { tracking: stored as never },
    results: {
      'storage.get': () => {
        reads += 1
        if (reads <= failures) unavailable()
        return { value: stored }
      }
    }
  })
}

const unreadable = /^Error: tracking state could not be read$/
const populated: TrackingState = { ...stored409Left, dispatches: [dispatchLogin] }
const seenWebAt = (at: number) => (t: TrackingState) => ({ ...t, lastSeenAt: { ...t.lastSeenAt, 'acme/web': at } })

test('a failed read rejects load and update, and leaves storage untouched', async () => {
  const m = await mountUnreadable(populated, 2)
  const s = createTrackingStore(m.orca)
  await assert.rejects(s.load(), unreadable)
  await assert.rejects(s.update(seenWebAt(1)), unreadable)
  assert.equal(m.host.callsOf('storage.set').length, 0)
  assert.deepEqual(m.host.data().storage.tracking, populated)
})

test('the call after a failed read reads again and succeeds, without the change that was refused', async () => {
  const m = await mountUnreadable(populated, 1)
  const s = createTrackingStore(m.orca)
  await assert.rejects(s.update(seenWebAt(1)), unreadable)
  assert.deepEqual(await s.load(), populated)
  assert.deepEqual(await s.update(seenWebAt(2)), seenWebAt(2)(populated))
  assert.deepEqual(m.host.data().storage.tracking, seenWebAt(2)(populated))
})

test('updates made at once run one after the other, each on the state the last one left', async () => {
  const m = await mountOrca({})
  const s = createTrackingStore(m.orca)
  const seen = (key: string) => (t: TrackingState) => ({ ...t, lastSeenAt: { ...t.lastSeenAt, [key]: 1 } })
  await Promise.all([s.update(seen('acme/api')), s.update(seen('acme/web'))])
  assert.deepEqual((await createTrackingStore(m.orca).load()).lastSeenAt, { 'acme/api': 1, 'acme/web': 1 })
})

test('an update that returns the state it was given writes nothing', async () => {
  const m = await mountOrca({})
  await createTrackingStore(m.orca).update((t) => t)
  assert.equal(m.host.callsOf('storage.set').length, 0)
})

test('a change that throws rejects its own update and does not block the next', async () => {
  const s = createTrackingStore((await mountOrca({})).orca)
  await assert.rejects(
    s.update(() => {
      throw new Error('boom')
    })
  )
  assert.deepEqual(await s.update(() => stored409Left), stored409Left)
})
