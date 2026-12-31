import { assert, test } from 'orca/testing'
import {
  awaitsDeparture,
  diffQueue,
  hasStay, isMoving,
  phaseOf,
  nextStanding,
  parseRepositoryKey,
  pullRequestKey,
  type QueueObservation,
  type QueueRow,
  type QueueStanding,
  type QueueTransition,
  repositoryKey
} from './queue.ts'

const entry = { number: 412, position: 1, checks: { passed: 45, total: 67 }, estimatedMergeAt: 2000 }
const left = (at: number, seen = false): QueueStanding => ({
  kind: 'left', at, checksFailed: true, reason: 'checks failed', batchId: 'b-1', failedChecks: ['ci / test'], seen
})
const dep = (at: number, merged: boolean) => ({
  number: 412, at, merged, checksFailed: !merged, reason: 'checks failed', batchId: 'b-1', failedChecks: ['ci / test']
})
const see = (o: Partial<QueueObservation>): QueueObservation => ({ entry: null, departure: null, state: 'open', unqueuedEvidence: null, now: 10_000, ...o })

test('keys', () => {
  assert.equal(repositoryKey({ owner: 'acme', name: 'api' }), 'acme/api')
  assert.equal(pullRequestKey({ repository: { owner: 'acme', name: 'api' }, number: 412 }), 'acme/api#412')
  assert.deepEqual(parseRepositoryKey('acme/api'), { owner: 'acme', name: 'api' })
  for (const bad of ['acme', 'acme/', '/api', 'a/b/c', '']) assert.equal(parseRepositoryKey(bad), null)
})

const cases: [string, QueueStanding, QueueObservation, QueueStanding][] = [
  ['an entry always wins', left(5), see({ entry, departure: dep(9, false) }), { kind: 'queued', entry }],
  ['a merged departure', { kind: 'queued', entry }, see({ departure: dep(9, true) }), { kind: 'merged' }],
  ['an unmerged departure', { kind: 'queued', entry }, see({ departure: dep(9, false) }), left(9)],
  ['the same departure again keeps seen', left(9, true), see({ departure: dep(9, false) }), left(9, true)],
  ['a newer departure resets seen', left(9, true), see({ departure: dep(12, false) }), left(12)],
  ['a departure older than the request is ignored', { kind: 'requested', at: 9_900 }, see({ departure: dep(9_000, false) }), { kind: 'requested', at: 9_900 }],
  ['merged on GitHub with no event', { kind: 'queued', entry }, see({ state: 'merged' }), { kind: 'merged' }],
  ['a left row stays until closed', left(9, true), see({}), left(9, true)],
  ['a left row goes when closed', left(9), see({ state: 'closed' }), { kind: 'not-queued' }],
  ['a recent request outlasts a listing as unqueued, which may be from before it', { kind: 'requested', at: 10_000 - 299_999 }, see({ unqueuedEvidence: 'listing' }), { kind: 'requested', at: 10_000 - 299_999 }],
  ['a request that is still listed as unqueued after that has ended', { kind: 'requested', at: 10_000 - 300_000 }, see({ unqueuedEvidence: 'listing' }), { kind: 'not-queued' }],
  ['a refusal to take it back ends a request at once, however recent', { kind: 'requested', at: 9_999 }, see({ unqueuedEvidence: 'refusal' }), { kind: 'not-queued' }],
  ['a departure since the request comes before a refusal', { kind: 'requested', at: 9_000 }, see({ departure: dep(9_900, false), unqueuedEvidence: 'refusal' }), left(9_900)],
  ['a departure older than the request does not stop a refusal from ending it', { kind: 'requested', at: 9_900 }, see({ departure: dep(9_000, false), unqueuedEvidence: 'refusal' }), { kind: 'not-queued' }],
  ['a request waits for the conditions of the queue as long as it takes', { kind: 'requested', at: 0 }, see({ unqueuedEvidence: null }), { kind: 'requested', at: 0 }],
  ['a request ends when its pull request is closed', { kind: 'requested', at: 9_999 }, see({ state: 'closed' }), { kind: 'not-queued' }],
  ['gone from the queue with no record', { kind: 'queued', entry }, see({}), { kind: 'left', at: 10_000, checksFailed: false, reason: null, batchId: null, failedChecks: [], seen: false }],
  ['gone from the queue and closed', { kind: 'queued', entry }, see({ state: 'closed' }), { kind: 'not-queued' }],
  ['merged stays merged', { kind: 'merged' }, see({}), { kind: 'merged' }],
  ['nothing happening', { kind: 'not-queued' }, see({}), { kind: 'not-queued' }]
]
for (const [name, previous, observed, expected] of cases) {
  test(`nextStanding: ${name}`, () => assert.deepEqual(nextStanding(previous, observed), expected))
}

const k = 'acme/api#412'
const diffs: [string, Record<string, QueueStanding>, Record<string, QueueStanding>, QueueTransition[]][] = [
  ['queued → merged notifies', { [k]: { kind: 'queued', entry } }, { [k]: { kind: 'merged' } }, [{ key: k, kind: 'merged' }]],
  ['requested → merged notifies', { [k]: { kind: 'requested', at: 1 } }, { [k]: { kind: 'merged' } }, [{ key: k, kind: 'merged' }]],
  ['merged → merged is silent', { [k]: { kind: 'merged' } }, { [k]: { kind: 'merged' } }, []],
  ['first sight of a merged pull request is silent', {}, { [k]: { kind: 'merged' } }, []],
  ['queued → left notifies with the reason', { [k]: { kind: 'queued', entry } }, { [k]: left(9) }, [{ key: k, kind: 'left', reason: 'checks failed' }]],
  ['first sight of a left pull request notifies', {}, { [k]: left(9) }, [{ key: k, kind: 'left', reason: 'checks failed' }]],
  ['the same departure is silent, seen or not', { [k]: left(9) }, { [k]: left(9, true) }, []],
  ['a later departure notifies again', { [k]: left(9, true) }, { [k]: left(12) }, [{ key: k, kind: 'left', reason: 'checks failed' }]],
  ['entering the queue is silent', { [k]: { kind: 'not-queued' } }, { [k]: { kind: 'queued', entry } }, []],
  ['a pull request that vanished is silent', { [k]: { kind: 'queued', entry } }, {}, []]
]
const openRow = (standing: QueueStanding): QueueRow => ({ state: 'open', standing, readiness: null })
const openRows = (standings: Record<string, QueueStanding>) => Object.fromEntries(Object.entries(standings).map(([key, standing]) => [key, openRow(standing)]))
for (const [name, previous, next, expected] of diffs) {
  test(`diffQueue: ${name}`, () => assert.deepEqual(diffQueue(openRows(previous), openRows(next)), expected))
}

test('diffQueue: a request is cancelled when Mergify lists its pull request as unqueued again, not when it was closed or lost sight of', () => {
  const notQueued = openRow({ kind: 'not-queued' })
  const from = (previous: QueueStanding, next: QueueRow) => diffQueue({ [k]: openRow(previous) }, { [k]: next })
  for (const readiness of ['ready', 'waiting'] as const) {
    assert.deepEqual(from({ kind: 'requested', at: 1 }, { ...notQueued, readiness }), [{ key: k, kind: 'cancelled' }])
    assert.deepEqual(from({ kind: 'not-queued' }, { ...notQueued, readiness }), [])
    assert.deepEqual(from({ kind: 'requested', at: 1 }, { ...notQueued, readiness, state: 'closed' }), [])
  }
  assert.deepEqual(from({ kind: 'requested', at: 1 }, notQueued), [])
})

test('a queued or requested pull request awaits its departure; one that left still has a stay to show', () => {
  const standings: QueueStanding[] = [{ kind: 'not-queued' }, { kind: 'requested', at: 1 }, { kind: 'queued', entry }, left(9), { kind: 'merged' }]
  assert.deepEqual(standings.filter(awaitsDeparture).map(({ kind }) => kind), ['requested', 'queued'])
  assert.deepEqual(standings.filter(hasStay).map(({ kind }) => kind), ['requested', 'queued', 'left'])
})

test('without a stay in the queue a pull request is open or a draft, and nothing once it is merged or closed', () => {
  const states = ['open', 'draft', 'merged', 'closed'] as const
  assert.deepEqual(states.map((state) => phaseOf(state, { kind: 'not-queued' })), ['open', 'draft', null, null])
})

test('a stay in the queue tells the phase whatever GitHub says, and a merge ends it', () => {
  const standings: QueueStanding[] = [{ kind: 'requested', at: 1 }, { kind: 'queued', entry }, left(9), { kind: 'merged' }]
  for (const state of ['open', 'draft'] as const) assert.deepEqual(standings.map((standing) => phaseOf(state, standing)), ['requested', 'queued', 'left', null])
})

test('news is expected of what is queued or was just asked for, not of a request that waits for its conditions', () => {
  const standings: QueueStanding[] = [{ kind: 'queued', entry }, { kind: 'requested', at: 300_000 }, { kind: 'requested', at: 0 }, { kind: 'not-queued' }, left(9)]
  assert.deepEqual(standings.map((standing) => isMoving(standing, 300_000)), [true, true, false, false, false])
})
