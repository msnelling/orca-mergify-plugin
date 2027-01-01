import { assert, test } from 'orca/testing'

import { attemptAt, attemptKey, canDispatch, type FixDispatch, type FixPullRequest, type FixTarget, fixStage, fixTargetKey, fixWorkspaceName, hasEnded, hasMerged, isUnderWay, mayRetry, ownPullRequest, sighted, testSlug } from './fix-dispatch.ts'

const repo = { owner: 'acme', name: 'api' }
const t = { kind: 'test', repository: repo, testName: 'test_login_timeout', testId: 't-1' } as const
const c = { kind: 'check', pullRequest: { repository: repo, number: 409 }, checkName: 'build / lint' } as const
const d = (target: FixTarget, over: Partial<FixDispatch> = {}): FixDispatch => ({
  key: fixTargetKey(target),
  target,
  workspaceId: 'identity:ws-fix',
  branch: 'fix/flaky-test-login-timeout',
  agentStarted: true,
  workspace: 'listed',
  at: 1000,
  pullRequest: null,
  ...over
})
const open: FixPullRequest = { number: 431, state: 'open', mergedAt: null }
const merged: FixPullRequest = { number: 431, state: 'merged', mergedAt: 5000 }
const closed: FixPullRequest = { number: 431, state: 'closed', mergedAt: null }

test('keys: a test by repository and name, a check by pull request and name', () => {
  assert.equal(fixTargetKey(t), 'test:acme/api:test_login_timeout')
  assert.equal(fixTargetKey({ ...t, testId: null }), 'test:acme/api:test_login_timeout')
  assert.equal(fixTargetKey(c), 'check:acme/api#409:build / lint')
})

test('an attempt without a pull request is working, or never started, while its workspace is there', () => {
  assert.equal(fixStage(d(t), null), 'working')
  assert.equal(fixStage(d(t, { workspace: 'awaited' }), null), 'working')
  assert.equal(fixStage(d(t, { agentStarted: false }), null), 'not-started')
})

test('a pull request that is open, or a draft, is the stage whatever became of the workspace', () => {
  assert.equal(fixStage(d(t, { pullRequest: open }), null), 'open')
  assert.equal(fixStage(d(t, { pullRequest: { ...open, state: 'draft' }, workspace: 'gone' }), null), 'open')
})

test('a merged fix holds until the test fails after the merge', () => {
  assert.equal(fixStage(d(t, { pullRequest: merged }), 4999), 'merged')
  assert.equal(fixStage(d(t, { pullRequest: merged }), 5000), 'merged')
  assert.equal(fixStage(d(t, { pullRequest: merged }), 5001), 'failed-again')
})

test('a merged fix is not said to have failed while the last failure, or the time of the merge, is not known', () => {
  assert.equal(fixStage(d(t, { pullRequest: merged }), null), 'merged')
  assert.equal(fixStage(d(t, { pullRequest: { ...merged, mergedAt: null } }), 9000), 'merged')
})

test('a fix has merged when its pull request has', () => {
  assert.deepEqual([d(t), d(t, { pullRequest: open }), d(t, { pullRequest: closed }), d(t, { pullRequest: merged })].map(hasMerged), [false, false, false, true])
})

test('an attempt is abandoned when its pull request was closed unmerged, or its workspace went without one', () => {
  assert.equal(fixStage(d(t, { pullRequest: closed }), null), 'abandoned')
  assert.equal(fixStage(d(t, { workspace: 'gone' }), null), 'abandoned')
  assert.equal(fixStage(d(t, { workspace: 'gone', agentStarted: false }), null), 'abandoned')
})

test('only an attempt that is over without success may be followed by another', () => {
  assert.deepEqual((['working', 'not-started', 'open', 'merged', 'failed-again', 'abandoned'] as const).filter(mayRetry), ['failed-again', 'abandoned'])
})

test('an attempt is under way until its pull request merges or it is over', () => {
  assert.deepEqual((['working', 'not-started', 'open', 'merged', 'failed-again', 'abandoned'] as const).filter(isUnderWay), ['working', 'not-started', 'open'])
})

test('the attempt at a target is the one under its key', () => {
  assert.deepEqual(attemptAt([d(c), d(t)], t), d(t))
  assert.deepEqual(attemptAt([d(t)], { ...t, testId: null }), d(t))
  assert.equal(attemptAt([d(t)], c), undefined)
  assert.equal(attemptAt([d(t)], { ...t, repository: { owner: 'acme', name: 'web' } }), undefined)
})

test('no second agent at a target while the attempt at it may still succeed', () => {
  assert.equal(canDispatch(undefined, null), true)
  assert.equal(canDispatch(d(t), null), false)
  assert.equal(canDispatch(d(t, { pullRequest: open }), null), false)
  assert.equal(canDispatch(d(t, { pullRequest: merged }), 4000), false)
})

test('another agent may be sent once the attempt was abandoned, or the test failed after its fix merged', () => {
  assert.equal(canDispatch(d(t, { workspace: 'gone' }), null), true)
  assert.equal(canDispatch(d(t, { pullRequest: closed }), null), true)
  assert.equal(canDispatch(d(t, { pullRequest: merged }), 6000), true)
})

test('the pull request of a branch is the attempt’s own unless it was opened before the agent was sent', () => {
  assert.deepEqual(ownPullRequest(d(t), { ...merged, openedAt: 1000 }), merged)
  assert.equal(ownPullRequest(d(t), { ...merged, openedAt: 999 }), null)
  assert.equal(ownPullRequest(d(t), null), null)
})

test('when either time is not known, the pull request of the branch is taken for the attempt’s own', () => {
  assert.deepEqual(ownPullRequest(d(t, { at: null }), { ...open, openedAt: 1 }), open)
  assert.deepEqual(ownPullRequest(d(t), { ...open, openedAt: null }), open)
})

const BRANCH = 'fix/flaky-test-login-timeout'

test('a sighting tells whether the workspace is there, and what became of the branch', () => {
  assert.deepEqual(sighted(d(t, { workspace: 'awaited' }), { workspaceListed: true, branch: BRANCH, pullRequest: open }), d(t, { workspace: 'listed', pullRequest: open }))
  assert.deepEqual(sighted(d(t, { pullRequest: open }), { workspaceListed: false, branch: BRANCH, pullRequest: merged }), d(t, { workspace: 'gone', pullRequest: merged }))
})

test('a branch that was not known when the agent was sent is learnt from the sighting; one that was known stays', () => {
  assert.equal(sighted(d(t, { branch: null }), { workspaceListed: true, branch: 'fix/learnt', pullRequest: null }).branch, 'fix/learnt')
  assert.equal(sighted(d(t), { workspaceListed: true, branch: 'fix/other', pullRequest: null }).branch, BRANCH)
})

test('an attempt is told from the next by its workspace and when it was sent, as Orca may give a new workspace the id of a removed one', () => {
  assert.equal(attemptKey(d(t)), attemptKey(d(t, { workspace: 'gone', pullRequest: merged })))
  assert.notEqual(attemptKey(d(t)), attemptKey(d(t, { at: 2000 })))
  assert.notEqual(attemptKey(d(t)), attemptKey(d(t, { workspaceId: 'identity:ws-other' })))
  assert.notEqual(attemptKey(d(t, { at: null })), attemptKey(d(t)))
})

test('a workspace that was never seen in the list is not gone when it is absent from it', () => {
  assert.equal(sighted(d(t, { workspace: 'awaited' }), { workspaceListed: false, branch: BRANCH, pullRequest: null }).workspace, 'awaited')
})

test('a workspace that is gone stays gone, though another is listed under its id', () => {
  assert.equal(sighted(d(t, { workspace: 'gone' }), { workspaceListed: true, branch: BRANCH, pullRequest: null }).workspace, 'gone')
})

test('an attempt at a test is remembered until Mergify calls the test healthy, whatever became of its workspace', () => {
  assert.equal(hasEnded(d(t), { testHealthy: false }), false)
  assert.equal(hasEnded(d(t, { workspace: 'gone' })), false)
  assert.equal(hasEnded(d(t, { workspace: 'gone', pullRequest: merged }), { testHealthy: false }), false)
  assert.equal(hasEnded(d(t), { testHealthy: true }), true)
})

test('nothing tells when a check is mended, so an attempt at one ends when neither its workspace nor an open pull request is left', () => {
  assert.equal(hasEnded(d(c)), false)
  assert.equal(hasEnded(d(c, { workspace: 'gone', pullRequest: open })), false)
  assert.equal(hasEnded(d(c, { workspace: 'gone' })), true)
  assert.equal(hasEnded(d(c, { workspace: 'gone', pullRequest: merged })), true)
  assert.equal(hasEnded(d(c, { workspace: 'gone', pullRequest: closed })), true)
  assert.equal(hasEnded(d(c, { pullRequest: merged })), false)
})

test('slugs are lower-case, hyphenated, at most 40 characters, never empty', () => {
  assert.equal(testSlug('test_login_timeout'), 'test-login-timeout')
  assert.equal(testSlug('tests/auth/test_login.py::TestLogin::test_timeout[chrome 120]'), 'tests-auth-test-login-py-testlogin-test')
  assert.equal(testSlug('  ___  '), 'test')
  assert.equal(testSlug('x'.repeat(300)).length, 40)
  assert.equal(fixWorkspaceName(t), 'fix-flaky-test-login-timeout')
  assert.equal(fixWorkspaceName(c), 'fix-flaky-build-lint')
})
