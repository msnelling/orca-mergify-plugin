import { assert, test } from 'orca/testing'
import type { QueueMerge } from '../domain/queue.ts'
import { fakeMergeQueue } from './fakes.ts'
import { createMergeHistory } from './merge-history.ts'
import { ok, refuse, type Result } from './ports.ts'
import { merge405, repo, webRepo } from './watch-harness.ts'

const merge412: QueueMerge = { ...merge405, number: 412, at: merge405.at + 1000 }

function make(answer: Result<QueueMerge[]> = ok([merge405])) {
  const mergeQueue = fakeMergeQueue()
  const m = { answer }
  mergeQueue.merges = async () => m.answer
  const history = createMergeHistory({ mergeQueue })
  let told = 0
  const stop = history.subscribe(() => {
    told += 1
  })
  return Object.assign(m, { mergeQueue, history, stop, told: () => told, asked: () => mergeQueue.calls.map(({ args }) => args[0]) })
}

test('the latest five merges are read when a repository comes into focus without any held, and not again while it stays', async () => {
  const m = make()
  assert.deepEqual(m.history.held(repo), [])
  await m.history.follow(repo)
  await m.history.follow(repo)
  assert.deepEqual(m.mergeQueue.calls.map(({ method, args }) => [method, ...args]), [['merges', repo, 5]])
  assert.deepEqual([m.history.held(repo), m.told()], [[merge405], 1])
})

test('a repository that comes back into focus is shown from what is held', async () => {
  const m = make()
  await m.history.follow(repo)
  await m.history.follow(webRepo)
  await m.history.follow(null)
  await m.history.follow(repo)
  assert.deepEqual(m.asked(), [repo, webRepo])
})

test('merges marked outdated are read again once their repository is in focus, once', async () => {
  const m = make()
  await m.history.follow(repo)
  m.answer = ok([merge412, merge405])
  m.history.outdate(repo)
  await m.history.follow(webRepo)
  assert.deepEqual(m.history.held(repo), [merge405])
  await m.history.follow(repo)
  await m.history.follow(repo)
  assert.deepEqual(m.asked(), [repo, webRepo, repo])
  assert.deepEqual(m.history.held(repo), [merge412, merge405])
})

test('occasions that come while the merges are being read are answered by one more reading', async () => {
  const m = make()
  const first = m.history.follow(repo)
  m.answer = ok([merge412, merge405])
  const later = [1, 2, 3].map(() => {
    m.history.outdate(repo)
    return m.history.follow(repo)
  })
  await Promise.all([first, ...later])
  assert.deepEqual([m.asked().length, m.history.held(repo)], [2, [merge412, merge405]])
})

test('a refusal keeps what was held, tells nobody, and is not asked about again before the next occasion', async () => {
  const m = make()
  await m.history.follow(repo)
  m.answer = refuse('credential-rejected')
  m.history.outdate(repo)
  await m.history.follow(repo)
  await m.history.follow(repo)
  assert.deepEqual([m.history.held(repo), m.told(), m.asked().length], [[merge405], 1, 2])
  await m.history.follow(webRepo)
  await m.history.follow(null)
  await m.history.follow(webRepo)
  assert.equal(m.asked().length, 4)
})

test('after a reset nothing is held, not even an answer that was under way', async () => {
  const m = make()
  await m.history.follow(repo)
  m.history.outdate(repo)
  const late = m.history.follow(repo)
  m.history.reset()
  await late
  assert.deepEqual([m.history.held(repo), m.told()], [[], 1])
  await m.history.follow(repo)
  assert.deepEqual(m.history.held(repo), [merge405])
})

test('nothing is told once a subscriber has left', async () => {
  const m = make()
  m.stop()
  await m.history.follow(repo)
  assert.equal(m.told(), 0)
})
