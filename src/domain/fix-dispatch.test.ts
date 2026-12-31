import { assert, test } from 'orca/testing'

import { canDispatch, type FixDispatch, type FixTarget, fixTargetKey, fixWorkspaceName, hasEnded, testSlug } from './fix-dispatch.ts'

const repo = { owner: 'acme', name: 'api' }
const t = { kind: 'test', repository: repo, testName: 'test_login_timeout', testId: 't-1' } as const
const c = { kind: 'check', pullRequest: { repository: repo, number: 409 }, checkName: 'build / lint' } as const
const d = (target: FixTarget): FixDispatch => ({
  key: fixTargetKey(target),
  target,
  workspaceId: 'identity:ws-fix',
  branch: 'fix/flaky-test-login-timeout',
  agentStarted: true,
  workspaceSeen: true
})

test('keys: a test by repository and name, a check by pull request and name', () => {
  assert.equal(fixTargetKey(t), 'test:acme/api:test_login_timeout')
  assert.equal(fixTargetKey({ ...t, testId: null }), 'test:acme/api:test_login_timeout')
  assert.equal(fixTargetKey(c), 'check:acme/api#409:build / lint')
})

test('no two agents at the same target', () => {
  assert.equal(canDispatch([], t), true)
  assert.equal(canDispatch([d(t)], t), false)
  assert.equal(canDispatch([d(t)], c), true)
  assert.equal(canDispatch([d(t)], { ...t, repository: { owner: 'acme', name: 'web' } }), true)
})

test('a record ends when its workspace is gone or Mergify calls the test healthy', () => {
  assert.equal(hasEnded(d(t), { workspaceListed: true, testHealthy: false }), false)
  assert.equal(hasEnded(d(t), { workspaceListed: false, testHealthy: false }), true)
  assert.equal(hasEnded(d(t), { workspaceListed: true, testHealthy: true }), true)
})

test('a workspace that was never seen in the list is not gone when it is absent from it', () => {
  const unseen = { ...d(t), workspaceSeen: false }
  assert.equal(hasEnded(unseen, { workspaceListed: false }), false)
  assert.equal(hasEnded(unseen, { workspaceListed: false, testHealthy: true }), true)
})

test('a fact that is not known ends nothing', () => {
  assert.equal(hasEnded(d(t), { workspaceListed: true }), false)
  assert.equal(hasEnded(d(t), { testHealthy: false }), false)
  assert.equal(hasEnded(d(t), { workspaceListed: false }), true)
  assert.equal(hasEnded(d(t), { testHealthy: true }), true)
})

test('slugs are lower-case, hyphenated, at most 40 characters, never empty', () => {
  assert.equal(testSlug('test_login_timeout'), 'test-login-timeout')
  assert.equal(testSlug('tests/auth/test_login.py::TestLogin::test_timeout[chrome 120]'), 'tests-auth-test-login-py-testlogin-test')
  assert.equal(testSlug('  ___  '), 'test')
  assert.equal(testSlug('x'.repeat(300)).length, 40)
  assert.equal(fixWorkspaceName(t), 'fix-flaky-test-login-timeout')
  assert.equal(fixWorkspaceName(c), 'fix-flaky-build-lint')
})
