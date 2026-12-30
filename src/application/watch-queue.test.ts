import { assert, test } from 'orca/testing'

import { repositoryKey } from '../domain/queue.ts'
import { EMPTY_TRACKING } from './ports.ts'
import { harness, stored412, stored412Left,stored412LeftAnd415Queued, ws412, ws418, wsGhFails, wsNotGitHub } from './watch-harness.ts'

test('without a token a refresh is inert: no host, CLI or network call', async () => {
  const h = harness({ token: null })
  await h.watch.refresh()
  assert.equal(h.watch.state().connected, false)
  assert.deepEqual([h.workspaces.calls, h.locator.calls, h.mergeQueue.calls].map((c) => c.length), [0, 0, 0])
})

test('restore reads the token and the stored tracking without touching anything else', async () => {
  const h = harness({ tracking: stored412Left })
  await h.watch.restore()
  assert.equal(h.watch.state().connected, true)
  assert.deepEqual(h.watch.state().tracking, stored412Left)
  assert.deepEqual([h.workspaces.calls, h.locator.calls, h.mergeQueue.calls].map((c) => c.length), [0, 0, 0])
})

test('tracks the pull request of each local workspace branch', async () => {
  const h = harness()
  await h.watch.refresh()
  const tracked = h.watch.state().tracking.pullRequests
  assert.deepEqual(Object.keys(tracked).sort(), ['acme/api#412', 'acme/api#418'])
  assert.deepEqual(
    { ...tracked['acme/api#412'], standing: undefined, failedTests: undefined },
    {
      ref: { repository: { owner: 'acme', name: 'api' }, number: 412 },
      workspaceId: 'identity:ws-412',
      projectId: 'p-api',
      branch: 'fix/cache-eviction',
      url: 'https://github.com/acme/api/pull/412',
      state: 'open',
      standing: undefined,
      failedTests: undefined
    }
  )
  assert.deepEqual(tracked['acme/api#412']?.standing, { kind: 'not-queued' })
  assert.deepEqual(tracked['acme/api#412']?.failedTests, [])
})

test('a tracked row keeps its standing when it is found again', async () => {
  const h = harness({ tracking: stored412Left })
  await h.watch.refresh()
  assert.deepEqual(h.watch.state().tracking.pullRequests['acme/api#412']?.standing, stored412Left.pullRequests['acme/api#412']?.standing)
})

test('covers each repository once, with its default branch and projects', async () => {
  const h = harness()
  await h.watch.refresh()
  assert.deepEqual(h.watch.state().repositories.map((r) => [repositoryKey(r.ref), r.defaultBranch, r.projectIds, r.status]), [['acme/api', 'main', ['p-api'], 'ok']])
  assert.equal(h.mergeQueue.calls.filter((c) => c.method === 'read').length, 1)
})

test('one odd workspace does not stop the others', async () => {
  const h = harness({ workspaces: [ws412, { ...ws418, branch: null }, wsNotGitHub, wsGhFails] })
  await h.watch.refresh()
  assert.deepEqual(Object.keys(h.watch.state().tracking.pullRequests), ['acme/api#412'])
  assert.deepEqual(h.watch.state().problems.map((p) => p.code), ['cli-not-logged-in'])
})

test('a missing gh is reported once, not once per workspace', async () => {
  const h = harness({ locatorRefusal: 'cli-missing' })
  await h.watch.refresh()
  assert.deepEqual(h.watch.state().problems.map((p) => p.code), ['cli-missing'])
})

test('a workspace without a pull request is simply not tracked', async () => {
  const h = harness({ pullRequests: { 'fix/cache-eviction': null } })
  await h.watch.refresh()
  assert.deepEqual(Object.keys(h.watch.state().tracking.pullRequests), ['acme/api#418'])
})

test('a pull request whose workspace is gone is dropped unless its row is a left row', async () => {
  const h = harness({ tracking: stored412LeftAnd415Queued, workspaces: [] })
  await h.watch.refresh()
  assert.deepEqual(Object.keys(h.watch.state().tracking.pullRequests), ['acme/api#412'])
})

test('a pull request whose workspace moved to another branch is dropped, even when gh cannot answer for that branch', async () => {
  for (const path of [ws412.path, wsGhFails.path]) {
    const h = harness({ tracking: stored412, workspaces: [{ ...ws412, path, branch: 'fix/other' }] })
    await h.watch.refresh()
    assert.deepEqual(Object.keys(h.watch.state().tracking.pullRequests), [])
  }
})

test('a pull request its workspace lookup no longer answers is dropped', async () => {
  const none = harness({ tracking: stored412, workspaces: [ws412], pullRequests: { 'fix/cache-eviction': null } })
  const notGitHub = harness({ tracking: stored412, workspaces: [{ ...ws412, path: wsNotGitHub.path }] })
  for (const h of [none, notGitHub]) {
    await h.watch.refresh()
    assert.deepEqual(Object.keys(h.watch.state().tracking.pullRequests), [])
  }
})

test('a refused lookup on an unchanged branch keeps the row', async () => {
  const pullRequestRefused = harness({ tracking: stored412, workspaces: [{ ...ws412, path: wsGhFails.path }] })
  const repositoryRefused = harness({ tracking: stored412, locatorRefusal: 'cli-missing' })
  for (const h of [pullRequestRefused, repositoryRefused]) {
    await h.watch.refresh()
    assert.deepEqual(h.watch.state().tracking.pullRequests, stored412.pullRequests)
  }
})

test('a full refresh forgets the locator cache; a plain one does not', async () => {
  const h = harness()
  await h.watch.refresh()
  assert.equal(h.locator.calls.filter((c) => c.method === 'forget').length, 0)
  await h.watch.refresh({ full: true })
  assert.equal(h.locator.calls.filter((c) => c.method === 'forget').length, 1)
})

test('subscribers hear each completed refresh and the tracking is saved', async () => {
  const h = harness()
  const heard: number[] = []
  h.watch.subscribe((s) => heard.push(Object.keys(s.tracking.pullRequests).length))
  await h.watch.refresh()
  assert.deepEqual(heard, [2])
  assert.deepEqual(h.store.current(), h.watch.state().tracking)
})

test('a token removed between refreshes leaves nothing of the old account in the state', async () => {
  const h = harness()
  await h.watch.refresh()
  let heard = 0
  h.watch.subscribe(() => {
    heard += 1
  })
  await h.credentials.clear()
  await h.watch.refresh()
  assert.deepEqual(h.watch.state(), { connected: false, repositories: [], tracking: EMPTY_TRACKING, refreshedAt: null, problems: [] })
  assert.equal(heard, 1)
})
